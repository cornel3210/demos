from __future__ import annotations

import copy
import queue
import re
import threading
import time
import uuid
from dataclasses import dataclass, replace
from decimal import Decimal, InvalidOperation
from typing import Callable

from ibapi.contract import ComboLeg, Contract
from ibapi.order import Order
from ibapi.tag_value import TagValue

from .broker import IBProvider
from .core import OptionKey, Selection, Settings


DIRECT_ROUTES = ("CBOE", "ISE", "BOX", "PHLX")
ACTIVE = {"ApiPending", "PendingSubmit", "PreSubmitted", "Submitted"}
CANCELED = {"Cancelled", "ApiCancelled"}
TERMINAL = CANCELED | {"Filled", "Rejected"}
SUBMISSION_REJECTIONS = {201, 10043}


def live_account(account: str) -> bool:
    return re.fullmatch(r"U\d+", account) is not None


def price_value(text: str) -> Decimal:
    try:
        value = Decimal(text)
    except InvalidOperation as exc:
        raise ValueError("Enter a numeric limit price.") from exc
    if not value.is_finite() or abs(value) > Decimal("1000000000"):
        raise ValueError("Enter a finite limit price between -1 billion and 1 billion.")
    return value


@dataclass(frozen=True)
class TradeLeg:
    key: OptionKey
    action: str
    ratio: int = 1


def validate_combo_legs(legs: tuple[TradeLeg, ...], route: str) -> None:
    if not 2 <= len(legs) <= 5:
        raise ValueError("A combo must contain between 2 and 5 option legs.")
    if len({(leg.key.symbol, leg.key.currency, leg.key.multiplier) for leg in legs}) != 1:
        raise ValueError("All legs must have the same stock, currency and multiplier.")
    if len({leg.key for leg in legs}) != len(legs):
        raise ValueError("Duplicate contracts are not allowed; consolidate their ratios.")
    for leg in legs:
        key = leg.key
        Selection(key.symbol, key.expiration, (key.strike,), (key.right,), key.exchange,
                  key.currency, key.trading_class, key.multiplier).validate()
        if leg.action not in ("BUY", "SELL") or type(leg.ratio) is not int or not 1 <= leg.ratio <= 100:
            raise ValueError("Every leg needs BUY/SELL and an integer ratio between 1 and 100.")
        if key.exchange != route:
            raise ValueError("Every leg must use the combo routing exchange.")


@dataclass(frozen=True)
class ComboTicket:
    account: str
    legs: tuple[TradeLeg, ...]
    quantity: int
    limit: Decimal
    net: str = "DEBIT"
    tif: str = "DAY"
    route: str = "CBOE"

    def validate(self) -> None:
        if not live_account(self.account):
            raise ValueError("Only verified U-prefixed live accounts are supported; paper accounts are disabled.")
        validate_combo_legs(self.legs, self.route)
        if type(self.quantity) is not int or not 1 <= self.quantity <= 2_147_483_647:
            raise ValueError("Combo quantity must be a positive integer.")
        if not self.limit.is_finite() or not 0 <= self.limit <= Decimal("1000000000"):
            raise ValueError("Enter a nonnegative, finite net limit price.")
        if self.net not in ("DEBIT", "CREDIT") or self.tif not in ("DAY", "GTC"):
            raise ValueError("Choose net debit/credit and DAY/GTC.")
        if self.route not in DIRECT_ROUTES:
            raise ValueError("Use a supported direct exchange; non-guaranteed legging is not enabled.")

    @property
    def signed_limit(self) -> Decimal:
        return self.limit if self.net == "DEBIT" else -self.limit


@dataclass(frozen=True)
class OptionTicket:
    account: str
    key: OptionKey
    action: str
    quantity: int
    limit: Decimal
    tif: str = "DAY"
    route: str = "SMART"

    def validate(self) -> None:
        if not live_account(self.account):
            raise ValueError("Only verified U-prefixed live accounts are supported.")
        if type(self.quantity) is not int or not 1 <= self.quantity <= 2_147_483_647:
            raise ValueError("Option quantity must be a positive integer.")
        if not self.limit.is_finite() or not 0 <= self.limit <= Decimal("1000000000"):
            raise ValueError("Enter a nonnegative, finite option limit price.")
        if self.action not in ("BUY", "SELL") or self.tif not in ("DAY", "GTC"):
            raise ValueError("Choose BUY/SELL and DAY/GTC.")
        if self.route not in ("SMART", *DIRECT_ROUTES) or self.key.exchange != self.route:
            raise ValueError("Choose SMART or a supported direct exchange.")
        key = self.key
        Selection(key.symbol, key.expiration, (key.strike,), (key.right,), key.exchange,
                  key.currency, key.trading_class, key.multiplier).validate()


@dataclass(frozen=True)
class ResolvedLeg:
    leg: TradeLeg
    con_id: int
    local_symbol: str


@dataclass(frozen=True)
class PreparedCombo:
    token: str
    ticket: ComboTicket
    legs: tuple[ResolvedLeg, ...]

    def summary(self) -> str:
        ticket = self.ticket
        lines = [f"LIVE account: {ticket.account}", f"{ticket.quantity} combo(s), {ticket.route}, {ticket.tif}"]
        for resolved in self.legs:
            leg = resolved.leg
            lines.append(f"{leg.action} {leg.ratio * ticket.quantity} x {leg.key.label} "
                         f"(IB {resolved.con_id}, {resolved.local_symbol})")
        premium = ticket.limit * ticket.quantity * Decimal(ticket.legs[0].key.multiplier)
        lines += [
            f"Net {ticket.net}: {ticket.limit} {ticket.legs[0].key.currency} per share",
            f"Limit premium: {premium:.2f} {ticket.legs[0].key.currency} "
            f"({'maximum paid' if ticket.net == 'DEBIT' else 'minimum received'}, excluding fees)",
            "One direct-routed combo limit order. No separate-leg fallback.",
            "Premium is not a margin requirement or a maximum-loss estimate.",
        ]
        return "\n".join(lines)


@dataclass(frozen=True)
class PreparedOption:
    token: str
    ticket: OptionTicket
    leg: ResolvedLeg

    def summary(self) -> str:
        ticket = self.ticket
        premium = ticket.limit * ticket.quantity * Decimal(ticket.key.multiplier)
        return (
            f"LIVE account: {ticket.account}\n"
            f"{ticket.action} {ticket.quantity} x {ticket.key.label}\n"
            f"IB contract {self.leg.con_id}, {self.leg.local_symbol}\n"
            f"Route {ticket.route}, {ticket.tif}, standalone OPT limit order\n"
            f"Limit: {ticket.limit} {ticket.key.currency} per share\n"
            f"Limit premium: {premium:.2f} {ticket.key.currency} "
            f"({'maximum paid' if ticket.action == 'BUY' else 'minimum received'}, excluding fees)\n"
            "Premium is not a margin requirement or a maximum-loss estimate."
        )


@dataclass
class OrderRecord:
    order_id: int
    client_id: int
    contract: Contract
    order: Order
    status: str
    filled: float = 0
    remaining: float = 0
    fill_known: bool = False
    average_fill: float = 0
    note: str = ""
    pending: str = ""
    revision: int = 0

    @property
    def key(self) -> tuple[int, int]:
        return self.client_id, self.order_id


class TradingBroker(IBProvider):
    def __init__(self, emit: Callable[[str, object], None]):
        super().__init__(lambda kind, payload: emit("log", payload))
        self.trade_emit = emit
        self.accounts_ready = threading.Event()
        self.open_orders_ready = threading.Event()
        self.accounts: tuple[str, ...] = ()
        self.next_order_id: int | None = None
        self.orders: dict[tuple[int, int], OrderRecord] = {}
        self.prepared: dict[str, PreparedCombo | PreparedOption] = {}
        self.early_status: dict[tuple[int, int], tuple] = {}
        self.resent: dict[tuple[int, int], int] = {}
        self._working_orders: set[tuple[int, int]] = set()
        self._next_request = 1_000_000_000
        self.quote_contracts: dict[int, Contract] = {}
        self.quote_requested = {}
        self.quote_requests: queue.Queue = queue.Queue()
        self.quote_worker: threading.Thread | None = None

    def nextValidId(self, orderId: int) -> None:
        with self.lock:
            self.next_order_id = max(orderId, self.next_order_id or 0)
        super().nextValidId(orderId)

    def managedAccounts(self, accountsList: str) -> None:
        with self.lock:
            self.accounts = tuple(a.strip() for a in accountsList.split(",") if live_account(a.strip()))
        self.accounts_ready.set()
        self.trade_emit("accounts", self.accounts)

    def connectionClosed(self) -> None:
        super().connectionClosed()
        self.trade_emit("disconnected", None)

    def error(self, reqId: int, errorCode: int, errorString: str,
              advancedOrderRejectJson: str = "") -> None:
        with self.lock:
            lookup = reqId in self.completed
        super().error(reqId, errorCode, errorString, advancedOrderRejectJson)
        if not lookup:
            with self.lock:
                record = self.orders.get((self.clientId, reqId))
                if record is not None:
                    record.note = f"IB {errorCode}: {errorString}"
                    if errorCode == 202 and record.status not in {"Filled", "Rejected"}:
                        record.status = "Cancelled"
                        record.remaining = 0
                    elif (errorCode in SUBMISSION_REJECTIONS and record.status not in TERMINAL
                          and record.key not in self._working_orders):
                        record.status = "Rejected"
                        record.remaining = 0
                    record.pending = ""
                    record.revision += 1
                    result = copy.deepcopy(record)
                else:
                    result = None
            if result is not None:
                self.trade_emit("order", result)

    def connect_live(self, settings: Settings, cancel: threading.Event) -> None:
        if settings.client_id <= 0:
            raise ValueError("Trading requires a dedicated, nonzero API client ID.")
        self.open(settings, cancel)
        if cancel.is_set():
            raise InterruptedError("Trading connection cancelled.")
        self.reqManagedAccts()
        deadline = time.monotonic() + 10
        while not self.accounts_ready.wait(.1):
            if cancel.is_set() or self.shutdown.is_set():
                raise InterruptedError("Trading connection cancelled.")
            if time.monotonic() >= deadline:
                raise TimeoutError("IB did not return managed accounts.")
        if not self.accounts:
            raise ValueError("No supported live U-account found. DU paper accounts cannot trade in this app.")
        self.refresh_orders()
        deadline = time.monotonic() + 10
        while not self.open_orders_ready.wait(.1):
            if cancel.is_set():
                raise InterruptedError("Trading connection cancelled.")
            if time.monotonic() >= deadline:
                raise TimeoutError("Open-order snapshot timed out. Reconnect before trading.")

    def _connected(self, account: str) -> None:
        if (not self.isConnected() or not self.feed_connected or self.shutdown.is_set()
                or not self.ready.is_set()):
            raise ConnectionError("Trading is disconnected. Reconnect and refresh orders before acting.")
        if not live_account(account) or account not in self.accounts:
            raise ValueError("Account is not a verified live account on this connection.")

    def refresh_orders(self) -> None:
        if not self.accounts:
            raise ValueError("Connect to a live account first.")
        self._connected(self.accounts[0])
        self.open_orders_ready.clear()
        with self.lock:
            self.quote_requested.clear()
        self.reqAllOpenOrders()

    def openOrderEnd(self) -> None:
        self.open_orders_ready.set()
        self.trade_emit("log", "Open-order snapshot complete. Other API clients' orders are view-only.")

    def prepare(self, ticket: ComboTicket, cancel: threading.Event) -> PreparedCombo:
        ticket.validate()
        self._connected(ticket.account)
        resolved = self._resolve_legs(ticket.legs, ticket.account, cancel)
        prepared = PreparedCombo(uuid.uuid4().hex, ticket, resolved)
        with self.lock:
            self.prepared[prepared.token] = prepared
        return prepared

    def prepare_option(self, ticket: OptionTicket, cancel: threading.Event) -> PreparedOption:
        ticket.validate()
        self._connected(ticket.account)
        leg, = self._resolve_legs((TradeLeg(ticket.key, ticket.action),), ticket.account, cancel)
        prepared = PreparedOption(uuid.uuid4().hex, ticket, leg)
        with self.lock:
            self.prepared[prepared.token] = prepared
        return prepared

    def _resolve_legs(self, legs: tuple[TradeLeg, ...], account: str,
                      cancel: threading.Event) -> tuple[ResolvedLeg, ...]:
        resolved = []
        for leg in legs:
            if cancel.is_set():
                raise InterruptedError("Order review cancelled.")
            key = leg.key
            contract = Contract()
            contract.symbol, contract.secType = key.symbol, "OPT"
            contract.lastTradeDateOrContractMonth = key.expiration.replace("-", "")
            contract.strike, contract.right = key.strike, key.right
            contract.exchange, contract.currency = key.exchange, key.currency
            contract.multiplier, contract.tradingClass = key.multiplier, key.trading_class
            match = self._lookup_contract(contract, account, cancel, key.label)
            if (match.conId <= 0 or match.secType != "OPT" or match.symbol != key.symbol
                    or match.lastTradeDateOrContractMonth[:8] != key.expiration.replace("-", "")
                    or match.strike != key.strike or match.right != key.right
                    or match.currency != key.currency or match.multiplier != key.multiplier
                    or (key.trading_class and match.tradingClass != key.trading_class)):
                raise ValueError(f"Resolved contract differs from requested leg: {key.label}")
            with self.lock:
                self.quote_contracts[match.conId] = copy.deepcopy(match)
            resolved.append(ResolvedLeg(leg, match.conId, match.localSymbol))
        if len({leg.con_id for leg in resolved}) != len(resolved):
            raise ValueError("Multiple legs resolve to the same IB contract.")
        return tuple(resolved)

    def _lookup_contract(self, contract, account, cancel, label):
        event = threading.Event()
        with self.lock:
            req_id = self._next_request
            self._next_request += 1
            self.details[req_id] = []
            self.completed[req_id] = event
        try:
            self.reqContractDetails(req_id, contract)
            deadline = time.monotonic() + 15
            while not event.wait(.1):
                if cancel.is_set() or self.shutdown.is_set():
                    raise InterruptedError("Contract lookup cancelled.")
                self._connected(account)
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Contract lookup timed out: {label}")
            if cancel.is_set() or self.shutdown.is_set():
                raise InterruptedError("Contract lookup cancelled.")
            with self.lock:
                error = self.lookup_errors.get(req_id)
                matches = {c.conId: c for c in self.details[req_id]}
            if error:
                raise ValueError(error)
            if len(matches) != 1:
                raise ValueError(f"{label}: expected one contract, found {len(matches)}.")
            return next(iter(matches.values()))
        finally:
            with self.lock:
                self.details.pop(req_id, None)
                self.completed.pop(req_id, None)
                self.lookup_errors.pop(req_id, None)

    def request_order_quotes(self, record: OrderRecord) -> None:
        contract = record.contract
        signature = (contract.secType, contract.conId, contract.symbol,
                     contract.lastTradeDateOrContractMonth, contract.strike, contract.right,
                     contract.currency, contract.multiplier, contract.tradingClass,
                     tuple((leg.conId, leg.action, leg.ratio) for leg in contract.comboLegs or []))
        with self.lock:
            if self.quote_requested.get(record.key) == signature:
                return
            self.quote_requested[record.key] = signature
            self.quote_requests.put((copy.deepcopy(record), signature))
            if self.quote_worker is None or not self.quote_worker.is_alive():
                self.quote_worker = threading.Thread(target=self._resolve_quote_requests, daemon=True)
                self.quote_worker.start()

    def _resolve_quote_requests(self):
        while not self.shutdown.is_set():
            try:
                record, signature = self.quote_requests.get(timeout=.1)
            except queue.Empty:
                continue
            try:
                legs = self._order_quote_legs(record)
                error = ""
            except (ValueError, ConnectionError, TimeoutError, InterruptedError) as exc:
                legs, error = (), str(exc)
            with self.lock:
                current = self.quote_requested.get(record.key) == signature
            if current and not self.shutdown.is_set():
                self.trade_emit("order_legs", (record.key, legs, error))

    def _order_quote_legs(self, record: OrderRecord) -> tuple[TradeLeg, ...]:
        contract = record.contract
        if contract.secType == "OPT":
            match = self._quote_contract(contract.conId, record.order.account) if contract.conId > 0 else contract
            contracts = [(match, "BUY", 1)]
        elif contract.secType == "BAG" and contract.comboLegs:
            contracts = []
            for leg in contract.comboLegs:
                match = self._quote_contract(leg.conId, record.order.account)
                contracts.append((match, leg.action, leg.ratio))
        else:
            raise ValueError("Current midpoint is available for option and option-combination orders only.")
        result = []
        for match, action, ratio in contracts:
            expiry = match.lastTradeDateOrContractMonth[:8]
            expiration = f"{expiry[:4]}-{expiry[4:6]}-{expiry[6:8]}"
            key = OptionKey(match.symbol, expiration, match.strike, match.right, "SMART",
                            match.currency, match.tradingClass, match.multiplier)
            Selection(key.symbol, key.expiration, (key.strike,), (key.right,), key.exchange,
                      key.currency, key.trading_class, key.multiplier).validate()
            if action not in ("BUY", "SELL") or type(ratio) is not int or ratio <= 0:
                raise ValueError("Order contains an invalid option-leg action or ratio.")
            result.append(TradeLeg(key, action, ratio))
        return tuple(result)

    def _quote_contract(self, con_id: int, account: str) -> Contract:
        if con_id <= 0:
            raise ValueError("An order leg has no valid IB contract ID.")
        with self.lock:
            match = self.quote_contracts.get(con_id)
        if match is None:
            query = Contract()
            query.conId, query.exchange = con_id, "SMART"
            match = self._lookup_contract(query, account, self.shutdown, f"IB contract {con_id}")
            if match.conId != con_id or match.secType != "OPT":
                raise ValueError(f"IB contract {con_id} did not resolve to the requested option.")
            with self.lock:
                self.quote_contracts[con_id] = copy.deepcopy(match)
        return match

    def close(self) -> None:
        super().close()
        if self.quote_worker is not None:
            self.quote_worker.join(timeout=2)

    def discard(self, prepared: PreparedCombo | PreparedOption) -> None:
        with self.lock:
            self.prepared.pop(prepared.token, None)

    def _allocate(self) -> int:
        if self.next_order_id is None:
            raise ValueError("IB has not supplied an order ID.")
        order_id = self.next_order_id
        self.next_order_id += 1
        return order_id

    def submit(self, prepared: PreparedCombo) -> int:
        if not isinstance(prepared, PreparedCombo):
            raise ValueError("A combo submission requires a reviewed combo ticket.")
        self._connected(prepared.ticket.account)
        with self.lock:
            if self.prepared.pop(prepared.token, None) != prepared:
                raise ValueError("This review is no longer valid or has already been submitted.")
            order_id = self._allocate()
        ticket = prepared.ticket
        contract = Contract()
        contract.symbol = ticket.legs[0].key.symbol
        contract.secType, contract.currency, contract.exchange = "BAG", ticket.legs[0].key.currency, ticket.route
        contract.comboLegs = []
        for resolved in prepared.legs:
            combo = ComboLeg()
            combo.conId, combo.action, combo.ratio = resolved.con_id, resolved.leg.action, resolved.leg.ratio
            combo.exchange = ticket.route
            contract.comboLegs.append(combo)
        order = Order()
        order.account, order.action, order.orderType = ticket.account, "BUY", "LMT"
        order.totalQuantity, order.lmtPrice = ticket.quantity, float(ticket.signed_limit)
        order.tif, order.transmit = ticket.tif, True
        order.smartComboRoutingParams = [TagValue("NonGuaranteed", "0")]
        order.eTradeOnly, order.firmQuoteOnly = False, False
        order.orderRef = f"IBApp-{prepared.token[:16]}"
        return self._send_new(order_id, contract, order, "Submitting")

    def submit_option(self, prepared: PreparedOption) -> int:
        if not isinstance(prepared, PreparedOption):
            raise ValueError("An option submission requires a reviewed standalone option ticket.")
        ticket = prepared.ticket
        self._connected(ticket.account)
        with self.lock:
            if self.prepared.pop(prepared.token, None) != prepared:
                raise ValueError("This review is no longer valid or has already been submitted.")
            order_id = self._allocate()
        key = ticket.key
        contract = Contract()
        contract.conId, contract.localSymbol = prepared.leg.con_id, prepared.leg.local_symbol
        contract.symbol, contract.secType, contract.exchange = key.symbol, "OPT", ticket.route
        contract.lastTradeDateOrContractMonth = key.expiration.replace("-", "")
        contract.strike, contract.right, contract.currency = key.strike, key.right, key.currency
        contract.tradingClass, contract.multiplier = key.trading_class, key.multiplier
        order = Order()
        order.account, order.action, order.orderType = ticket.account, ticket.action, "LMT"
        order.totalQuantity, order.lmtPrice = ticket.quantity, float(ticket.limit)
        order.tif, order.transmit = ticket.tif, True
        order.eTradeOnly, order.firmQuoteOnly = False, False
        order.orderRef = f"IBApp-option-{prepared.token[:16]}"
        return self._send_new(order_id, contract, order, "Submitting")

    def _send_new(self, order_id: int, contract: Contract, order: Order, note: str) -> int:
        order.orderId, order.clientId, order.permId = order_id, self.clientId, 0
        record = OrderRecord(order_id, self.clientId, copy.deepcopy(contract), copy.deepcopy(order),
                             "PendingSubmit", remaining=order.totalQuantity, pending=note)
        with self.lock:
            self.orders[record.key] = record
        self.trade_emit("order", copy.deepcopy(record))
        try:
            self.placeOrder(order_id, contract, order)
        except Exception as exc:
            with self.lock:
                record.note = f"Submission outcome unknown: {exc}. Refresh orders; do not retry blindly."
                record.revision += 1
                result = copy.deepcopy(record)
            self.trade_emit("order", result)
            raise
        return order_id

    def openOrder(self, orderId: int, contract: Contract, order: Order, orderState) -> None:
        key = (order.clientId, orderId)
        with self.lock:
            previous = self.orders.get(key)
            record = OrderRecord(orderId, order.clientId, copy.deepcopy(contract), copy.deepcopy(order),
                                 orderState.status, remaining=order.totalQuantity)
            if previous is not None:
                record.filled, record.remaining = previous.filled, previous.remaining
                record.fill_known, record.average_fill = previous.fill_known, previous.average_fill
                record.revision = previous.revision + 1
                record.note = previous.note
                if previous.pending == "Cancel requested":
                    record.pending = previous.pending
                if previous.status == "Filled" or (
                    previous.status in TERMINAL and record.status != "Filled"
                ):
                    record.status = previous.status
            early = self.early_status.pop(key, None)
            if early is not None:
                record.status, record.filled, record.remaining, record.average_fill = early
                record.fill_known = True
            if record.status in TERMINAL:
                record.pending = ""
                record.remaining = 0
            if record.status in {"PreSubmitted", "Submitted", "Filled"} or record.filled > 0:
                self._working_orders.add(key)
            self.orders[key] = record
            self.next_order_id = max(self.next_order_id or 0, orderId + 1)
            result = copy.deepcopy(record)
        self.trade_emit("order", result)

    def orderStatus(self, orderId: int, status: str, filled: float, remaining: float,
                    avgFillPrice: float, permId: int, parentId: int, lastFillPrice: float,
                    clientId: int, whyHeld: str, mktCapPrice: float) -> None:
        key = clientId, orderId
        with self.lock:
            record = self.orders.get(key)
            if record is None:
                self.early_status[key] = (status, filled, remaining, avgFillPrice)
                return
            if record.status == "Filled" or (
                record.status in TERMINAL and status not in TERMINAL
            ):
                status, remaining = record.status, record.remaining
            record.status, record.remaining = status, remaining
            record.filled = max(record.filled, filled)
            record.fill_known, record.average_fill = True, avgFillPrice
            record.revision += 1
            if status in TERMINAL | {"Inactive"}:
                record.pending = ""
            elif record.pending.startswith("Submitting"):
                record.pending = ""
            if whyHeld:
                record.note = whyHeld
            if status in {"PreSubmitted", "Submitted", "Filled"} or record.filled > 0:
                self._working_orders.add(key)
            result = copy.deepcopy(record)
        self.trade_emit("order", result)

    def get_order(self, key: tuple[int, int]) -> OrderRecord:
        with self.lock:
            if key not in self.orders:
                raise ValueError("Refresh orders and select an existing order.")
            return copy.deepcopy(self.orders[key])

    def _editable(self, key: tuple[int, int], revision: int) -> OrderRecord:
        record = self.orders.get(key)
        if record is None or record.revision != revision:
            raise ValueError("Order changed since review. Refresh and review it again.")
        self._connected(record.order.account)
        if record.client_id != self.clientId:
            raise ValueError("This order belongs to another API client; it is view-only.")
        if record.pending:
            raise ValueError("Wait for IB to acknowledge the previous request, or refresh open orders.")
        return record

    def reprice(self, key: tuple[int, int], limit: Decimal, revision: int) -> None:
        price_value(str(limit))
        with self.lock:
            record = self._editable(key, revision)
            if record.status not in ACTIVE or record.order.orderType != "LMT":
                raise ValueError("Only an active limit order can be repriced.")
            if record.contract.secType == "OPT" and limit < 0:
                raise ValueError("Standalone option limit prices must be nonnegative.")
            contract, order = copy.deepcopy(record.contract), copy.deepcopy(record.order)
            order.lmtPrice = float(limit)
            record.pending = "Price change requested"
            record.revision += 1
            result = copy.deepcopy(record)
        self.trade_emit("order", result)
        self.placeOrder(record.order_id, contract, order)

    def cancel(self, key: tuple[int, int], revision: int) -> None:
        with self.lock:
            record = self._editable(key, revision)
            if record.status not in ACTIVE:
                raise ValueError("Only an active order can be canceled.")
            record.pending = "Cancel requested"
            record.revision += 1
            result = copy.deepcopy(record)
        self.trade_emit("order", result)
        self.cancelOrder(record.order_id)

    def resend(self, key: tuple[int, int], limit: Decimal, revision: int) -> int:
        price_value(str(limit))
        with self.lock:
            record = self._editable(key, revision)
            if record.status not in CANCELED or not record.fill_known:
                raise ValueError("Resend requires a confirmed cancellation and known fill quantity.")
            if key in self.resent:
                raise ValueError(f"This canceled order was already resent as {self.resent[key]}.")
            if record.contract.secType != "BAG" or record.order.orderType != "LMT":
                raise ValueError("Only canceled limit combo orders can be resent.")
            if not 2 <= len(record.contract.comboLegs or []) <= 5:
                raise ValueError("Resent combos must have between 2 and 5 legs.")
            if record.contract.exchange not in DIRECT_ROUTES:
                raise ValueError("Only direct-exchange combo orders can be resent here.")
            if limit == Decimal(str(record.order.lmtPrice)):
                raise ValueError("Enter an updated limit price before resending.")
            remaining = record.order.totalQuantity - record.filled
            if remaining <= 0:
                raise ValueError("No unfilled quantity remains to resend.")
            if record.order.parentId or record.order.ocaGroup:
                raise ValueError("Linked parent/OCA orders must be managed in TWS.")
            if any(param.tag == "NonGuaranteed" and param.value == "1"
                   for param in record.order.smartComboRoutingParams or []):
                raise ValueError("Non-guaranteed legging orders cannot be resent here.")
            contract, order = copy.deepcopy(record.contract), copy.deepcopy(record.order)
            order.smartComboRoutingParams = [
                param for param in order.smartComboRoutingParams or [] if param.tag != "NonGuaranteed"
            ] + [TagValue("NonGuaranteed", "0")]
            order.totalQuantity, order.lmtPrice = remaining, float(limit)
            order.transmit = True
            order.orderRef = f"IBApp-resend-{record.order_id}-{uuid.uuid4().hex[:8]}"
            order_id = self._allocate()
            self.resent[key] = order_id
            record.pending = f"Resent as {order_id}; do not resend again"
            record.revision += 1
            result = copy.deepcopy(record)
        self.trade_emit("order", result)
        return self._send_new(order_id, contract, order, f"Submitting resend of {record.order_id}")

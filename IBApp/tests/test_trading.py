import copy
import threading
import unittest
from dataclasses import replace
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock, patch

from ibapi.client import EClient
from ibapi.contract import Contract
from ibapi.order import Order
from ibapi.server_versions import MAX_CLIENT_VER, MIN_SERVER_VER_ORDER_CONTAINER
from ibapi.tag_value import TagValue

from option_recorder.core import Selection, Settings
from option_recorder.trading import ComboTicket, OptionTicket, TradeLeg, TradingBroker, price_value


def ticket(quantity=3, net="DEBIT"):
    keys = Selection("AAPL", "2027-01-15", (200., 210.), ("C",), "CBOE").contracts()
    return ComboTicket("U1234567", (TradeLeg(keys[0], "BUY"), TradeLeg(keys[1], "SELL", 2)),
                       quantity, Decimal("1.25"), net)

def fields(value):
    if isinstance(value, (list, tuple)):
        return [fields(item) for item in value]
    if hasattr(value, "__dict__"):
        return {key: fields(item) for key, item in vars(value).items()}
    return value


class TradingTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.broker = TradingBroker(lambda *event: self.events.append(event))
        self.broker.clientId = 20
        self.broker.accounts = ("U1234567",)
        self.broker.ready.set()
        self.broker.nextValidId(50)
        connected = patch.object(self.broker, "isConnected", return_value=True)
        connected.start()
        self.addCleanup(connected.stop)
        self.broker.placeOrder = Mock()
        self.broker.cancelOrder = Mock()
        self.broker.reqContractDetails = Mock(side_effect=self.resolve)

    def resolve(self, req_id, contract):
        match = copy.deepcopy(contract)
        match.conId = (int(contract.strike * 100) + (contract.right == "P")
                       + int(contract.lastTradeDateOrContractMonth[-4:]) * 100000)
        match.localSymbol = f"AAPL {contract.lastTradeDateOrContractMonth} {contract.right}{contract.strike}"
        self.broker.contractDetails(req_id, SimpleNamespace(contract=match))
        self.broker.contractDetailsEnd(req_id)

    def active_order(self):
        prepared = self.broker.prepare(ticket(), threading.Event())
        order_id = self.broker.submit(prepared)
        _, contract, order = self.broker.placeOrder.call_args.args
        self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="Submitted"))
        self.status(order_id, "Submitted", 0, order.totalQuantity)
        return self.broker.get_order((20, order_id))

    def status(self, order_id, status, filled=0, remaining=0, client=20):
        self.broker.orderStatus(order_id, status, filled, remaining, 1.2, 123, 0, 1.2, client, "", 0)

    def test_submit_one_combo_with_correct_debit_credit_signs_and_ratios(self):
        for net, expected in (("DEBIT", 1.25), ("CREDIT", -1.25)):
            prepared = self.broker.prepare(ticket(net=net), threading.Event())
            self.assertIn("LIVE account: U1234567", prepared.summary())
            self.assertIn("375.00 USD", prepared.summary())
            self.assertIn("not a margin requirement", prepared.summary())
            before = self.broker.placeOrder.call_count
            order_id = self.broker.submit(prepared)
            self.assertEqual(before + 1, self.broker.placeOrder.call_count)
            actual_id, contract, order = self.broker.placeOrder.call_args.args
            self.assertEqual(order_id, actual_id)
            self.assertEqual("BAG", contract.secType)
            self.assertEqual("CBOE", contract.exchange)
            self.assertEqual([("BUY", 1), ("SELL", 2)],
                             [(leg.action, leg.ratio) for leg in contract.comboLegs])
            self.assertEqual("BUY", order.action)
            self.assertEqual("LMT", order.orderType)
            self.assertEqual(3, order.totalQuantity)
            self.assertEqual(expected, order.lmtPrice)
            self.assertTrue(order.transmit)
            self.assertEqual([("NonGuaranteed", "0")],
                             [(param.tag, param.value) for param in order.smartComboRoutingParams])
            with self.assertRaises(ValueError):
                self.broker.submit(prepared)

    def test_order_quote_legs_reuse_qualification_and_resolve_reconnected_bag_conids(self):
        record = self.active_order()
        expected = tuple((leg.key.strike, leg.action, leg.ratio) for leg in ticket().legs)
        self.broker.reqContractDetails.reset_mock()
        legs = self.broker._order_quote_legs(record)
        self.assertEqual(expected, tuple((leg.key.strike, leg.action, leg.ratio) for leg in legs))
        self.assertTrue(all(leg.key.exchange == "SMART" for leg in legs))
        self.broker.reqContractDetails.assert_not_called()
        contracts = dict(self.broker.quote_contracts)
        self.broker.quote_contracts.clear()

        def by_id(req_id, request):
            self.broker.contractDetails(req_id, SimpleNamespace(contract=contracts[request.conId]))
            self.broker.contractDetailsEnd(req_id)

        self.broker.reqContractDetails.side_effect = by_id
        record.order.action = "SELL"
        resolved = self.broker._order_quote_legs(record)
        self.assertEqual(legs, resolved)
        self.assertEqual({leg.conId for leg in record.contract.comboLegs},
                         {call.args[1].conId for call in self.broker.reqContractDetails.call_args_list})
        self.assertEqual(2, self.broker.reqContractDetails.call_count)
        self.assertFalse(self.broker.completed)

    def test_order_quote_resolution_rejects_wrong_contract_id_instead_of_guessing_legs(self):
        record = self.active_order()
        contracts = dict(self.broker.quote_contracts)
        self.broker.quote_contracts.clear()

        def wrong_id(req_id, request):
            match = copy.deepcopy(contracts[request.conId])
            match.conId += 1
            self.broker.contractDetails(req_id, SimpleNamespace(contract=match))
            self.broker.contractDetailsEnd(req_id)

        self.broker.reqContractDetails.side_effect = wrong_id
        with self.assertRaisesRegex(ValueError, "did not resolve"):
            self.broker._order_quote_legs(record)
        self.assertFalse(self.broker.quote_contracts)

    def test_single_option_is_qualified_and_submitted_once_as_opt_not_one_leg_bag(self):
        for action in ("BUY", "SELL"):
            for right in ("C", "P"):
                with self.subTest(action=action, right=right):
                    key = replace(ticket().legs[0].key, exchange="SMART", right=right)
                    single = OptionTicket("U1234567", key, action, 2, Decimal("3.25"))
                    prepared = self.broker.prepare_option(single, threading.Event())
                    self.assertIn(f"{action} 2 x", prepared.summary())
                    self.assertIn("650.00 USD", prepared.summary())
                    self.broker.placeOrder.reset_mock()
                    with self.assertRaises(ValueError):
                        self.broker.submit(prepared)
                    self.broker.placeOrder.assert_not_called()
                    self.broker.submit_option(prepared)
                    _, contract, order = self.broker.placeOrder.call_args.args
                    self.assertEqual(("OPT", "SMART", key.strike, right, "100"),
                                     (contract.secType, contract.exchange, contract.strike,
                                      contract.right, contract.multiplier))
                    self.assertGreater(contract.conId, 0)
                    self.assertFalse(contract.comboLegs)
                    self.assertEqual((action, "LMT", 2, 3.25),
                                     (order.action, order.orderType, order.totalQuantity, order.lmtPrice))
                    self.assertFalse(order.smartComboRoutingParams)
                    with patch.object(self.broker, "serverVersion", return_value=MAX_CLIENT_VER), \
                         patch.object(self.broker, "sendMsg") as send:
                        EClient.placeOrder(self.broker, order.orderId, contract, order)
                    send.assert_called_once()
                    self.assertIn("\0OPT\0", send.call_args.args[0])
                    self.assertNotIn("\0BAG\0", send.call_args.args[0])
                    with self.assertRaises(ValueError):
                        self.broker.submit_option(prepared)
                    self.broker.placeOrder.assert_called_once()

    def test_invalid_or_unverified_single_option_cannot_be_submitted(self):
        key = replace(ticket().legs[0].key, exchange="SMART")
        original = OptionTicket("U1234567", key, "BUY", 1, Decimal("1"))
        for invalid in (
            replace(original, account="DU123"), replace(original, account="U999"),
            replace(original, action="SHORT"), replace(original, quantity=0),
            replace(original, quantity=True), replace(original, limit=Decimal("-1")),
            replace(original, limit=Decimal("NaN")), replace(original, route="BAD"),
            replace(original, key=replace(key, strike=0)),
        ):
            with self.subTest(ticket=invalid), self.assertRaises(ValueError):
                self.broker.prepare_option(invalid, threading.Event())
        self.broker.placeOrder.assert_not_called()
        prepared = self.broker.prepare_option(original, threading.Event())
        self.broker.discard(prepared)
        with self.assertRaises(ValueError):
            self.broker.submit_option(prepared)
        self.broker.placeOrder.assert_not_called()

    def test_real_ib_serializer_sends_explicit_guaranteed_net_limit_combo(self):
        for route in ("CBOE", "ISE", "BOX", "PHLX"):
            for net in ("DEBIT", "CREDIT"):
                for version in (MIN_SERVER_VER_ORDER_CONTAINER - 1, MAX_CLIENT_VER):
                    with self.subTest(route=route, net=net, version=version):
                        original = ticket(net=net)
                        candidate = replace(original, route=route, legs=tuple(
                            replace(leg, key=replace(leg.key, exchange=route))
                            for leg in original.legs
                        ))
                        prepared = self.broker.prepare(candidate, threading.Event())
                        self.broker.submit(prepared)
                        order_id, contract, order = self.broker.placeOrder.call_args.args
                        with patch.object(self.broker, "serverVersion", return_value=version), \
                             patch.object(self.broker, "sendMsg") as send:
                            EClient.placeOrder(self.broker, order_id, contract, order)
                        send.assert_called_once()
                        wire = send.call_args.args[0].split("\0")
                        self.assertEqual(route, wire[wire.index("BAG") + 5])
                        order_type = wire.index("LMT")
                        self.assertEqual(str(float(candidate.signed_limit)), wire[order_type + 1])
                        self.assertEqual("", wire[order_type + 2])
                        first_leg = wire.index(str(contract.comboLegs[0].conId))
                        self.assertEqual(str(len(contract.comboLegs)), wire[first_leg - 1])
                        expected = []
                        for leg in contract.comboLegs:
                            expected.extend((str(leg.conId), str(leg.ratio), leg.action, route,
                                             "0", "0", "", "-1"))
                        expected.extend(("0", "1", "NonGuaranteed", "0"))
                        self.assertEqual(expected, wire[first_leg:first_leg + len(expected)])
                        self.assertNotIn("REL", wire)
                        self.assertNotIn("MKT", wire)

    def test_resend_adds_guaranteed_flag_to_legacy_orders_without_mutating_the_original(self):
        for params in (None, [TagValue("LeginPrio", "-1")]):
            with self.subTest(params=params):
                record = self.active_order()
                record.order.smartComboRoutingParams = params
                self.broker.openOrder(record.order_id, record.contract, record.order,
                                      SimpleNamespace(status="Submitted"))
                self.status(record.order_id, "Cancelled", 1, 0)
                canceled = self.broker.get_order(record.key)
                self.broker.resend(canceled.key, Decimal("1.5"), canceled.revision)
                order = self.broker.placeOrder.call_args.args[2]
                self.assertEqual([(param.tag, param.value) for param in params or []]
                                 + [("NonGuaranteed", "0")],
                                 [(param.tag, param.value) for param in order.smartComboRoutingParams])
                self.assertEqual(fields(params),
                                 fields(self.broker.get_order(record.key).order.smartComboRoutingParams))

    def test_paper_unknown_accounts_invalid_tickets_and_non_guaranteed_routes_rejected(self):
        original = ticket()
        cases = [
            replace(original, account="DU123"), replace(original, account="F123"),
            replace(original, legs=original.legs[:1]), replace(original, legs=original.legs * 2),
            replace(original, legs=original.legs * 3),
            replace(original, quantity=0), replace(original, limit=Decimal("NaN")),
            replace(original, limit=Decimal("-1")), replace(original, route="SMART"),
            replace(original, legs=(original.legs[0], replace(
                original.legs[1], key=replace(original.legs[1].key, symbol="MSFT")
            ))),
        ]
        for candidate in cases:
            with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                self.broker.prepare(candidate, threading.Event())
        self.broker.placeOrder.assert_not_called()
        with self.assertRaises(ValueError):
            self.broker.prepare(replace(original, account="U999"), threading.Event())
        for text in ("abc", "NaN", "Infinity"):
            with self.assertRaises(ValueError):
                price_value(text)

    def test_up_to_five_distinct_legs_are_accepted_but_six_are_rejected(self):
        keys = Selection("AAPL", "2027-01-15", (200., 210., 220., 230., 240., 250.),
                         ("C",), "CBOE").contracts()
        legs = tuple(TradeLeg(key, "BUY" if index % 2 == 0 else "SELL")
                     for index, key in enumerate(keys))
        five = replace(ticket(), legs=legs[:5])
        self.assertEqual(5, len(self.broker.prepare(five, threading.Event()).legs))
        with self.assertRaisesRegex(ValueError, "2 and 5"):
            self.broker.prepare(replace(five, legs=legs), threading.Event())
        self.broker.placeOrder.assert_not_called()

    def test_vertical_calendar_and_diagonal_spreads_work_for_calls_and_puts(self):
        for right in ("C", "P"):
            first = Selection("AAPL", "2027-01-15", (200.,), (right,), "CBOE").contracts()[0]
            for kind, expiration, strike in (
                ("vertical", "2027-01-15", 210.),
                ("calendar", "2027-02-19", 200.),
                ("diagonal", "2027-02-19", 210.),
            ):
                with self.subTest(right=right, kind=kind):
                    second = replace(first, expiration=expiration, strike=strike)
                    candidate = replace(ticket(), legs=(TradeLeg(first, "BUY"), TradeLeg(second, "SELL")))
                    prepared = self.broker.prepare(candidate, threading.Event())
                    self.assertEqual(2, len({leg.con_id for leg in prepared.legs}))
                    self.assertEqual({right}, {leg.leg.key.right for leg in prepared.legs})
                    self.assertIn(expiration, prepared.summary())
        self.broker.placeOrder.assert_not_called()

    def test_connection_verifies_accounts_and_waits_for_open_order_snapshot(self):
        self.broker.accounts = ()
        with patch.object(self.broker, "open"), \
             patch.object(self.broker, "reqManagedAccts", side_effect=lambda:
                          self.broker.managedAccounts("DU111,U1234567")), \
             patch.object(self.broker, "reqAllOpenOrders", side_effect=self.broker.openOrderEnd) as refresh:
            self.broker.connect_live(Settings(client_id=20), threading.Event())
            self.assertEqual(("U1234567",), self.broker.accounts)
            refresh.assert_called_once()
        self.broker.accounts_ready.clear()
        with patch.object(self.broker, "open"), \
             patch.object(self.broker, "reqManagedAccts", side_effect=lambda:
                          self.broker.managedAccounts("DU111")), \
             self.assertRaisesRegex(ValueError, "No supported live"):
            self.broker.connect_live(Settings(client_id=20), threading.Event())

    def test_resolution_must_match_requested_leg_and_cancellation_sends_nothing(self):
        def incorrect(req_id, contract):
            contract.symbol = "MSFT"
            self.resolve(req_id, contract)

        self.broker.reqContractDetails.side_effect = incorrect
        with self.assertRaisesRegex(ValueError, "differs"):
            self.broker.prepare(ticket(), threading.Event())
        self.assertFalse(self.broker.details)
        self.assertFalse(self.broker.prepared)
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(InterruptedError):
            self.broker.prepare(ticket(), cancel)
        self.broker.placeOrder.assert_not_called()

    def test_reprice_preserves_every_other_order_and_contract_field(self):
        record = self.active_order()
        self.broker.reprice(record.key, Decimal("-0.75"), record.revision)
        actual_id, contract, modified = self.broker.placeOrder.call_args.args
        self.assertEqual(record.order_id, actual_id)
        expected = copy.deepcopy(record.order)
        expected.lmtPrice = -.75
        self.assertEqual(fields(expected), fields(modified))
        self.assertEqual(fields(record.contract), fields(contract))
        self.assertEqual(1.25, self.broker.get_order(record.key).order.lmtPrice)
        self.assertEqual("Price change requested", self.broker.get_order(record.key).pending)
        self.assertEqual(2, self.broker.placeOrder.call_count)

    def test_stale_review_other_clients_and_filled_orders_cannot_be_modified(self):
        record = self.active_order()
        self.status(record.order_id, "Submitted", 1, 2)
        with self.assertRaisesRegex(ValueError, "changed since review"):
            self.broker.reprice(record.key, Decimal("1.5"), record.revision)
        other = copy.deepcopy(record.order)
        other.clientId = 99
        self.broker.openOrder(800, record.contract, other, SimpleNamespace(status="Submitted"))
        external = self.broker.get_order((99, 800))
        with self.assertRaisesRegex(ValueError, "another API client"):
            self.broker.cancel(external.key, external.revision)
        self.status(record.order_id, "Filled", 3, 0)
        latest = self.broker.get_order(record.key)
        with self.assertRaises(ValueError):
            self.broker.reprice(latest.key, Decimal("1.5"), latest.revision)
        self.assertEqual(1, self.broker.placeOrder.call_count)

    def test_cancel_waits_for_ack_then_resend_has_new_id_new_price_and_only_unfilled_quantity(self):
        record = self.active_order()
        self.status(record.order_id, "Submitted", 1, 2)
        record = self.broker.get_order(record.key)
        self.broker.cancel(record.key, record.revision)
        self.broker.cancelOrder.assert_called_once_with(record.order_id)
        self.assertEqual("Submitted", self.broker.get_order(record.key).status)
        with self.assertRaises(ValueError):
            current = self.broker.get_order(record.key)
            self.broker.resend(current.key, Decimal("1.5"), current.revision)
        self.status(record.order_id, "Cancelled", 1, 0)
        canceled = self.broker.get_order(record.key)
        with self.assertRaisesRegex(ValueError, "updated limit"):
            self.broker.resend(canceled.key, Decimal("1.25"), canceled.revision)
        new_id = self.broker.resend(canceled.key, Decimal("1.5"), canceled.revision)
        self.assertNotEqual(record.order_id, new_id)
        sent_id, contract, order = self.broker.placeOrder.call_args.args
        self.assertEqual(new_id, sent_id)
        self.assertEqual(2, order.totalQuantity)
        self.assertEqual(1.5, order.lmtPrice)
        self.assertEqual(0, order.permId)
        self.assertEqual("Cancelled", self.broker.get_order(record.key).status)
        self.assertEqual(1.25, self.broker.get_order(record.key).order.lmtPrice)
        self.status(record.order_id, "Cancelled", 1, 0)
        duplicate = self.broker.get_order(record.key)
        with self.assertRaises(ValueError):
            self.broker.resend(duplicate.key, Decimal("1.75"), duplicate.revision)
        self.assertEqual(2, self.broker.placeOrder.call_count)

    def test_cancellation_acknowledgment_202_clears_pending_submit_and_allows_resend(self):
        record = self.active_order()
        self.status(record.order_id, "PendingSubmit", 1, 2)
        record = self.broker.get_order(record.key)
        self.broker.cancel(record.key, record.revision)
        self.assertEqual("PendingSubmit", self.broker.get_order(record.key).status)
        self.broker.error(record.order_id, 202, "Order Canceled")
        canceled = self.broker.get_order(record.key)
        self.assertEqual("Cancelled", canceled.status)
        self.assertEqual("", canceled.pending)
        self.assertEqual(0, canceled.remaining)
        self.assertEqual(1, canceled.filled)
        self.assertEqual("Cancelled", self.events[-1][1].status)
        self.broker.resend(canceled.key, Decimal("1.5"), canceled.revision)
        self.assertEqual(2, self.broker.placeOrder.call_args.args[2].totalQuantity)

    def test_canceled_order_cannot_revert_to_late_pending_or_submitted_status(self):
        for confirmed in ("Cancelled", "ApiCancelled"):
            record = self.active_order()
            self.status(record.order_id, confirmed, 1, 0)
            for late in ("PendingSubmit", "PendingCancel", "Submitted"):
                self.status(record.order_id, late, 0, 3)
                latest = self.broker.get_order(record.key)
                self.assertEqual(confirmed, latest.status)
                self.assertEqual("", latest.pending)
                self.assertEqual(0, latest.remaining)
                self.assertEqual(1, latest.filled)
            self.broker.openOrder(record.order_id, record.contract, record.order,
                                  SimpleNamespace(status="PendingSubmit"))
            self.assertEqual(confirmed, self.broker.get_order(record.key).status)

    def test_cancel_ack_does_not_invent_unknown_fills_or_override_a_full_fill(self):
        prepared = self.broker.prepare(ticket(), threading.Event())
        order_id = self.broker.submit(prepared)
        self.broker.error(order_id, 202, "Order Canceled")
        canceled = self.broker.get_order((20, order_id))
        self.assertEqual("Cancelled", canceled.status)
        self.assertFalse(canceled.fill_known)
        with self.assertRaisesRegex(ValueError, "known fill"):
            self.broker.resend(canceled.key, Decimal("1.5"), canceled.revision)
        self.status(order_id, "Filled", 3, 0)
        self.broker.error(order_id, 202, "Order Canceled")
        self.status(order_id, "PendingSubmit", 0, 3)
        latest = self.broker.get_order(canceled.key)
        self.assertEqual("Filled", latest.status)
        self.assertEqual(3, latest.filled)
        self.assertEqual(0, latest.remaining)

    def test_cancel_error_is_not_treated_as_confirmed_cancellation(self):
        record = self.active_order()
        self.broker.cancel(record.key, record.revision)
        self.broker.error(record.order_id, 10147, "Order not found")
        latest = self.broker.get_order(record.key)
        self.assertEqual("Submitted", latest.status)
        self.assertIn("10147", latest.note)

    def test_submit_rejection_is_terminal_and_cannot_be_canceled_or_resent(self):
        for error_code in (10043, 201):
            with self.subTest(error_code=error_code):
                prepared = self.broker.prepare(ticket(), threading.Event())
                order_id = self.broker.submit(prepared)
                _, contract, order = self.broker.placeOrder.call_args.args
                self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="PendingSubmit"))
                self.broker.error(order_id, error_code, "Missing or invalid NonGuaranteed value")
                key = (20, order_id)
                rejected = self.broker.get_order(key)
                self.assertEqual("Rejected", rejected.status)
                self.assertEqual("", rejected.pending)
                self.assertEqual(0, rejected.remaining)
                self.assertFalse(rejected.fill_known)
                for late in ("PendingSubmit", "Submitted", "Inactive"):
                    self.status(order_id, late, 0, 3)
                    self.assertEqual("Rejected", self.broker.get_order(key).status)
                self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="PendingSubmit"))
                self.broker.error(order_id, 202, "Order Canceled")
                rejected = self.broker.get_order(key)
                self.assertEqual("Rejected", rejected.status)
                for operation in (
                    lambda: self.broker.cancel(key, rejected.revision),
                    lambda: self.broker.reprice(key, Decimal("1.5"), rejected.revision),
                    lambda: self.broker.resend(key, Decimal("1.5"), rejected.revision),
                ):
                    with self.assertRaises(ValueError):
                        operation()
        self.assertEqual(2, self.broker.placeOrder.call_count)
        self.broker.cancelOrder.assert_not_called()

    def test_rejected_price_modification_does_not_reject_the_working_order(self):
        record = self.active_order()
        self.broker.reprice(record.key, Decimal("1.5"), record.revision)
        self.broker.error(record.order_id, 10043, "Missing or invalid NonGuaranteed value")
        latest = self.broker.get_order(record.key)
        self.assertEqual("Submitted", latest.status)
        self.assertEqual(1.25, latest.order.lmtPrice)
        self.assertEqual("", latest.pending)
        self.assertIn("10043", latest.note)

    def test_order_ids_advance_past_other_clients_and_unknown_submission_is_not_retried(self):
        contract = Contract()
        order = Order()
        order.clientId, order.account = 77, "U1234567"
        self.broker.openOrder(900, contract, order, SimpleNamespace(status="Submitted"))
        prepared = self.broker.prepare(ticket(), threading.Event())
        self.broker.placeOrder.side_effect = ConnectionError("Network lost")
        with self.assertRaises(ConnectionError):
            self.broker.submit(prepared)
        self.assertEqual(901, self.broker.placeOrder.call_args.args[0])
        self.assertIn("outcome unknown", self.broker.get_order((20, 901)).note)
        with self.assertRaises(ValueError):
            self.broker.submit(prepared)
        self.assertEqual(1, self.broker.placeOrder.call_count)

    def test_early_partial_fill_status_is_preserved_when_order_details_arrive(self):
        self.status(22, "Submitted", 1, 2)
        contract, order = Contract(), Order()
        order.clientId, order.totalQuantity, order.account = 20, 3, "U1234567"
        self.broker.openOrder(22, contract, order, SimpleNamespace(status="Submitted"))
        record = self.broker.get_order((20, 22))
        self.assertEqual(1, record.filled)
        self.assertTrue(record.fill_known)
        self.assertEqual(2, record.remaining)

    def test_late_lower_fill_count_cannot_duplicate_fills_on_resend(self):
        record = self.active_order()
        self.status(record.order_id, "Submitted", 2, 1)
        self.status(record.order_id, "Cancelled", 1, 0)
        latest = self.broker.get_order(record.key)
        self.assertEqual(2, latest.filled)
        self.broker.resend(latest.key, Decimal("1.5"), latest.revision)
        self.assertEqual(1, self.broker.placeOrder.call_args.args[2].totalQuantity)

    def test_valid_api_order_zero_can_be_managed_by_its_nonzero_owner(self):
        self.broker.next_order_id = 0
        record = self.active_order()
        self.assertEqual(0, record.order_id)
        self.broker.cancel(record.key, record.revision)
        self.broker.cancelOrder.assert_called_once_with(0)


if __name__ == "__main__":
    unittest.main()

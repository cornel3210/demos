import math
import csv
import queue
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from ibapi.decoder import Decoder
from ibapi.server_versions import MIN_SERVER_VER_PRICE_BASED_VOLATILITY

from option_recorder.broker import IBProvider, finite_value
from option_recorder.core import (
    BatchCycle, CsvRecorder, Quote, RecordingSession, Selection, Settings, StrikeQuery, utc_now,
)


KEY = Selection("AAPL", "2027-01-15", (200.0,), ("C",)).contracts()[0]


def wait_until(predicate):
    deadline = time.monotonic() + 3
    while not predicate() and time.monotonic() < deadline:
        time.sleep(.01)
    if not predicate():
        raise AssertionError("Timed out waiting for broker subscriptions")


class BrokerTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.provider = IBProvider(lambda *event: self.events.append(event))
        self.provider.quotes[1000] = Quote(KEY)

    def test_prices_support_live_and_delayed_and_clear_unavailable(self):
        self.provider.tickPrice(1000, 1, 12.5, None)
        self.provider.tickPrice(1000, 67, 13, None)
        self.assertEqual(12.5, self.provider.quotes[1000].bid)
        self.assertEqual(13, self.provider.quotes[1000].ask)
        self.assertTrue(self.provider.quotes[1000].bid_at)
        self.provider.tickPrice(1000, 1, -1, None)
        self.assertIsNone(self.provider.quotes[1000].bid)

    def test_model_greeks_and_unavailable_sentinels(self):
        self.provider.tickOptionComputation(1000, 13, 0, .3, -.5, 12, 0, .01, .2, -.1, 200)
        quote = self.provider.quotes[1000]
        self.assertEqual(-.5, quote.delta)
        self.assertEqual(.01, quote.gamma)
        self.assertEqual(-.1, quote.theta)
        self.provider.tickOptionComputation(1000, 11, 0, .9, .9, 12, 0, .9, .9, .9, 200)
        self.assertEqual(-.5, quote.delta)
        self.provider.tickOptionComputation(1000, 83, 0, -1, -2, -1, 0, -2, -2, -2, -1)
        for name in ("implied_volatility", "delta", "gamma", "vega", "theta",
                     "model_price", "underlying_price"):
            self.assertIsNone(getattr(quote, name))

    def test_invalid_numbers(self):
        for value in (None, math.inf, math.nan, 1.7976931348623157e308):
            self.assertIsNone(finite_value(value))

    def test_real_ib_message_loop_survives_missing_greeks_and_processes_next_quote(self):
        for version in (MIN_SERVER_VER_PRICE_BASED_VOLATILITY - 1,
                        MIN_SERVER_VER_PRICE_BASED_VOLATILITY):
            with self.subTest(version=version):
                self.provider.quotes[1000] = Quote(KEY)
                self.provider.tickOptionComputation(1000, 13, 0, .3, -.5, 12, 0, .01, .2, -.1, 200)
                self.provider.decoder = Decoder(self.provider, version)
                if version < MIN_SERVER_VER_PRICE_BASED_VOLATILITY:
                    header = ("21", "6", "1000", "13")
                else:
                    header = ("21", "1000", "13", "0")
                unavailable = header + ("-1", "-2", "-1", "-1", "-2", "-2", "-2", "-1")
                price = ("1", "3", "1000", "1", "12.5", "1", "0")
                for packet in (unavailable, price):
                    self.provider.msg_queue.put(("\0".join(packet) + "\0").encode("ascii"))
                with patch.object(self.provider, "isConnected",
                                  side_effect=lambda: not self.provider.msg_queue.empty()), \
                     patch.object(self.provider, "disconnect"):
                    self.provider._read_messages()
                self.assertEqual("", self.provider.subscription_failure)
                self.assertTrue(self.provider.msg_queue.empty())
                quote = self.provider.quotes[1000]
                self.assertEqual(12.5, quote.bid)
                for name in ("implied_volatility", "delta", "gamma", "vega", "theta",
                             "model_price", "underlying_price"):
                    self.assertIsNone(getattr(quote, name), name)
                self.assertTrue(quote.greeks_at)
                self.assertEqual("PARTIAL", quote.row(utc_now(), True)["status"])

    def test_unexpected_reader_error_is_logged_and_exposed_to_recorder(self):
        with patch.object(self.provider, "run", side_effect=ValueError("Invalid callback payload")):
            self.provider._read_messages()
        self.assertFalse(self.provider.feed_connected)
        self.assertIn("ValueError: Invalid callback payload", self.events[-1][1])
        self.assertIn("Traceback", self.events[-1][1])
        with self.assertRaisesRegex(RuntimeError, "Invalid callback payload"):
            self.provider.reconciled()

    def test_connection_loss_stops_further_requests_instead_of_false_success(self):
        self.provider.connectionClosed()
        with self.assertRaisesRegex(RuntimeError, "connection closed"):
            self.provider.reconciled()
        sent = []
        with self.assertRaises(ConnectionError):
            self.provider._paced(lambda: sent.append(True), stop=threading.Event())
        self.assertFalse(sent)

    def test_504_marks_connection_unusable_even_without_connection_closed_callback(self):
        self.provider.error(1000, 504, "Not connected")
        self.assertFalse(self.provider.feed_connected)
        with self.assertRaisesRegex(RuntimeError, "Not connected"):
            self.provider.reconciled()

    def test_error_and_data_type(self):
        self.provider.marketDataType(1000, 3)
        self.provider.error(1000, 354, "Not subscribed")
        self.assertEqual("Delayed", self.provider.quotes[1000].data_type)
        self.assertIn("Not subscribed", self.provider.quotes[1000].error)

    def test_snapshot_is_a_copy_and_disconnect_is_visible(self):
        self.provider.tickPrice(1000, 1, 10, None)
        quotes, connected = self.provider.snapshot()
        self.assertFalse(connected)
        self.provider.tickPrice(1000, 1, 20, None)
        self.assertEqual(10, quotes[0].bid)

    def test_ambiguous_contract_is_not_subscribed(self):
        provider = IBProvider(lambda *event: None)
        provider.ready.set()

        def details(req_id, contract):
            for con_id in (1, 2):
                provider.contractDetails(req_id, SimpleNamespace(
                    contract=SimpleNamespace(conId=con_id, localSymbol="AAPL", exchange="SMART")
                ))
            provider.contractDetailsEnd(req_id)

        with patch.object(provider, "connect"), patch.object(provider, "run"), \
             patch.object(provider, "isConnected", return_value=True), \
             patch.object(provider, "reqMarketDataType"), \
             patch.object(provider, "reqContractDetails", side_effect=details), \
             patch.object(provider, "reqMktData") as subscribe:
            provider.start(Settings(selections=[Selection(
                "AAPL", "2027-01-15", (200.0,), ("C",)
            )]), threading.Event())
            wait_until(lambda: bool(provider.quotes[1000].error))
            subscribe.assert_not_called()
            provider.close()
        self.assertIn("found 2", provider.quotes[1000].error)

    def test_successful_contract_resolution_and_subscription(self):
        provider = IBProvider(lambda *event: None)
        provider.ready.set()
        contract = SimpleNamespace(conId=123, localSymbol="AAPL  270115C00200000", exchange="")

        def details(req_id, request):
            provider.contractDetails(req_id, SimpleNamespace(contract=contract))
            provider.contractDetailsEnd(req_id)

        with patch.object(provider, "connect"), patch.object(provider, "run"), \
             patch.object(provider, "isConnected", return_value=True), \
             patch.object(provider, "reqMarketDataType"), \
             patch.object(provider, "reqContractDetails", side_effect=details), \
             patch.object(provider, "reqMktData") as subscribe:
            provider.start(Settings(selections=[Selection(
                "AAPL", "2027-01-15", (200.0,), ("C",)
            )]), threading.Event())
            wait_until(lambda: 1000 in provider.subscribed)
            subscribe.assert_called_once_with(1000, SimpleNamespace(
                conId=123, localSymbol="AAPL  270115C00200000", exchange="SMART"
            ), "", False, False, [])
            provider.close()
        self.assertEqual(123, provider.quotes[1000].con_id)
        self.assertEqual("", contract.exchange)


class LiveWatchlistTests(unittest.TestCase):
    @contextmanager
    def broker(self, resolver=None, emit=lambda *event: None):
        provider = IBProvider(emit)
        provider.ready.set()

        def details(req_id, request):
            if resolver and resolver(provider, req_id, request):
                return
            provider.contractDetails(req_id, SimpleNamespace(contract=SimpleNamespace(
                conId=req_id, localSymbol=request.symbol, exchange=request.exchange
            )))
            provider.contractDetailsEnd(req_id)

        def tick(req_id, contract, *args):
            provider.tickPrice(req_id, 1, 10, None)

        with patch.object(provider, "connect") as connect, \
             patch.object(provider, "disconnect") as disconnect, \
             patch.object(provider, "isConnected", return_value=True), \
             patch.object(provider, "run"), \
             patch.object(provider, "reqMarketDataType"), \
             patch.object(provider, "reqContractDetails", side_effect=details), \
             patch.object(provider, "reqMktData", side_effect=tick) as subscribe, \
             patch.object(provider, "reqHistoricalTicks"), \
             patch.object(provider, "cancelMktData") as cancel:
            try:
                yield provider, connect, disconnect, subscribe, cancel
            finally:
                provider.close()

    def test_change_stocks_dates_strikes_and_empty_watchlist_without_reconnecting(self):
        initial = Selection("AAPL", "2027-01-15", (200., 210.), ("C",))
        with self.broker() as (provider, connect, disconnect, subscribe, cancel):
            provider.start(Settings(selections=[initial]), threading.Event())
            wait_until(lambda: len(provider.subscribed) == 2)
            ids = {q.key.strike: req_id for req_id, q in provider.quotes.items()}
            retained = provider.quotes[ids[200.]]
            original_timestamp = retained.bid_at
            changed = [
                replace(initial, strikes=(200., 220.)),
                Selection("MSFT", "2027-02-19", (400.,), ("P",)),
            ]
            provider.update_selections(changed)
            wait_until(lambda: len(provider.subscribed) == 3 and subscribe.call_count == 4)
            self.assertIs(retained, provider.quotes[ids[200.]])
            self.assertEqual(original_timestamp, retained.bid_at)
            cancel.assert_called_once_with(ids[210.])
            self.assertEqual(4, subscribe.call_count)
            connect.assert_called_once()
            disconnect.assert_not_called()
            provider.update_selections(changed)
            time.sleep(.15)
            self.assertEqual(4, subscribe.call_count)
            provider.update_selections([])
            wait_until(lambda: not provider.subscribed)
            self.assertEqual([], provider.snapshot()[0])
            provider.tickPrice(ids[200.], 1, 99, None)
            self.assertEqual([], provider.snapshot()[0])
            provider.update_selections([initial])
            wait_until(lambda: len(provider.subscribed) == 2)
            self.assertNotIn(ids[200.], provider.quotes)
            connect.assert_called_once()
            disconnect.assert_not_called()

    def test_strike_discovery_shares_connection_without_touching_subscriptions(self):
        initial = Selection("AAPL", "2027-01-15", (200.,), ("C",))

        def resolver(provider, req_id, request):
            if request.strike != 0:
                return False
            for strike, right in ((200., "C"), (200., "P"), (210., "P")):
                provider.contractDetails(req_id, SimpleNamespace(contract=SimpleNamespace(
                    conId=int(strike * 10) + (right == "P"), strike=strike, right=right,
                    lastTradeDateOrContractMonth="20270115",
                )))
            provider.contractDetailsEnd(req_id)
            return True

        with self.broker(resolver) as (provider, connect, disconnect, subscribe, cancel):
            provider.start(Settings(selections=[initial]), threading.Event())
            wait_until(lambda: len(provider.subscribed) == 1)
            quote = provider.quotes[1000]
            options = provider.discover_options(
                StrikeQuery("AAPL", "2027-01-15", 200, 210), threading.Event()
            )
            self.assertEqual({(200., "C"), (200., "P"), (210., "P")},
                             {(key.strike, key.right) for key in options})
            self.assertIs(quote, provider.quotes[1000])
            self.assertEqual({1000}, provider.subscribed)
            provider.update_selections([replace(initial, strikes=(200., 220.))])
            wait_until(lambda: len(provider.subscribed) == 2 and not provider.details)
            self.assertEqual({1000, 1002}, provider.subscribed)
            self.assertFalse(provider.details)
            connect.assert_called_once()
            disconnect.assert_not_called()
            cancel.assert_not_called()

    def test_slow_setup_is_bounded_and_live_updates_resume_fair_paged_sampling(self):
        blocked = threading.Event()
        updated = threading.Event()
        samples = queue.Queue()
        initial = Selection("AAPL", "2027-01-15", (200.,), ("C",))
        slow = replace(initial, strikes=(210.,))
        new_stock = Selection("MSFT", "2027-02-19", (400.,), ("P",))

        def resolver(provider, req_id, request):
            if request.strike == 210:
                blocked.set()
                return True
            return False

        def emit(kind, payload):
            if kind == "sample":
                samples.put(payload)
            elif kind == "updated":
                updated.set()

        with tempfile.TemporaryDirectory() as directory, \
             self.broker(resolver, emit) as (provider, connect, disconnect, subscribe, cancel):
            session = RecordingSession(
                Settings(selections=[initial], output_directory=directory, interval_seconds=1,
                         batch_collect_seconds=1, batch_pause_seconds=.1,
                         batch_setup_timeout_seconds=1),
                provider, emit,
            )
            try:
                session.start()
                wait_until(lambda: len(provider.subscribed) == 1)
                samples.get(timeout=3)
                session.update_selections([initial, slow])
                self.assertTrue(updated.wait(1))
                self.assertTrue(blocked.wait(1))
                rows = samples.get(timeout=3)
                by_strike = {row["strike"]: row for row in rows}
                self.assertEqual(10, by_strike[200.]["bid"])
                self.assertEqual("WAITING_FOR_PRICES", by_strike[210.]["status"])
                self.assertTrue(session.thread.is_alive())
                session.update_selections([initial, new_stock])
                recorded = set()
                for _ in range(4):
                    rows = samples.get(timeout=3)
                    self.assertEqual(1, len({row["symbol"] for row in rows}))
                    recorded.update((row["symbol"], row["expiration"]) for row in rows)
                    if len(recorded) == 2:
                        break
                self.assertEqual({("AAPL", "2027-01-15"), ("MSFT", "2027-02-19")}, recorded)
                connect.assert_called_once()
                disconnect.assert_not_called()
            finally:
                session.stop()
                session.thread.join(3)
            self.assertFalse(session.thread.is_alive())
            self.assertFalse(provider.manager.is_alive())
            files = list(Path(directory).glob("*AAPL*.csv"))
            self.assertEqual(1, len(files))
            with files[0].open(newline="", encoding="utf-8") as handle:
                saved = list(csv.DictReader(handle))
            self.assertGreaterEqual(sum(row["strike"] == "200.0" for row in saved), 3)

    def test_real_manager_large_rotation_never_overlaps_pages_or_exceeds_199(self):
        active = set()
        operations = []
        selections = [
            Selection("AAPL", "2027-01-15", tuple(range(1, 254))),
            Selection("MSFT", "2027-02-19", (400,)),
        ]
        settings = Settings(selections=selections, batch_size=199,
                            batch_collect_seconds=1, batch_pause_seconds=.5)
        events = []
        with tempfile.TemporaryDirectory() as directory, self.broker() as (
            provider, connect, disconnect, subscribe, cancel
        ):
            def unpaced(operation, *args, stop):
                if stop.is_set() or provider.shutdown.is_set():
                    return False
                operation(*args)
                return True

            def subscribe_tick(req_id, contract, *args):
                active.add(req_id)
                operations.append(("subscribe", req_id))
                self.assertLessEqual(len(active), 199)
                provider.tickPrice(req_id, 1, 10, None)

            def cancel_tick(req_id):
                active.remove(req_id)
                operations.append(("cancel", req_id))

            subscribe.side_effect = subscribe_tick
            cancel.side_effect = cancel_tick
            with patch.object(provider, "_paced", side_effect=unpaced):
                provider.start(replace(settings, selections=[]), threading.Event())
                cycle = BatchCycle(settings, provider, CsvRecorder(Path(directory)),
                                   lambda *event: events.append(event))
                now = 0
                expected_sizes = [199, 2, 199, 108]
                for size in expected_sizes:
                    before = len(operations)
                    self.assertFalse(active)
                    cycle.step(now)
                    wait_until(provider.reconciled)
                    cycle.step(now)
                    self.assertEqual(size, len(active))
                    self.assertEqual({"subscribe"}, {op for op, _ in operations[before:]})
                    cycle.step(now + 1)
                    wait_until(provider.reconciled)
                    self.assertFalse(active)
                    cycle.step(now + 1)
                    cycle.step(now + 1.49)
                    self.assertFalse(active)
                    now += 1.5
                sampled = [row for kind, rows in events if kind == "sample" for row in rows]
                self.assertCountEqual(
                    [(key.symbol, key.expiration, key.strike, key.right) for key in settings.contracts],
                    [(row["symbol"], row["expiration"], row["strike"], row["right"]) for row in sampled],
                )
                connect.assert_called_once()
                disconnect.assert_not_called()
                with self.assertRaisesRegex(ValueError, "subscription limit"):
                    provider.update_selections(selections)

    def test_details_subscribe_and_cancel_requests_are_all_paced(self):
        initial = Selection("AAPL", "2027-01-15", (200., 210.), ("C",))
        with self.broker() as (provider, _, _, subscribe, cancel):
            requests = []
            details = provider.reqContractDetails.side_effect
            tick = subscribe.side_effect

            def record_details(*args):
                requests.append(("details", time.monotonic()))
                details(*args)

            def record_subscription(*args):
                requests.append(("subscribe", time.monotonic()))
                tick(*args)

            provider.reqContractDetails.side_effect = record_details
            subscribe.side_effect = record_subscription
            cancel.side_effect = lambda *args: requests.append(("cancel", time.monotonic()))
            provider.start(Settings(selections=[initial]), threading.Event())
            wait_until(provider.reconciled)
            provider.update_selections([])
            wait_until(provider.reconciled)
            self.assertEqual(["details", "subscribe", "details", "subscribe", "cancel", "cancel"],
                             [kind for kind, _ in requests])
            self.assertTrue(all(b[1] - a[1] >= .045 for a, b in zip(requests, requests[1:])))

    def test_drain_waits_for_inflight_request_and_cache_never_reuses_quote_values(self):
        initial = Selection("AAPL", "2027-01-15", (200.,), ("C",))
        entered, release = threading.Event(), threading.Event()
        with self.broker() as (provider, _, _, subscribe, cancel):
            tick = subscribe.side_effect

            def blocked_tick(*args):
                entered.set()
                release.wait(2)
                tick(*args)

            subscribe.side_effect = blocked_tick
            provider.start(Settings(selections=[initial]), threading.Event())
            try:
                self.assertTrue(entered.wait(1))
                provider.tickOptionComputation(1000, 13, 0, .3, .5, 12, 0, .01, .2, -.1, 200)
                provider.update_selections([])
                self.assertFalse(provider.reconciled())
            finally:
                release.set()
            wait_until(provider.reconciled)
            cancel.assert_called_once_with(1000)
            provider.update_selections([initial])
            wait_until(provider.reconciled)
            self.assertEqual(1, provider.reqContractDetails.call_count)
            current_id = next(iter(provider.quotes))
            self.assertNotEqual(1000, current_id)
            provider.tickPrice(1000, 1, 999, None)
            provider.tickOptionComputation(1000, 13, 0, .9, .9, 99, 0, .9, .9, -.9, 999)
            quote = provider.snapshot()[0][0]
            self.assertEqual(10, quote.bid)
            self.assertIsNone(quote.delta)
            self.assertEqual("", quote.greeks_at)

    def test_subscription_worker_failure_is_reported_to_rotation_controller(self):
        initial = Selection("AAPL", "2027-01-15", (200.,), ("C",))
        with self.broker() as (provider, _, _, subscribe, _):
            subscribe.side_effect = RuntimeError("Subscription send failed")
            provider.start(Settings(selections=[initial]), threading.Event())
            wait_until(lambda: bool(provider.subscription_failure))
            with self.assertRaisesRegex(RuntimeError, "Subscription send failed"):
                provider.reconciled()

    def test_socket_loss_after_first_sample_stops_rotation_and_preserves_csv(self):
        events = []
        sampled = threading.Event()

        def emit(kind, payload):
            events.append((kind, payload))
            if kind == "sample" and payload:
                sampled.set()

        initial = Selection("AAPL", "2027-01-15", (200.,), ("C",))
        with tempfile.TemporaryDirectory() as directory, self.broker(emit=emit) as (
            provider, _, _, subscribe, _
        ):
            settings = Settings(
                selections=[initial, replace(initial, expiration="2027-02-19"),
                            replace(initial, expiration="2027-03-19")],
                output_directory=directory, interval_seconds=1, batch_collect_seconds=1,
                batch_pause_seconds=1,
            )
            session = RecordingSession(settings, provider, emit)
            session.start()
            try:
                self.assertTrue(sampled.wait(3))
                requests = subscribe.call_count
                provider.isConnected.return_value = False
                provider.connectionClosed()
                session.thread.join(3)
                self.assertFalse(session.thread.is_alive())
                self.assertEqual(requests, subscribe.call_count)
                self.assertTrue(any(kind == "fatal" and "connection closed" in str(payload)
                                    for kind, payload in events))
                self.assertFalse(any("IB 504" in str(payload) for _, payload in events))
                paths = list(Path(directory).glob("*.csv"))
                self.assertEqual(1, len(paths))
                with paths[0].open(newline="", encoding="utf-8") as handle:
                    saved = list(csv.DictReader(handle))
                self.assertEqual("2027-01-15", saved[0]["expiration"])
                self.assertEqual("10", saved[0]["bid"])
            finally:
                session.stop()
                session.thread.join(3)

    def test_shutdown_interrupts_long_request_pacing_wait(self):
        provider = IBProvider(lambda *args: None)
        provider.request_gap = 30
        provider.last_request_at = time.monotonic()
        called = []
        thread = threading.Thread(target=lambda: provider._paced(
            lambda: called.append(True), stop=threading.Event()
        ), daemon=True)
        with patch.object(provider, "isConnected", return_value=True):
            thread.start()
            wait_until(provider.request_lock.locked)
            provider.close()
            thread.join(1)
        self.assertFalse(thread.is_alive())
        self.assertFalse(called)


class StrikeDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.provider = IBProvider(lambda *args: None)
        self.provider.ready.set()
        self.query = StrikeQuery("AAPL", "2027-01-15", 200, 220)

    def match(self, req_id, strike=200, right="C", con_id=1, expiration="20270115"):
        self.provider.contractDetails(req_id, SimpleNamespace(contract=SimpleNamespace(
            strike=strike, right=right, conId=con_id, lastTradeDateOrContractMonth=expiration
        )))

    def discover(self, callback, timeout=1):
        with patch.object(self.provider, "isConnected", return_value=True), \
             patch.object(self.provider, "reqContractDetails", side_effect=callback):
            return self.provider.discover_options(self.query, threading.Event(), timeout)

    def test_only_listed_strikes_sides_and_exact_expiration_are_returned(self):
        def response(req_id, contract):
            self.assertEqual("20270115", contract.lastTradeDateOrContractMonth)
            self.assertEqual("OPT", contract.secType)
            self.assertEqual(0, contract.strike)
            self.assertEqual("", contract.right)
            self.match(req_id)
            self.match(req_id)
            self.match(req_id, right="P", con_id=2)
            self.match(req_id, strike=210, right="P", con_id=3)
            self.match(req_id, strike=230, con_id=4)
            self.match(req_id, strike=205, con_id=5, expiration="20270219")
            self.provider.contractDetailsEnd(req_id)

        options = self.discover(response)
        self.assertEqual({(200., "C"), (200., "P"), (210., "P")},
                         {(key.strike, key.right) for key in options})
        self.assertFalse(self.provider.details)
        self.assertFalse(self.provider.completed)

    def test_ambiguous_contracts_are_rejected(self):
        def response(req_id, contract):
            self.match(req_id, con_id=1)
            self.match(req_id, con_id=2)
            self.provider.contractDetailsEnd(req_id)

        with self.assertRaisesRegex(ValueError, "Multiple option contracts"):
            self.discover(response)

    def test_broker_error_is_reported_instead_of_empty_success(self):
        def response(req_id, contract):
            self.provider.error(req_id, 200, "No security definition")

        with self.assertRaisesRegex(ValueError, "No security definition"):
            self.discover(response)
        self.assertFalse(self.provider.lookup_errors)

    def test_timeout_does_not_return_partial_chain(self):
        with self.assertRaises(TimeoutError):
            self.discover(lambda req_id, contract: self.match(req_id), timeout=.01)
        self.assertFalse(self.provider.details)
        self.assertFalse(self.provider.completed)

    def test_cancelled_lookup_releases_request_state(self):
        cancel = threading.Event()

        def response(req_id, contract):
            cancel.set()

        with patch.object(self.provider, "isConnected", return_value=True), \
             patch.object(self.provider, "reqContractDetails", side_effect=response), \
             self.assertRaises(InterruptedError):
            self.provider.discover_options(self.query, cancel)
        self.assertFalse(self.provider.details)
        self.assertFalse(self.provider.completed)


if __name__ == "__main__":
    unittest.main()

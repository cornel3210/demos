import csv
import queue
import tempfile
import threading
import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from ibapi.client import EClient
from ibapi.contract import Contract
from ibapi.server_versions import MAX_CLIENT_VER

from option_recorder.broker import IBProvider
from option_recorder.core import COLUMNS, Quote, RecordingSession, Selection, Settings, timestamp
from option_recorder.market_data import historical_quote_time, recording_market_type
from option_recorder.spreads import MonitoredPrice
from option_recorder.subscription_budget import SubscriptionBudget


NOW = datetime(2026, 11, 24, 22, tzinfo=timezone.utc)
KEY = Selection("AAPL", "2027-01-15", (200.,), ("C",)).contracts()[0]


class MarketModeTests(unittest.TestCase):
    def test_eastern_session_boundaries_weekends_and_daylight_saving(self):
        for moment, expected in (
            ("2026-11-24T14:29:59+00:00", 2), ("2026-11-24T14:30:00+00:00", 1),
            ("2026-11-24T20:59:59+00:00", 1), ("2026-11-24T21:00:00+00:00", 2),
            ("2026-11-28T15:00:00+00:00", 2), ("2026-11-29T15:00:00+00:00", 2),
            ("2026-03-09T13:29:59+00:00", 2), ("2026-03-09T13:30:00+00:00", 1),
            ("2026-07-14T19:59:59+00:00", 1), ("2026-07-14T20:00:00+00:00", 2),
        ):
            for configured in (1, 2):
                with self.subTest(moment=moment, legacy_setting=configured):
                    self.assertEqual(expected, recording_market_type(configured, datetime.fromisoformat(moment)))
        for mode in (3, 4):
            self.assertEqual(mode, recording_market_type(mode, NOW))

    def test_provider_changes_mode_only_at_session_transitions(self):
        provider = IBProvider(lambda *args: None)
        provider.request_gap = 0
        stop = threading.Event()
        with patch.object(provider, "isConnected", return_value=True), \
             patch.object(provider, "reqMarketDataType") as request:
            for moment in ("2026-11-24T14:29:00+00:00", "2026-11-24T14:30:00+00:00",
                           "2026-11-24T15:00:00+00:00", "2026-11-24T21:00:00+00:00"):
                with patch("option_recorder.broker.utc_now", return_value=datetime.fromisoformat(moment)):
                    provider._refresh_market_type(stop)
            self.assertEqual([2, 1, 2], [call.args[0] for call in request.call_args_list])


class HistoricalFallbackTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.provider = IBProvider(lambda *args: self.events.append(args))
        self.provider._next_request = 2000
        self.provider.request_gap = 0
        self.provider.reqHistoricalTicks = Mock()
        self.provider.quotes[1000] = Quote(KEY, bid=10, data_type="Frozen")
        self.provider.subscribed.add(1000)
        contract = Contract()
        contract.conId, contract.symbol, contract.secType = 123, "AAPL", "OPT"
        contract.exchange, contract.currency = "SMART", "USD"
        self.provider.contract_cache[KEY] = contract
        self.history = self.provider.history
        self.history.started[1000] = 0
        self.stop = threading.Event()
        connected = patch.object(self.provider, "isConnected", return_value=True)
        connected.start()
        self.addCleanup(connected.stop)
        clock = patch("option_recorder.market_data.utc_now", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def tick(self, age=3600, bid=9, ask=11, size_bid=1, size_ask=1):
        return SimpleNamespace(time=int((NOW - timedelta(seconds=age)).timestamp()),
                               priceBid=bid, priceAsk=ask, sizeBid=size_bid, sizeAsk=size_ask)

    def request(self, now=3):
        self.history.poll(self.stop, now)
        return self.provider.reqHistoricalTicks.call_args.args[0]

    def test_two_connections_share_historical_request_pacing(self):
        budget = SubscriptionBudget()
        self.provider.subscription_budget = budget
        other = IBProvider(lambda *args: None)
        other.subscription_budget = budget
        other.quotes[1000] = Quote(KEY)
        other.subscribed.add(1000)
        other.history.started[1000] = 0
        other.contract_cache[KEY] = self.provider.contract_cache[KEY]
        other.reqHistoricalTicks = Mock()
        with patch.object(other, "isConnected", return_value=True):
            self.history.poll(self.stop, 3)
            self.provider.reqHistoricalTicks.assert_called_once()
            other.history.poll(self.stop, 23.99)
            other.reqHistoricalTicks.assert_not_called()
            other.history.poll(self.stop, 24.1)
            other.reqHistoricalTicks.assert_called_once()

    def test_failed_history_send_releases_shared_send_reservation(self):
        budget = SubscriptionBudget()
        self.provider.subscription_budget = budget
        with patch.object(self.provider, "_paced", side_effect=ConnectionError("socket lost")):
            with self.assertRaisesRegex(ConnectionError, "socket lost"):
                self.history.poll(self.stop, 3)
        self.assertFalse(budget.history_sending)
        self.assertTrue(budget.reserve_history(budget.next_history_at))

    def test_fallback_has_original_quote_time_and_preserves_receipt_csv_contract(self):
        self.provider.quotes[1000].last = 999
        request = self.request()
        args = self.provider.reqHistoricalTicks.call_args.args
        self.assertEqual(("", "20261124 22:00:00 UTC", 1, "BID_ASK", 0, True, []), args[2:])
        self.provider.historicalTicksBidAsk(request, [self.tick()], True)
        quote = self.provider.snapshot()[0][0]
        self.assertEqual((9, 11), (quote.bid, quote.ask))
        self.assertEqual(NOW - timedelta(hours=1), historical_quote_time(quote.data_type))
        self.assertEqual(timestamp(NOW), quote.bid_at)
        self.assertEqual(timestamp(NOW), quote.ask_at)
        self.assertIsNone(self.provider.quotes[1000].ask)
        row = quote.row(NOW, True)
        self.assertEqual(set(COLUMNS), set(row))
        self.assertEqual("3600s", MonitoredPrice.from_row(row).age(NOW))
        self.assertEqual(10, row["mid"])
        self.provider.marketDataType(1000, 1)
        self.provider.tickPrice(1000, 1, 12, None)
        self.provider.tickPrice(1000, 2, 13, None)
        live = self.provider.snapshot()[0][0]
        self.assertEqual((12, 13, "Live"), (live.bid, live.ask, live.data_type))

    def test_waits_for_stream_and_does_not_request_history_for_a_valid_zero_bid(self):
        self.history.poll(self.stop, 1.99)
        self.provider.reqHistoricalTicks.assert_not_called()
        self.provider.quotes[1000].bid, self.provider.quotes[1000].ask = 0, 1
        self.history.poll(self.stop, 3)
        self.provider.reqHistoricalTicks.assert_not_called()
        self.provider.quotes[1000].bid = 2
        self.history.poll(self.stop, 3)
        self.provider.reqHistoricalTicks.assert_called_once()

    def test_collects_all_callback_parts_and_rejects_a_withdrawn_latest_quote(self):
        request = self.request()
        self.provider.historicalTicksBidAsk(request, [self.tick(age=3601)], False)
        self.assertFalse(self.history.results)
        self.provider.historicalTicksBidAsk(
            request, [self.tick(age=3600, bid=0, size_bid=0)], True,
        )
        self.assertFalse(self.history.results)
        self.assertIn("withdrawn", self.provider.snapshot()[0][0].error)
        self.assertEqual("", self.provider.subscription_failure)

    def test_empty_invalid_crossed_and_future_historical_ticks_are_explicit_errors(self):
        for ticks in ([], [self.tick(bid=float("nan"))], [self.tick(bid=12, ask=11)],
                      [self.tick(age=-60)]):
            with self.subTest(ticks=ticks):
                self.history.last_attempt.clear()
                self.history.next_request_at = 0
                request = self.request()
                self.provider.historicalTicksBidAsk(request, ticks, True)
                self.assertFalse(self.history.results)
                self.assertIn("no valid last historical", self.provider.snapshot()[0][0].error)

    def test_error_and_timeout_are_visible_but_do_not_stop_streaming(self):
        request = self.request()
        self.provider.error(request, 162, "No historical data")
        self.assertIn("162", self.provider.snapshot()[0][0].error)
        self.assertIsNone(self.history.pending)
        self.history.poll(self.stop, 63.1)
        late_request = self.provider.reqHistoricalTicks.call_args.args[0]
        self.history.poll(self.stop, 78.2)
        self.assertIn("timed out", self.provider.snapshot()[0][0].error)
        self.provider.historicalTicksBidAsk(late_request, [self.tick()], True)
        self.assertFalse(self.history.results)
        self.assertEqual("", self.provider.subscription_failure)
        self.provider.tickPrice(1000, 2, 12, None)
        self.assertEqual("", self.provider.snapshot()[0][0].error)

    def test_global_history_pacing_single_pending_and_fair_contract_selection(self):
        second = replace(KEY, strike=210)
        self.provider.quotes[1001] = Quote(second)
        self.provider.contract_cache[second] = self.provider.contract_cache[KEY]
        self.provider.subscribed.add(1001)
        self.history.started[1001] = 0
        request = self.request()
        self.history.poll(self.stop, 4)
        self.provider.reqHistoricalTicks.assert_called_once()
        self.provider.historicalTicksBidAsk(request, [self.tick()], True)
        self.history.poll(self.stop, 23.99)
        self.provider.reqHistoricalTicks.assert_called_once()
        self.history.poll(self.stop, self.history.next_request_at)
        self.assertEqual(2, self.provider.reqHistoricalTicks.call_count)
        self.assertEqual(second, self.history.pending.key)
        self.assertEqual(1001, self.history.pending.subscription_id)

    def test_late_reply_after_page_removal_never_populates_a_new_activation(self):
        request = self.request()
        self.provider.update_selections([])
        self.provider.update_selections([Selection("AAPL", "2027-01-15", (200.,), ("C",))])
        self.provider.historicalTicksBidAsk(request, [self.tick()], True)
        self.assertFalse(self.history.results)
        self.assertIsNone(self.provider.snapshot()[0][0].bid)
        self.assertIsNone(self.history.pending)

    def test_stop_and_shutdown_prevent_additional_history_requests(self):
        self.stop.set()
        self.history.poll(self.stop, 3)
        self.stop.clear()
        self.provider.shutdown.set()
        self.history.poll(self.stop, 3)
        self.provider.reqHistoricalTicks.assert_not_called()

    def test_real_sdk_serializes_bid_ask_request_without_network_transport(self):
        self.request()
        args = self.provider.reqHistoricalTicks.call_args.args
        with patch.object(self.provider, "serverVersion", return_value=MAX_CLIENT_VER), \
             patch.object(self.provider, "sendMsg") as send:
            EClient.reqHistoricalTicks(self.provider, *args)
        send.assert_called_once()
        wire = send.call_args.args[0].split("\0")
        self.assertIn("BID_ASK", wire)
        self.assertIn("20261124 22:00:00 UTC", wire)
        self.assertNotIn("TRADES", wire)

    def test_real_recording_manager_records_historical_pair_when_streaming_quotes_are_missing(self):
        samples = queue.Queue()
        failures = []

        def emit(kind, payload):
            if kind == "sample":
                samples.put(payload)
            elif kind == "fatal":
                failures.append(payload)

        provider = IBProvider(emit)
        provider.ready.set()
        provider.history.GRACE = 0

        def resolve(req_id, contract):
            contract.conId, contract.localSymbol = 123, "AAPL C200"
            provider.contractDetails(req_id, SimpleNamespace(contract=contract))
            provider.contractDetailsEnd(req_id)

        def historical(req_id, *args):
            provider.historicalTicksBidAsk(req_id, [self.tick()], True)

        with tempfile.TemporaryDirectory() as directory, \
             patch.object(provider, "connect"), patch.object(provider, "disconnect"), \
             patch.object(provider, "run"), patch.object(provider, "isConnected", return_value=True), \
             patch.object(provider, "reqMarketDataType"), \
             patch.object(provider, "reqContractDetails", side_effect=resolve), \
             patch.object(provider, "reqMktData"), patch.object(provider, "cancelMktData"), \
             patch.object(provider, "reqHistoricalTicks", side_effect=historical) as history:
            session = RecordingSession(
                Settings(selections=[Selection("AAPL", "2027-01-15", (200.,), ("C",))],
                         output_directory=directory, interval_seconds=1,
                         batch_collect_seconds=1, batch_pause_seconds=.1), provider, emit,
            )
            try:
                session.start()
                rows = samples.get(timeout=4)
                self.assertEqual((9, 11, 10), (rows[0]["bid"], rows[0]["ask"], rows[0]["mid"]))
                self.assertIn("Historical BID_ASK", rows[0]["data_type"])
                history.assert_called_once()
            finally:
                session.stop()
                session.thread.join(3)
            self.assertFalse(session.thread.is_alive())
            self.assertFalse(failures)
            with next(Path(directory).glob("*.csv")).open(newline="", encoding="utf-8") as handle:
                reader = csv.DictReader(handle)
                self.assertEqual(COLUMNS, reader.fieldnames)
                self.assertIn("Historical BID_ASK", next(reader)["data_type"])


if __name__ == "__main__":
    unittest.main()

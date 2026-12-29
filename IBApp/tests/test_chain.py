import copy
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from ibapi.contract import Contract

from option_recorder.broker import IBProvider
from option_recorder.chain import ChainSession, load_option_chains, load_stock_reference, nearby_strikes
from option_recorder.core import Selection, Settings
from option_recorder.subscription_budget import SubscriptionBudget
from option_recorder.quote_pool import SharedQuotes, WarmQuotes
from test_broker import wait_until


SELECTION = Selection("AAPL", "2027-01-15", (100., 110., 120.))


@contextmanager
def transport(provider, active=None, maximum=199):
    active = active if active is not None else set()
    lock = threading.Lock()
    provider.ready.set()
    provider.request_gap = 0

    def details(req_id, request):
        contract = copy.copy(request)
        contract.conId = 123 if request.secType == "STK" else int(request.strike * 100) + (request.right == "P")
        contract.localSymbol = request.symbol
        provider.contractDetails(req_id, SimpleNamespace(contract=contract))
        provider.contractDetailsEnd(req_id)

    def chain(req_id, *args):
        provider.securityDefinitionOptionParameter(
            req_id, "SMART", 123, "AAPL", "100", {"20270115", "20270219"}, {100., 110., 120.}
        )
        provider.securityDefinitionOptionParameterEnd(req_id)

    def subscribe(req_id, *args):
        with lock:
            active.add((provider, req_id))
            if len(active) > maximum:
                raise AssertionError(f"Subscription cap exceeded: {len(active)} > {maximum}")
        provider.tickPrice(req_id, 1, 10, None)
        provider.tickPrice(req_id, 2, 12, None)

    def cancel(req_id):
        active.discard((provider, req_id))

    def disconnect():
        active.difference_update(key for key in list(active) if key[0] is provider)

    with ExitStack() as stack:
        for name, effect in (
            ("connect", None), ("run", None), ("disconnect", disconnect),
            ("reqMarketDataType", None), ("reqHistoricalTicks", None),
            ("reqContractDetails", details), ("reqSecDefOptParams", chain),
            ("reqMktData", subscribe), ("cancelMktData", cancel),
        ):
            stack.enter_context(patch.object(provider, name, side_effect=effect))
        stack.enter_context(patch.object(provider, "isConnected", return_value=True))
        yield provider


class SharedBudgetTests(unittest.TestCase):
    def test_connections_share_message_spacing_and_history_send_reservation(self):
        budget = SubscriptionBudget()
        providers = [IBProvider(lambda *args: None) for _ in range(2)]
        sent = []
        with ExitStack() as stack:
            for provider in providers:
                provider.subscription_budget = budget
                provider.request_gap = .025
                stack.enter_context(patch.object(provider, "isConnected", return_value=True))
                provider._paced(lambda: sent.append(time.monotonic()), stop=threading.Event())
        self.assertGreaterEqual(sent[1] - sent[0], .025)
        self.assertTrue(budget.reserve_history(10))
        self.assertFalse(budget.reserve_history(100))
        budget.history_sent(121)
        self.assertFalse(budget.reserve_history(120))
        self.assertTrue(budget.reserve_history(121))

    def test_recording_reservation_waits_for_cancellation_release_pause(self):
        budget = SubscriptionBudget(4)
        chain, recorder = object(), object()
        with patch("option_recorder.subscription_budget.time.monotonic", return_value=10):
            for req_id in range(4):
                self.assertTrue(budget.acquire(chain, req_id, "chain"))
            budget.reserve_recorder(3)
            self.assertEqual(1, budget.capacity("chain"))
            self.assertFalse(budget.acquire(recorder, 0, "recorder"))
            for req_id in range(3):
                budget.release(chain, req_id, 2)
            self.assertFalse(budget.acquire(recorder, 0, "recorder"))
        with patch("option_recorder.subscription_budget.time.monotonic", return_value=12):
            for req_id in range(3):
                self.assertTrue(budget.acquire(recorder, req_id, "recorder"))
            self.assertFalse(budget.acquire(recorder, 4, "recorder"))
            self.assertFalse(budget.acquire(chain, 4, "chain"))
        budget.disconnect(recorder, "recorder")
        self.assertEqual(4, budget.capacity("chain"))
        self.assertTrue(budget.acquire(chain, 4, "chain"))

    def test_real_managers_do_not_overlap_lines_when_recording_starts(self):
        budget = SubscriptionBudget(4)
        chain, recorder = IBProvider(lambda *args: None), IBProvider(lambda *args: None)
        active = set()
        chain.subscription_budget, chain.budget_role = budget, "chain"
        recorder.subscription_budget = budget
        settings = Settings(batch_size=4, batch_pause_seconds=.1, request_spacing_seconds=.025)
        stop = threading.Event()
        with transport(chain, active, 4), transport(recorder, active, 4):
            try:
                chain.start(replace(settings, selections=[replace(SELECTION, strikes=(100., 110.))]), stop)
                wait_until(lambda: len(chain.subscribed) == 4)
                recorder.start(replace(settings, batch_size=3, selections=[
                    replace(SELECTION, rights=("C",))
                ]), stop)
                wait_until(lambda: bool(recorder.inflight))
                self.assertFalse(recorder.subscribed)
                chain.update_selections([])
                wait_until(lambda: len(recorder.subscribed) == 3)
                self.assertEqual(3, len(active))
                self.assertFalse(recorder.subscription_failure)
                self.assertFalse(chain.subscription_failure)
                self.assertEqual(1, budget.capacity("chain"))
            finally:
                recorder.close()
                chain.close()
        self.assertFalse(active)
        self.assertFalse(budget.leases)

    def test_shutdown_interrupts_subscription_waiting_for_budget(self):
        budget = SubscriptionBudget(1)
        recorder = object()
        budget.reserve_recorder(1)
        self.assertTrue(budget.acquire(recorder, 1, "recorder"))
        chain = IBProvider(lambda *args: None)
        chain.subscription_budget, chain.budget_role = budget, "chain"
        with transport(chain):
            chain.start(Settings(batch_size=1, selections=[
                replace(SELECTION, strikes=(100.,), rights=("C",))
            ]), threading.Event())
            wait_until(lambda: bool(chain.inflight))
            chain.close()
            self.assertFalse(chain.manager.is_alive())
            chain.reqMktData.assert_not_called()
        self.assertEqual({(recorder, 1): "recorder"}, budget.leases)


class ChainDiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.provider = IBProvider(lambda *args: None)
        self.stop = threading.Event()

    def test_strike_window_counts_listed_strikes_instead_of_dollars(self):
        strikes = (80., 90., 95., 100., 110., 130., 200.)
        self.assertEqual((90., 95., 100., 110., 130.), nearby_strikes(strikes, 102, 2))
        self.assertEqual((80., 90., 95.), nearby_strikes(strikes, 80, 2))
        self.assertEqual((200.,), nearby_strikes(strikes, 200, 0))
        for value in (float("nan"), 0, float("inf")):
            with self.assertRaises(ValueError):
                nearby_strikes(strikes, value)

    def test_stock_reference_shares_budget_and_is_canceled_before_option_requests(self):
        budget = SubscriptionBudget()
        self.provider.subscription_budget = budget
        self.provider.budget_role = "chain"
        with transport(self.provider):
            def prices(req_id, contract, *args):
                self.assertEqual("STK", contract.secType)
                self.provider.marketDataType(req_id, 2)
                for tick_type, value in ((1, 100), (2, 102), (4, 101.5)):
                    self.provider.tickPrice(req_id, tick_type, value, None)
            self.provider.reqMktData.side_effect = prices
            quote = load_stock_reference(self.provider, "AAPL", "USD", self.stop)
            self.assertEqual((101.5, "last"), quote.reference)
            self.assertEqual("Frozen", quote.data_type)
            self.provider.cancelMktData.assert_called_once()
            self.assertFalse(budget.leases)
            self.assertFalse(self.provider.stock_quotes)
            self.assertFalse(self.provider.completed)
            budget.reserve_recorder(199)
            with self.assertRaisesRegex(ValueError, "reserves all quote lines"):
                load_stock_reference(self.provider, "AAPL", "USD", self.stop)
            self.assertEqual(1, self.provider.reqMktData.call_count)

    def test_discovers_actual_expirations_and_separates_contract_classes(self):
        def metadata(req_id, *args):
            for exchange, underlying, name, multiplier in (
                ("SMART", 123, "AAPL", "100"), ("SMART", 123, "AAPL1", "10"),
                ("CBOE", 123, "AAPL", "100"), ("SMART", 999, "OTHER", "100"),
            ):
                self.provider.securityDefinitionOptionParameter(
                    req_id, exchange, underlying, name, multiplier,
                    {"20270219", "20270115"}, {120., 100., 110.}
                )
            self.provider.securityDefinitionOptionParameterEnd(req_id)

        with transport(self.provider), patch.object(self.provider, "reqSecDefOptParams", side_effect=metadata):
            chains = load_option_chains(self.provider, " aapl ", "usd", self.stop)
            self.assertEqual(["AAPL", "AAPL1"], [chain.trading_class for chain in chains])
            self.assertEqual(("2027-01-15", "2027-02-19"), chains[0].expirations)
            self.assertEqual((100., 110., 120.), chains[0].strikes)
            self.assertEqual("10", chains[1].multiplier)
            self.provider.reqMktData.assert_not_called()
        self.assertFalse(self.provider.completed)
        self.assertFalse(self.provider.details)
        self.assertFalse(self.provider.option_chains)
        self.provider.securityDefinitionOptionParameter(1001, "SMART", 123, "LATE", "100", set(), set())
        self.assertFalse(self.provider.option_chains)

    def test_metadata_error_timeout_and_cancel_discard_partial_results(self):
        with transport(self.provider):
            self.provider.reqSecDefOptParams.side_effect = lambda req_id, *args: self.provider.error(
                req_id, 200, "No security definition")
            with self.assertRaisesRegex(ValueError, "No security definition"):
                load_option_chains(self.provider, "AAPL", "USD", self.stop)
            self.provider.reqSecDefOptParams.side_effect = lambda req_id, *args: (
                self.provider.securityDefinitionOptionParameter(req_id, "SMART", 123, "AAPL", "100",
                                                                {"20270115"}, {100.})
            )
            with self.assertRaisesRegex(TimeoutError, "partial results were discarded"):
                load_option_chains(self.provider, "AAPL", "USD", self.stop, timeout=0)
            self.stop.set()
            with self.assertRaises(InterruptedError):
                load_option_chains(self.provider, "AAPL", "USD", self.stop)
        self.assertFalse(self.provider.option_chains)
        self.assertFalse(self.provider.details)
        self.assertFalse(self.provider.completed)

    def test_ambiguous_stock_does_not_request_metadata(self):
        def ambiguous(req_id, request):
            for con_id in (1, 2):
                contract = Contract()
                contract.conId, contract.secType, contract.symbol, contract.currency = con_id, "STK", "AAPL", "USD"
                self.provider.contractDetails(req_id, SimpleNamespace(contract=contract))
            self.provider.contractDetailsEnd(req_id)

        with transport(self.provider), patch.object(self.provider, "reqContractDetails", side_effect=ambiguous):
            with self.assertRaisesRegex(ValueError, "found 2"):
                load_option_chains(self.provider, "AAPL", "USD", self.stop)
            self.provider.reqSecDefOptParams.assert_not_called()


class ChainSessionTests(unittest.TestCase):
    def test_warm_cache_preserves_requests_and_evicts_oldest_not_least_recently_viewed(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget(5)
        provider.subscription_budget, provider.budget_role = budget, "chain"
        stop = threading.Event()
        with transport(provider, maximum=5):
            try:
                provider.start(replace(Settings(), selections=[], batch_size=5, batch_pause_seconds=.1), stop)
                pool = WarmQuotes(provider)

                def watch(strikes):
                    selections = [replace(SELECTION, rights=("C",), strikes=strikes)]
                    pool.browse(selections)
                    pool.schedule(selections[0].contracts())
                    pool.update_selections(selections)
                    wait_until(provider.reconciled)

                watch((100., 110., 120.))
                original = {quote.key.strike: req_id for req_id, quote in provider.quotes.items()}
                pool.update_selections([])
                wait_until(provider.reconciled)
                self.assertEqual(set(original.values()), provider.subscribed)
                watch((100., 130., 140.))
                self.assertTrue(set(original.values()) <= provider.subscribed)
                self.assertEqual(5, provider.reqMktData.call_count)
                watch((150.,))
                self.assertEqual({110., 120., 130., 140., 150.},
                                 {quote.key.strike for quote in provider.snapshot()[0]})
                self.assertNotIn(original[100.], provider.subscribed)
                self.assertIn(original[110.], provider.subscribed)
                watch((110.,))
                self.assertIn(original[110.], provider.subscribed)
                self.assertEqual(6, provider.reqMktData.call_count)
                pinned = replace(SELECTION, rights=("C",), strikes=(150.,)).contracts()
                pool.retain(pinned, 3)
                wait_until(provider.reconciled)
                self.assertEqual({110., 140., 150.}, {quote.key.strike for quote in provider.snapshot()[0]})
                budget.reserve_recorder(3)
                pool.retain(pinned, 2)
                wait_until(provider.reconciled)
                self.assertEqual({110., 150.}, {quote.key.strike for quote in provider.snapshot()[0]})
                pool.browse([])
                pool.schedule(())
                pool.update_selections([])
                pool.retain((), 2)
                wait_until(provider.reconciled)
                self.assertEqual({150.}, {quote.key.strike for quote in provider.snapshot()[0]})
            finally:
                stop.set()
                provider.close()
            self.assertFalse(budget.leases)
            self.assertFalse(budget.option_leases)

    def test_cached_borrowed_alias_reuses_recorder_stream_and_takes_over_after_rotation(self):
        budget = SubscriptionBudget(4)
        recorder, chain = IBProvider(lambda *args: None), IBProvider(lambda *args: None)
        stop = threading.Event()
        original = replace(SELECTION, strikes=(100.,), rights=("C",))
        alias = replace(original, trading_class="AAPL")
        with transport(recorder, maximum=4), transport(chain, maximum=4):
            try:
                for provider, role in ((recorder, "recorder"), (chain, "chain")):
                    provider.subscription_budget, provider.budget_role = budget, role
                    provider.start(replace(Settings(), selections=[], batch_size=2, batch_pause_seconds=.1), stop)
                recorded, cached = SharedQuotes(recorder), WarmQuotes(chain)
                recorded.update_selections([original])
                wait_until(recorder.reconciled)
                cached.browse([alias])
                cached.update_selections([alias])
                wait_until(lambda: alias.contracts()[0] in chain.contract_cache)
                cached.refresh_shared()
                wait_until(chain.reconciled)
                chain.reqMktData.assert_not_called()
                cached.update_selections([])
                self.assertEqual({alias.contracts()[0]}, {quote.key for quote in cached.snapshot()[0]})
                recorded.update_selections([])
                wait_until(recorder.reconciled)
                cached.refresh_shared()
                wait_until(chain.reconciled)
                self.assertEqual(1, chain.reqMktData.call_count)
                cached.update_selections([alias])
                wait_until(chain.reconciled)
                self.assertEqual(1, chain.reqMktData.call_count)
                self.assertEqual(10, cached.snapshot()[0][0].bid)
            finally:
                stop.set()
                recorder.close()
                chain.close()
            self.assertFalse(budget.leases)
            self.assertFalse(budget.option_leases)

    def test_cache_drops_pending_and_failed_contracts_so_switches_cancel_and_retries_work(self):
        provider = IBProvider(lambda *args: None)
        provider.subscription_budget, provider.budget_role = SubscriptionBudget(3), "chain"
        stop = threading.Event()
        with transport(provider, maximum=3):
            try:
                provider.start(replace(Settings(), selections=[], batch_size=3, batch_pause_seconds=.1), stop)
                pool = WarmQuotes(provider)
                selection = replace(SELECTION, rights=("C",), strikes=(100.,))
                pool.browse([replace(selection, strikes=(100., 110., 120.))])
                pool.update_selections([selection])
                wait_until(provider.reconciled)
                original = next(iter(provider.subscribed))
                details = provider.reqContractDetails.side_effect
                provider.reqContractDetails.side_effect = lambda *args: None
                pool.update_selections([replace(selection, strikes=(110.,))])
                wait_until(lambda: bool(provider.inflight))
                pool.update_selections([])
                wait_until(provider.reconciled)
                self.assertEqual({original}, provider.subscribed)
                self.assertEqual(1, provider.reqMktData.call_count)
                provider.reqContractDetails.side_effect = lambda req_id, *args: provider.contractDetailsEnd(req_id)
                pool.update_selections([replace(selection, strikes=(120.,))])
                wait_until(lambda: provider.reconciled()
                           and any(quote.error for quote in provider.snapshot()[0]))
                pool.update_selections([])
                wait_until(provider.reconciled)
                self.assertEqual({original}, provider.subscribed)
                provider.reqContractDetails.side_effect = details
                pool.update_selections([replace(selection, strikes=(120.,))])
                wait_until(provider.reconciled)
                self.assertEqual(2, provider.reqMktData.call_count)
                self.assertTrue(all(not quote.error for quote in provider.snapshot()[0]))
            finally:
                stop.set()
                provider.close()
            self.assertFalse(provider.subscription_budget.leases)

    def test_switch_cache_keeps_live_stocks_and_stays_within_199_total_lines(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget()
        active, events = set(), []
        settings = Settings(batch_pause_seconds=.1, request_spacing_seconds=.025)

        def paced(send, *args, stop):
            if stop.is_set() or provider.shutdown.is_set():
                return False
            send(*args)
            return True

        with transport(provider, active, 199), \
                patch.object(provider, "_paced", side_effect=paced), \
                patch("option_recorder.chain.IBProvider", return_value=provider):
            session = ChainSession(settings, budget, lambda *event: events.append(event))
            try:
                session.start()
                session.load(1, "AAPL", "USD")
                wait_until(lambda: any(kind == "chains" and payload[0] == 1 for kind, payload in list(events)))
                selection = replace(SELECTION, rights=("C",), strikes=tuple(float(value) for value in range(100, 298)))
                session.watch([selection])
                wait_until(lambda: len(provider.subscribed) == 198 and provider.reconciled())
                original = {quote.key.strike: req_id for req_id, quote in provider.quotes.items()}
                stock_request = session.stock_stream.request_id
                self.assertEqual(199, len(active))
                session.load(2, "MSFT", "USD")
                wait_until(lambda: any(kind == "chains" and payload[0] == 2 for kind, payload in list(events)))
                session.watch([replace(SELECTION, symbol="MSFT", rights=("C",), strikes=(100., 110.))])
                wait_until(lambda: len(provider.subscribed) == 197 and provider.reconciled()
                           and sum(quote.key.symbol == "MSFT" for quote in provider.snapshot()[0]) == 2)
                self.assertEqual(199, len(active))
                self.assertEqual(199, len(budget.leases))
                self.assertEqual(2, len(provider.stock_quotes))
                self.assertTrue({original[strike] for strike in range(103, 298)} <= provider.subscribed)
                self.assertTrue({original[strike] for strike in (100., 101., 102.)}.isdisjoint(provider.subscribed))
                self.assertIn(stock_request, provider.stock_quotes)
                provider.tickPrice(stock_request, 4, 321, None)
                stocks = {symbol: (quote, streaming) for symbol, _, quote, streaming, _ in session.stock_snapshots()}
                self.assertEqual((321, "last"), stocks["AAPL"][0].reference)
                self.assertTrue(stocks["AAPL"][1])
                requests = provider.reqMktData.call_count
                session.load(3, "AAPL", "USD")
                wait_until(lambda: any(kind == "chains" and payload[0] == 3 for kind, payload in list(events)))
                session.watch([replace(selection, strikes=(297.,))])
                wait_until(lambda: provider.reconciled() and session.paged_provider.page)
                self.assertEqual(requests, provider.reqMktData.call_count)
                self.assertIn(original[297.], provider.subscribed)
                self.assertEqual(stock_request, session.stock_stream.request_id)
                budget.reserve_recorder(197)
                wait_until(lambda: len(provider.subscribed) == 1 and len(provider.stock_quotes) == 1
                           and provider.reconciled())
                self.assertEqual({original[297.]}, provider.subscribed)
                self.assertEqual({("AAPL", "USD")}, set(session.stock_streams))
                self.assertEqual(2, len(active))
            finally:
                session.stop()
                session.thread.join(4)
            self.assertFalse(session.thread.is_alive())
            self.assertFalse([value for kind, value in events if kind == "fatal"])
            self.assertFalse(active)
            self.assertFalse(budget.leases)
            self.assertFalse(budget.option_leases)

    def test_retained_overflow_is_explicit_and_resumes_when_budget_is_freed(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget()
        budget.reserve_recorder(198)
        events = []
        keys = replace(SELECTION, rights=("C",)).contracts()
        with transport(provider), patch("option_recorder.chain.IBProvider", return_value=provider):
            session = ChainSession(Settings(request_spacing_seconds=.025), budget,
                                   lambda *event: events.append(event))
            try:
                session.start()
                session.track(keys, ())
                wait_until(lambda: ("retention", (3, 1)) in events and len(provider.subscribed) == 1)
                self.assertEqual(1, provider.reqMktData.call_count)
                first = next(iter(provider.subscribed))
                budget.reserve_recorder(196)
                wait_until(lambda: ("retention", (3, 3)) in events and len(provider.subscribed) == 3)
                self.assertIn(first, provider.subscribed)
                self.assertEqual(3, provider.reqMktData.call_count)
            finally:
                session.stop()
                session.thread.join(4)
            self.assertFalse([value for kind, value in events if kind == "fatal"])
            self.assertFalse(budget.leases)

    def test_pinned_legs_keep_request_ids_across_pages_stocks_expirations_and_capacity_changes(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget()
        budget.reserve_recorder(195)
        events = []
        keys = SELECTION.contracts()
        retained = (keys[0], replace(keys[2], expiration="2027-02-19"))
        settings = Settings(batch_collect_seconds=1, interval_seconds=1,
                            batch_pause_seconds=.1, request_spacing_seconds=.025)
        with transport(provider, maximum=4), patch("option_recorder.chain.IBProvider", return_value=provider):
            session = ChainSession(settings, budget, lambda *event: events.append(event))
            provider.emit = session._provider_event
            try:
                session.start()
                session.track(retained, ())
                session.load(1, "AAPL", "USD")
                wait_until(lambda: any(kind == "chains" for kind, _ in list(events)))
                session.watch([SELECTION])
                wait_until(lambda: all(any(quote.key == key and req_id in provider.subscribed
                                          for req_id, quote in list(provider.quotes.items())) for key in retained))
                pinned = {req_id for req_id, quote in list(provider.quotes.items()) if quote.key in retained}
                wait_until(lambda: any(kind == "batch" and payload["page"] >= 2
                                       for kind, payload in list(events)))
                self.assertTrue(pinned <= provider.subscribed)
                for generation, expiry in ((2, SELECTION.expiration), (3, "2027-02-19")):
                    session.load(generation, "MSFT", "USD")
                    wait_until(lambda: any(kind == "chains" and payload[0] == generation
                                           for kind, payload in list(events)))
                    session.watch([replace(SELECTION, symbol="MSFT", expiration=expiry)])
                    wait_until(lambda: any(quote.key.symbol == "MSFT" and quote.key.expiration == expiry
                                           and req_id in provider.subscribed
                                           for req_id, quote in list(provider.quotes.items())))
                    self.assertTrue(pinned <= provider.subscribed)
                    self.assertTrue(pinned.isdisjoint(call.args[0]
                                                     for call in provider.cancelMktData.call_args_list))
                budget.reserve_recorder(196)
                wait_until(lambda: set(provider.subscribed) == pinned and provider.reconciled())
                self.assertTrue(session.stock_snapshot()[3])
                session.track((), ())
                wait_until(lambda: pinned.isdisjoint(provider.subscribed))
            finally:
                session.stop()
                session.thread.join(4)
            self.assertFalse(session.thread.is_alive())
            self.assertFalse([value for kind, value in events if kind == "fatal"])
            self.assertFalse(budget.leases)
            self.assertFalse(budget.option_leases)

    def test_existing_recorder_stream_is_reused_and_handed_off_without_duplicate_requests(self):
        recorder = IBProvider(lambda *args: None)
        chain = IBProvider(lambda *args: None)
        budget = SubscriptionBudget(4)
        budget.reserve_recorder(2)
        for provider, role in ((recorder, "recorder"), (chain, "chain")):
            provider.subscription_budget, provider.budget_role = budget, role
        stop = threading.Event()
        active = set()
        selection = replace(SELECTION, strikes=(100.,), rights=("C",))
        with transport(recorder, active, 4), transport(chain, active, 4):
            try:
                recorder.start(replace(Settings(), selections=[], batch_size=2,
                                       batch_pause_seconds=.1), stop)
                chain.start(replace(Settings(), selections=[], batch_size=2,
                                    batch_pause_seconds=.1), stop)
                recorded, trading = SharedQuotes(recorder), SharedQuotes(chain)
                recorded.update_selections([selection])
                wait_until(recorder.reconciled)
                trading.retain(selection.contracts(), 2)
                wait_until(chain.reconciled)
                chain.reqMktData.assert_not_called()
                self.assertEqual(selection.contracts()[0], trading.snapshot()[0][0].key)
                self.assertEqual(1, len(active))
                req_id = next(iter(recorder.subscribed))
                recorder.tickPrice(req_id, 1, 21, None)
                recorder.tickPrice(req_id, 2, 23, None)
                trading.refresh_shared()
                self.assertEqual(21, trading.snapshot()[0][0].bid)
                recorded.update_selections([])
                wait_until(recorder.reconciled)
                trading.refresh_shared()
                wait_until(chain.reconciled)
                self.assertEqual(1, chain.reqMktData.call_count)
                self.assertEqual(1, len(active))
                recorded.update_selections([selection])
                wait_until(recorder.reconciled)
                self.assertEqual(1, recorder.reqMktData.call_count)
                self.assertEqual(selection.contracts()[0], recorded.snapshot()[0][0].key)
                for _ in range(3):
                    trading.retain(selection.contracts(), 2)
                    trading.update_selections([selection, selection])
                    trading.refresh_shared()
                self.assertEqual(1, chain.reqMktData.call_count)
                self.assertEqual(1, len(active))
            finally:
                stop.set()
                recorder.close()
                chain.close()
            self.assertFalse(budget.leases)
            self.assertFalse(budget.option_leases)

    def test_atomic_allocation_prevents_simultaneous_duplicate_option_streams(self):
        budget = SubscriptionBudget(4)
        budget.reserve_recorder(2)
        providers = [IBProvider(lambda *args: None) for _ in range(2)]
        stop = threading.Event()
        active = set()
        selection = replace(SELECTION, strikes=(100.,), rights=("C",))
        with ExitStack() as stack:
            for provider, role in zip(providers, ("recorder", "chain")):
                provider.subscription_budget, provider.budget_role = budget, role
                stack.enter_context(transport(provider, active, 4))
                provider.start(replace(Settings(), selections=[], batch_size=2), stop)
            pools = [SharedQuotes(provider) for provider in providers]
            try:
                for pool in pools:
                    pool.update_selections([selection])
                wait_until(lambda: len(active) == 1)
                for pool in pools:
                    pool.refresh_shared()
                wait_until(lambda: all(provider.reconciled() for provider in providers))
                self.assertEqual(1, sum(provider.reqMktData.call_count for provider in providers))
                self.assertTrue(all(pool.snapshot()[0][0].key == selection.contracts()[0] for pool in pools))
            finally:
                stop.set()
                for provider in providers:
                    provider.close()

    def test_qualified_class_aliases_share_one_local_stream_and_keep_it_retained(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget(2)
        provider.subscription_budget, provider.budget_role = budget, "chain"
        stop = threading.Event()
        original = replace(SELECTION, strikes=(100.,), rights=("C",))
        alias = replace(original.contracts()[0], trading_class="AAPL")
        with transport(provider, maximum=2):
            try:
                provider.start(replace(Settings(), selections=[], batch_size=2), stop)
                pool = SharedQuotes(provider)
                pool.retain(original.contracts(), 2)
                wait_until(provider.reconciled)
                request = next(iter(provider.subscribed))
                pool.retain((*original.contracts(), alias), 2)
                wait_until(lambda: alias in provider.contract_cache)
                pool.refresh_shared()
                wait_until(provider.reconciled)
                self.assertEqual(1, provider.reqMktData.call_count)
                self.assertEqual({request}, provider.subscribed)
                self.assertEqual(1, pool.required)
                pool.retain((alias,), 2)
                wait_until(provider.reconciled)
                self.assertEqual({request}, provider.subscribed)
                self.assertEqual({*original.contracts(), alias}, {quote.key for quote in pool.snapshot()[0]})
                pool.retain((), 2)
                wait_until(lambda: not provider.subscribed)
            finally:
                stop.set()
                provider.close()

    def test_quote_reuse_does_not_mix_different_tws_endpoints(self):
        budget = SubscriptionBudget(4)
        budget.reserve_recorder(2)
        providers = [IBProvider(lambda *args: None) for _ in range(2)]
        stop = threading.Event()
        selection = replace(SELECTION, strikes=(100.,), rights=("C",))
        with ExitStack() as stack:
            for index, (provider, role) in enumerate(zip(providers, ("recorder", "chain"))):
                provider.subscription_budget, provider.budget_role = budget, role
                provider.host, provider.port = "127.0.0.1", 7496 + index
                stack.enter_context(transport(provider))
                provider.start(replace(Settings(), selections=[], batch_size=2), stop)
            try:
                for provider in providers:
                    SharedQuotes(provider).update_selections([selection])
                    wait_until(provider.reconciled)
                self.assertEqual([1, 1], [provider.reqMktData.call_count for provider in providers])
            finally:
                stop.set()
                for provider in providers:
                    provider.close()

    def test_lost_subscriptions_stop_streaming_and_preserve_only_labeled_cached_stock(self):
        provider = IBProvider(lambda *args: None)
        events = []
        with transport(provider), patch("option_recorder.chain.IBProvider", return_value=provider):
            session = ChainSession(Settings(request_spacing_seconds=.025), SubscriptionBudget(),
                                   lambda *event: events.append(event))
            provider.emit = session._provider_event
            try:
                session.start()
                session.load(1, "AAPL", "USD")
                wait_until(lambda: any(kind == "chains" for kind, _ in list(events)))
                self.assertTrue(session.stock_snapshot()[3])
                provider.error(-1, 1101, "Connectivity restored, market data lost")
                session.thread.join(4)
                self.assertFalse(session.thread.is_alive())
                self.assertTrue(session.stop_event.is_set())
                self.assertFalse(session.stock_snapshot()[3])
                self.assertEqual((11, "bid/ask mid"), session.stock_snapshot()[2].reference)
                self.assertFalse(provider.stock_quotes)
                self.assertFalse(session.budget.leases)
                self.assertTrue(any(kind == "fatal" for kind, _ in events))
            finally:
                session.stop()
                session.thread.join(4)

    def test_full_budget_switch_evicts_old_options_before_new_subscriptions(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget()
        budget.reserve_recorder(196)
        events, operations, contracts = [], [], {}
        settings = Settings(batch_pause_seconds=.1, request_spacing_seconds=.025)
        with transport(provider, maximum=3), patch("option_recorder.chain.IBProvider", return_value=provider):
            subscribe, cancel = provider.reqMktData, provider.cancelMktData

            def request(req_id, contract, *args):
                contracts[req_id] = copy.copy(contract)
                operations.append(("subscribe", req_id))
                subscribe(req_id, contract, *args)

            def remove(req_id):
                operations.append(("cancel", req_id))
                cancel(req_id)

            with patch.object(provider, "reqMktData", side_effect=request), \
                 patch.object(provider, "cancelMktData", side_effect=remove):
                session = ChainSession(settings, budget, lambda *event: events.append(event))
                try:
                    session.start()
                    session.load(1, "AAPL", "USD")
                    wait_until(lambda: any(kind == "chains" and payload[0] == 1 for kind, payload in list(events)))
                    session.watch([replace(SELECTION, strikes=(100.,))])
                    wait_until(lambda: len(provider.subscribed) == 2)
                    old_ids = set(provider.subscribed)
                    for generation, selection in (
                        (2, replace(SELECTION, symbol="MSFT", strikes=(100.,))),
                        (3, replace(SELECTION, symbol="MSFT", expiration="2027-02-19", strikes=(100.,))),
                    ):
                        start = len(operations)
                        session.load(generation, selection.symbol, selection.currency)
                        wait_until(lambda: any(kind == "chains" and payload[0] == generation
                                               for kind, payload in list(events)))
                        session.watch([selection])
                        wait_until(lambda: len(provider.subscribed) == 2 and
                                   {quote.key for quote in provider.snapshot()[0]} == set(selection.contracts()))
                        new_operations = operations[start:]
                        first_option = next(index for index, (kind, req_id) in enumerate(new_operations)
                                            if kind == "subscribe" and contracts[req_id].secType == "OPT")
                        canceled_before_new = {req_id for kind, req_id in new_operations[:first_option]
                                               if kind == "cancel"}
                        self.assertTrue(old_ids <= canceled_before_new)
                        for req_id in old_ids:
                            provider.tickPrice(req_id, 1, 999, None)
                        self.assertTrue(all(quote.bid == 10 for quote in provider.snapshot()[0]))
                        old_ids = set(provider.subscribed)
                    stocks = [contract.symbol for contract in contracts.values() if contract.secType == "STK"]
                    self.assertEqual(["AAPL", "MSFT"], stocks)
                    self.assertEqual("MSFT", session.stock_snapshot()[0])
                    self.assertTrue(session.stock_snapshot()[3])
                    request = next(iter(provider.stock_quotes))
                    provider.tickPrice(request, 4, 321, None)
                    quote = session.stock_snapshot()[2]
                    self.assertEqual((321, "last"), quote.reference)
                    quote.last = 999
                    self.assertEqual(321, session.stock_snapshot()[2].last)
                finally:
                    session.stop()
                    session.thread.join(4)
                self.assertFalse(session.thread.is_alive())
                self.assertFalse([value for kind, value in events if kind == "fatal"])
                self.assertFalse(budget.leases)

    def test_switch_during_metadata_lookup_cancels_stale_job_without_closing_session(self):
        provider = IBProvider(lambda *args: None)
        events = []
        started = threading.Event()
        with transport(provider), patch("option_recorder.chain.IBProvider", return_value=provider):
            metadata = provider.reqSecDefOptParams.side_effect
            requests = []

            def definitions(req_id, symbol, *args):
                requests.append(req_id)
                if symbol == "AAPL":
                    started.set()
                else:
                    metadata(req_id, symbol, *args)

            provider.reqSecDefOptParams.side_effect = definitions
            session = ChainSession(Settings(request_spacing_seconds=.025), SubscriptionBudget(),
                                   lambda *event: events.append(event))
            try:
                session.start()
                session.load(1, "AAPL", "USD")
                self.assertTrue(started.wait(3))
                session.load(2, "MSFT", "USD")
                wait_until(lambda: any(kind == "chains" and payload[0] == 2 for kind, payload in list(events)))
                provider.securityDefinitionOptionParameterEnd(requests[0])
                self.assertFalse(any(kind == "chains" and payload[0] == 1 for kind, payload in events))
                self.assertTrue(session.thread.is_alive())
            finally:
                session.stop()
                session.thread.join(4)
            self.assertFalse([value for kind, value in events if kind == "fatal"])

    def test_quotes_page_in_remaining_capacity_pause_and_resume_without_csv(self):
        provider = IBProvider(lambda *args: None)
        budget = SubscriptionBudget()
        budget.reserve_recorder(196)
        events = []
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "must-not-be-created"
            settings = Settings(output_directory=str(output), batch_collect_seconds=1,
                                interval_seconds=1, batch_pause_seconds=.1, request_spacing_seconds=.025)
            with transport(provider, maximum=3), \
                 patch("option_recorder.chain.IBProvider", return_value=provider), \
                 patch("option_recorder.core.CsvRecorder") as csv:
                session = ChainSession(settings, budget, lambda *event: events.append(event))
                provider.emit = session.emit
                provider.placeOrder = Mock()
                try:
                    session.start()
                    session.load(1, "AAPL", "USD")
                    wait_until(lambda: any(kind == "chains" for kind, _ in events))
                    session.watch([SELECTION])
                    deadline = time.monotonic() + 8
                    while time.monotonic() < deadline:
                        seen = {key for kind, rows in list(events) if kind == "sample"
                                for row in rows for key in [(row["strike"], row["right"])]}
                        if len(seen) == 6:
                            break
                        time.sleep(.025)
                    self.assertEqual(6, len(seen))
                    self.assertTrue(session.thread.is_alive(), events)
                    budget.reserve_recorder(199)
                    wait_until(lambda: ("capacity", 0) in events and not provider.quotes and provider.reconciled())
                    self.assertTrue(session.thread.is_alive())
                    self.assertIn(("capacity", 0), events)
                    self.assertFalse(provider.stock_quotes)
                    self.assertFalse(session.stock_snapshot()[3])
                    budget.reserve_recorder(198)
                    wait_until(lambda: bool(provider.stock_quotes))
                    self.assertFalse(provider.quotes)
                    budget.reserve_recorder(197)
                    wait_until(lambda: len(provider.quotes) == 1 and provider.reconciled())
                    self.assertEqual(1, len(provider.subscribed))
                    csv.assert_not_called()
                    provider.placeOrder.assert_not_called()
                    self.assertFalse(output.exists())
                finally:
                    session.stop()
                    session.thread.join(4)
                self.assertFalse(session.thread.is_alive())
                self.assertFalse(budget.leases)
                self.assertFalse([value for kind, value in events if kind == "fatal"])


if __name__ == "__main__":
    unittest.main()

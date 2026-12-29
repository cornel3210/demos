import unittest
from dataclasses import replace
from datetime import timedelta
from decimal import Decimal

from option_recorder.core import Quote, Selection, timestamp, utc_now
from option_recorder.spreads import (
    MonitoredPrice, MonitoredSnapshot, PriceBook, estimate_spread, estimate_text, spread_legs,
)


NEAR = Selection("AAPL", "2027-01-15", (100., 110., 120.))
FAR = replace(NEAR, expiration="2027-02-19")
NOW = utc_now()


def snapshot(selections=(NEAR, FAR)):
    prices = {}
    for selection in selections:
        for key in selection.contracts():
            bid, ask = {100: (10, 12), 110: (5, 7), 120: (2, 4)}[key.strike]
            if key.expiration == FAR.expiration:
                bid, ask = bid + 5, ask + 5
            row = Quote(key, bid=bid, ask=ask, data_type="Frozen",
                        bid_at=timestamp(NOW - timedelta(seconds=20)),
                        ask_at=timestamp(NOW - timedelta(seconds=10))).row(NOW, True)
            prices[key] = MonitoredPrice.from_row(row)
    return MonitoredSnapshot(tuple(selections), prices, True)


class SpreadTests(unittest.TestCase):
    def test_vertical_calendar_and_diagonal_calls_and_puts(self):
        source = snapshot()
        for right in ("C", "P"):
            near = [key for key in NEAR.contracts() if key.right == right]
            far = [key for key in FAR.contracts() if key.right == right]
            for kind, keys, expected in (
                ("Vertical", near[:2], "5"),
                ("Calendar", [far[0], near[0]], "5"),
                ("Diagonal", [far[0], near[1]], "10"),
            ):
                with self.subTest(kind=kind, right=right):
                    legs = spread_legs(kind, keys)
                    self.assertEqual(["BUY", "SELL"], [leg.action for leg in legs])
                    self.assertEqual(Decimal(expected), estimate_spread(legs, source).mid)

    def test_butterfly_ratios_and_reverse_credit_use_signed_bid_ask(self):
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        legs = spread_legs("Butterfly", keys)
        self.assertEqual([("BUY", 1), ("SELL", 2), ("BUY", 1)],
                         [(leg.action, leg.ratio) for leg in legs])
        estimate = estimate_spread(legs, snapshot())
        self.assertEqual((Decimal("-2"), Decimal("6"), Decimal("2"), "DEBIT"),
                         (estimate.bid, estimate.ask, estimate.mid, estimate.net))
        reverse = estimate_spread(spread_legs("Butterfly", keys, True), snapshot())
        self.assertEqual((Decimal("-6"), Decimal("2"), Decimal("-2"), "CREDIT"),
                         (reverse.bid, reverse.ask, reverse.mid, reverse.net))

    def test_invalid_template_shapes_cannot_be_applied(self):
        calls = [key for key in NEAR.contracts() if key.right == "C"]
        cases = [
            ("Vertical", [calls[0], replace(calls[1], expiration=FAR.expiration)]),
            ("Calendar", calls[:2]), ("Calendar", [calls[0], calls[0]]),
            ("Diagonal", [calls[0], replace(calls[0], expiration=FAR.expiration)]),
            ("Butterfly", [calls[0], calls[1], replace(calls[2], strike=125)]),
            ("Butterfly", list(reversed(calls))),
            ("Vertical", [calls[0], replace(calls[1], right="P")]),
            ("Vertical", [calls[0], replace(calls[1], symbol="MSFT")]),
        ]
        for kind, keys in cases:
            with self.subTest(kind=kind, keys=keys), self.assertRaises(ValueError):
                spread_legs(kind, keys)

    def test_partial_greeks_allow_pricing_but_missing_crossed_or_error_quotes_do_not(self):
        source = snapshot()
        keys = [key for key in NEAR.contracts() if key.right == "C"][:2]
        legs = spread_legs("Vertical", keys)
        self.assertEqual("PARTIAL", source.prices[keys[0]].status)
        self.assertIsNotNone(estimate_spread(legs, source))
        for bad in (
            replace(source.prices[keys[0]], bid=None),
            replace(source.prices[keys[0]], ask=None),
            replace(source.prices[keys[0]], bid=15, ask=10),
            replace(source.prices[keys[0]], bid=float("nan")),
            replace(source.prices[keys[0]], status="ERROR"),
            replace(source.prices[keys[0]], status="DISCONNECTED"),
        ):
            changed = dict(source.prices)
            changed[keys[0]] = bad
            self.assertIsNone(estimate_spread(legs, replace(source, prices=changed)))
        self.assertIsNone(estimate_spread(legs, MonitoredSnapshot()))

    def test_quote_receipt_ages_and_stopped_state_are_explicit(self):
        source = snapshot()
        keys = [key for key in NEAR.contracts() if key.right == "C"][:2]
        self.assertEqual("20s", source.prices[keys[0]].age(NOW))
        description = estimate_text(spread_legs("Vertical", keys), replace(source, recording=False))
        self.assertIn("stopped/disconnected", description)
        self.assertIn("Frozen", description)
        self.assertIn("receipt age", description)
        self.assertIn("Not a synchronous combo quote", description)

    def test_recorded_prices_survive_page_switches_but_removed_contracts_are_pruned(self):
        source = snapshot()
        book = PriceBook()
        near_key, far_key = NEAR.contracts()[0], FAR.contracts()[0]

        def row(key):
            return Quote(key, bid=1, ask=2).row(NOW, True)

        book.update([row(near_key)], source.selections)
        book.update([row(far_key)], source.selections)
        self.assertEqual({near_key, far_key}, set(book.prices))
        captured = book.snapshot(source.selections, True)
        book.update([row(near_key)], [FAR])
        self.assertEqual({far_key}, set(book.prices))
        self.assertEqual({near_key, far_key}, set(captured.prices))

    def test_pricing_can_use_a_unique_market_data_source_without_changing_trading_route(self):
        source = snapshot()
        keys = [replace(key, exchange="CBOE") for key in NEAR.contracts() if key.right == "C"][:2]
        self.assertEqual(Decimal("5"), estimate_spread(spread_legs("Vertical", keys), source).mid)
        extra = dict(source.prices)
        original = source.prices[replace(keys[0], exchange="SMART")]
        extra[keys[0]] = replace(original, key=keys[0])
        self.assertIsNone(replace(source, prices=extra).price_for(replace(keys[0], exchange="BOX")))

    def test_last_valid_pair_is_retained_and_labeled_when_a_later_response_is_empty_or_disconnected(self):
        book = PriceBook()
        key = NEAR.contracts()[0]
        original = Quote(key, bid=10, ask=12, bid_at=timestamp(NOW), ask_at=timestamp(NOW))
        book.update([original.row(NOW, True)], [NEAR])
        for connected in (True, False):
            book.update([Quote(key, last=999).row(NOW, connected)], [NEAR])
            cached = book.snapshot([NEAR], False).price_for(key)
            self.assertEqual((Decimal(10), Decimal(12)), cached.bid_ask)
            self.assertTrue(cached.cached)
            self.assertIn("Cached; latest:", cached.state)
            self.assertEqual(timestamp(NOW), cached.bid_at)
        newer = replace(original, bid=20, ask=22)
        book.update([newer.row(NOW, True)], [NEAR])
        self.assertFalse(book.prices[key].cached)
        self.assertEqual((Decimal(20), Decimal(22)), book.prices[key].bid_ask)

    def test_late_queued_sample_does_not_replace_a_more_recent_quote_in_memory(self):
        book = PriceBook()
        key = NEAR.contracts()[0]
        current = Quote(key, bid=10, ask=12, bid_at=timestamp(NOW), ask_at=timestamp(NOW))
        old = replace(current, bid=1, ask=2,
                      bid_at=timestamp(NOW - timedelta(seconds=10)),
                      ask_at=timestamp(NOW - timedelta(seconds=10)))
        book.update([current.row(NOW, True)], [NEAR])
        book.update([old.row(NOW, True)], [NEAR])
        self.assertEqual((Decimal(10), Decimal(12)), book.prices[key].bid_ask)


if __name__ == "__main__":
    unittest.main()

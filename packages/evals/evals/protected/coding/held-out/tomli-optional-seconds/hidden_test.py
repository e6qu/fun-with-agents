# The tests of upstream commit 9eb2125 ("TOML 1.1: Make seconds optional in
# Date-Time and Time"): the test data it added or changed (toml-test's
# datetime/no-seconds and spec-1.1.0/common-29, -31 and -34, and tomli's own
# dates-and-times files), as a module of its own, with the forms that must
# still be refused.
import unittest
from datetime import date, datetime, time, timedelta, timezone

import tomli

UTC = timezone.utc
MINUS_7 = timezone(timedelta(hours=-7))


class OptionalSecondsTests(unittest.TestCase):
    def test_toml_test_no_seconds(self):
        doc = (
            "# Seconds are optional in date-time and time.\n"
            "without-seconds-1 = 13:37\n"
            "without-seconds-2 = 1979-05-27 07:32Z\n"
            "without-seconds-3 = 1979-05-27 07:32-07:00\n"
            "without-seconds-4 = 1979-05-27T07:32\n"
        )
        self.assertEqual(
            tomli.loads(doc),
            {
                "without-seconds-1": time(13, 37),
                "without-seconds-2": datetime(1979, 5, 27, 7, 32, tzinfo=UTC),
                "without-seconds-3": datetime(1979, 5, 27, 7, 32, tzinfo=MINUS_7),
                "without-seconds-4": datetime(1979, 5, 27, 7, 32),
            },
        )

    def test_spec_common_29_31_34(self):
        self.assertEqual(
            tomli.loads("odt5 = 1979-05-27 07:32Z\nodt6 = 1979-05-27 07:32-07:00\n"),
            {
                "odt5": datetime(1979, 5, 27, 7, 32, tzinfo=UTC),
                "odt6": datetime(1979, 5, 27, 7, 32, tzinfo=MINUS_7),
            },
        )
        self.assertEqual(tomli.loads("ldt3 = 1979-05-27T07:32\n"), {"ldt3": datetime(1979, 5, 27, 7, 32)})
        self.assertEqual(tomli.loads("lt3 = 07:32\n"), {"lt3": time(7, 32)})

    def test_dates_and_times(self):
        self.assertEqual(
            tomli.loads("local-dt=1988-10-27t01:01:01\nlocal-dt-no-seconds=2025-04-18T20:05\nzulu-dt=1988-10-27t01:01:01z\n"),
            {
                "local-dt": datetime(1988, 10, 27, 1, 1, 1),
                "local-dt-no-seconds": datetime(2025, 4, 18, 20, 5),
                "zulu-dt": datetime(1988, 10, 27, 1, 1, 1, tzinfo=UTC),
            },
        )
        self.assertEqual(
            tomli.loads("t=00:00:00.99999999999999\nt2=00:00"),
            {"t": time(0, 0, 0, 999999), "t2": time(0, 0)},
        )

    def test_with_seconds_unchanged(self):
        self.assertEqual(
            tomli.loads("a = 07:32:05.25\nb = 1979-05-27T07:32:05+01:30\nc = 1979-05-27\n"),
            {
                "a": time(7, 32, 5, 250000),
                "b": datetime(1979, 5, 27, 7, 32, 5, tzinfo=timezone(timedelta(hours=1, minutes=30))),
                "c": date(1979, 5, 27),
            },
        )

    def test_still_invalid(self):
        for doc in ["a = 07", "a = 07:3", "a = 7:32", "a = 07:32.5", "a = 07:32:", "a = 1979-05-27T07", "a = 24:00", "a = 07:60"]:
            with self.subTest(doc=doc):
                with self.assertRaises(tomli.TOMLDecodeError):
                    tomli.loads(doc)

# The regression tests of upstream commit c629214 ("Fix numeric_range
# equality and hashing above sys.maxsize"), from tests/test_more.py, as a
# module of their own.
from unittest import TestCase

import more_itertools as mi


class NumericRangeMaxsizeTests(TestCase):
    def test_eq_above_maxsize(self):
        stop = 10**30
        cases = [
            ((0, stop, 1), (0, stop, 1), True),
            ((0, stop, 2), (0, stop - 1, 2), True),
            ((stop, 0, -2), (stop, 1, -2), True),
            ((0, stop, 1), (0, stop + 1, 1), False),
            ((0, stop, 1), (1, stop + 1, 1), False),
            ((0, stop, 1), (0, stop * 2, 2), False),
        ]
        for args1, args2, expected in cases:
            with self.subTest(args1=args1, args2=args2):
                range1 = mi.numeric_range(*args1)
                range2 = mi.numeric_range(*args2)
                self.assertEqual(range(*args1) == range(*args2), expected)
                self.assertEqual(range1 == range2, expected)

    def test_hash_above_maxsize(self):
        stop = 10**30
        for args in [(0, stop, 1), (0, stop, 2), (stop, 0, -2)]:
            with self.subTest(args=args):
                r = mi.numeric_range(*args)
                self.assertEqual(hash(r), hash(range(*args)))
                self.assertEqual(
                    {r: 'value'}[mi.numeric_range(*args)], 'value'
                )
                self.assertRaises(OverflowError, len, r)

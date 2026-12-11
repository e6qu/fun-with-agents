# The regression tests of upstream commit ce676d2 ("Do not yield an empty list
# for an empty iterable when maxsplit is 0"), from tests/test_more.py, as a
# module of their own.
from unittest import TestCase

import more_itertools as mi


class SplitAtEmptyTests(TestCase):
    def test_maxsplit(self):
        separator = ','
        pred = lambda x: x == separator

        for iterable in ['a,bb,ccc,dddd', '']:
            for maxsplit in range(-1, 4):
                with self.subTest(iterable=iterable, maxsplit=maxsplit):
                    it = iter(iterable)
                    result = mi.split_at(it, pred, maxsplit=maxsplit)
                    actual = [''.join(x) for x in result]
                    expected = iterable.split(separator, maxsplit)
                    self.assertEqual(actual, expected)


class SplitBeforeEmptyTests(TestCase):
    def test_empty_collection(self):
        for maxsplit in range(-1, 4):
            with self.subTest(maxsplit=maxsplit):
                actual = list(
                    mi.split_before([], lambda c: bool(c), maxsplit=maxsplit)
                )
                expected = []
                self.assertEqual(actual, expected)


class SplitAfterEmptyTests(TestCase):
    def test_empty_collection(self):
        for maxsplit in range(-1, 4):
            with self.subTest(maxsplit=maxsplit):
                actual = list(
                    mi.split_after([], lambda c: bool(c), maxsplit=maxsplit)
                )
                expected = []
                self.assertEqual(actual, expected)


class SplitWhenEmptyTests(TestCase):
    def test_empty_iterable(self):
        for maxsplit in range(-1, 4):
            with self.subTest(maxsplit=maxsplit):
                actual = list(
                    mi.split_when('', lambda a, b: a != b, maxsplit=maxsplit)
                )
                expected = []
                self.assertEqual(actual, expected)

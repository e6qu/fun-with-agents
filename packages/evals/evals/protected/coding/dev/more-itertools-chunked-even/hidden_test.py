# The regression tests of upstream commit fbd5513 ("fix: validate the chunk
# size in chunked_even"), from tests/test_more.py, as a module of their own.
from unittest import TestCase

import more_itertools as mi


class ChunkedEvenSizeTests(TestCase):
    def _test_finite(self, seq, n, expected):
        # Check with and without `len()`
        self.assertEqual(list(mi.chunked_even(seq, n)), expected)
        self.assertEqual(list(mi.chunked_even(iter(seq), n)), expected)

    def test_zero_chunk_size(self):
        self._test_finite('ABC', 0, [])

        source = iter('ABC')
        self.assertEqual(list(mi.chunked_even(source, 0)), [])
        self.assertEqual(list(source), list('ABC'))

    def test_negative_chunk_size(self):
        source = iter('ABC')
        with self.assertRaisesRegex(ValueError, 'n must be at least 0'):
            list(mi.chunked_even(source, -1))
        self.assertEqual(list(source), list('ABC'))

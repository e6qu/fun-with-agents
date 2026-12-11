# The regression test of upstream commit bded822 ("Fix control character error
# position when content precedes the control char"), from
# simplejson/tests/test_fail.py, as a module of its own, with two more cases
# of the same kind and a comparison with the standard library's json module.
import json as stdlib_json
from unittest import TestCase

import simplejson as json


class ControlCharacterPositionTests(TestCase):
    cases = [
        # From upstream: control char after content: pos must point to the
        # control char, not start of content.
        ('"d\x18"', 2),
        # Of the same kind.
        ('"abc\x01"', 4),
        ('["x", "ab\x1f"]', 9),
    ]

    def test_position_of_control_character(self):
        for data, idx in self.cases:
            with self.subTest(data=data):
                with self.assertRaises(json.JSONDecodeError) as caught:
                    json.loads(data)
                e = caught.exception
                self.assertEqual(e.pos, idx)
                # The message names the character at that position.
                self.assertTrue(
                    str(e).startswith('Invalid control character %r at' % (data[idx],)),
                    str(e))

    def test_same_position_as_the_standard_library(self):
        for data, idx in self.cases:
            with self.subTest(data=data):
                with self.assertRaises(stdlib_json.JSONDecodeError) as caught:
                    stdlib_json.loads(data)
                self.assertEqual(caught.exception.pos, idx)

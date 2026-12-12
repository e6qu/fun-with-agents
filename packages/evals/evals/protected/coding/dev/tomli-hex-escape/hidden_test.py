# The tests of upstream commit 12314bd ("TOML 1.1: Add \xHH Unicode escape code
# to basic strings"): the test data it added or changed (toml-test's
# string/hex-escape and spec-1.1.0/common-12, and tomli's own
# multiline-basic-str/replacements), as a module of its own, with the
# invalid escapes the feature must still refuse.
import unittest

import tomli

HEX_ESCAPE = "\n".join([
    r'# \x for the first 255 codepoints',
    r'',
    r'whitespace      = "\x20 \x09 \x1b \x0d\x0a"',
    r'bs              = "\x7f"',
    r'nul             = "\x00"',
    r'hello           = "\x68\x65\x6c\x6c\x6f\x0a"',
    r'higher-than-127 = "S\xf8rmirb\xe6ren"',
    r'',
    r'multiline = """',
    r'\x20 \x09 \x1b \x0d\x0a',
    r'\x7f',
    r'\x00',
    r'\x68\x65\x6c\x6c\x6f\x0a',
    r'\x53\xF8\x72\x6D\x69\x72\x62\xE6\x72\x65\x6E',
    r'"""',
    r'',
    r'# Not inside literals.',
    r"literal = '\x20 \x09 \x0d\x0a'",
    r"multiline-literal = '''",
    r'\x20 \x09 \x0d\x0a',
    r"'''",
    r'',
])

HEX_ESCAPE_EXPECTED = {
    "bs": "\x7f",
    "hello": "hello\n",
    "higher-than-127": "S\xf8rmirb\xe6ren",
    "literal": "\\x20 \\x09 \\x0d\\x0a",
    "multiline": "  \t \u001b \r\n\n\x7f\n\u0000\nhello\n\nS\xf8rmirb\xe6ren\n",
    "multiline-literal": "\\x20 \\x09 \\x0d\\x0a\n",
    "nul": "\u0000",
    "whitespace": "  \t \u001b \r\n",
}

COMMON_12 = r'''str = "I'm a string. \"You can quote me\". Name\tJos\xE9\nLocation\tSF."
'''

REPLACEMENTS = r'''escape = "\e"
tab = "\x09"
upper-j = "\x4a"
upper-j-2 = "\x4A"
'''


class HexEscapeTests(unittest.TestCase):
    def test_toml_test_hex_escape(self):
        self.assertEqual(tomli.loads(HEX_ESCAPE), HEX_ESCAPE_EXPECTED)

    def test_spec_common_12(self):
        self.assertEqual(
            tomli.loads(COMMON_12),
            {"str": "I'm a string. \"You can quote me\". Name\tJos\xe9\nLocation\tSF."},
        )

    def test_replacements(self):
        self.assertEqual(
            tomli.loads(REPLACEMENTS),
            {"escape": "\u001b", "tab": "\t", "upper-j": "J", "upper-j-2": "J"},
        )

    def test_invalid_hex_escapes(self):
        for doc in ['a = "\\x"', 'a = "\\x4"', 'a = "\\xg0"', 'a = "\\x4"x', 'a = """\\xZZ"""']:
            with self.subTest(doc=doc):
                with self.assertRaises(tomli.TOMLDecodeError):
                    tomli.loads(doc)

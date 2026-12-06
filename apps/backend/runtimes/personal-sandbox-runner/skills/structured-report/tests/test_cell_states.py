"""Unit tests for four-state cell parsing (numeric, blank, formula_na, illegible)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.extract import parse_cell_value  # noqa: E402


class CellStateTests(unittest.TestCase):
    def test_four_cell_states(self):
        c_neg = parse_cell_value("▲208", sign_rule="triangle_negative")
        self.assertEqual(c_neg.state, "numeric")
        self.assertEqual(c_neg.value, -208.0)

        c_zero = parse_cell_value("±0")
        self.assertEqual(c_zero.state, "numeric")
        self.assertEqual(c_zero.value, 0.0)

        c_na = parse_cell_value("#DIV/0!")
        self.assertEqual(c_na.state, "formula_na")
        self.assertIsNone(c_na.value)

        c_blank = parse_cell_value("")
        self.assertEqual(c_blank.state, "blank")
        self.assertIsNone(c_blank.value)

        c_ill = parse_cell_value("[模糊不可辨认]")
        self.assertEqual(c_ill.state, "illegible")
        self.assertIsNone(c_ill.value)


if __name__ == "__main__":
    unittest.main()

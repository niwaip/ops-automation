"""Unit tests for canonical period key normalization and merged-header year inheritance."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.models import GridCell  # noqa: E402
from report_analyst.periods import normalize_period_key, resolve_column_period_keys  # noqa: E402


def _cell(r0: int, r1: int, c0: int, c1: int) -> GridCell:
    return GridCell(r0=r0, r1=r1, c0=c0, c1=c1, bbox=(0, 0, 10, 10), norm_bbox=(0.0, 0.0, 0.1, 0.1))


class PeriodKeyTests(unittest.TestCase):
    def test_cross_year_month_disambiguation(self):
        # Row 0: 2024年 spans cols 1..4, 2025年 spans cols 4..7
        cells = [
            _cell(0, 1, 1, 4),
            _cell(0, 1, 4, 7),
            _cell(1, 2, 1, 2),
            _cell(1, 2, 2, 3),
            _cell(1, 2, 3, 4),
            _cell(1, 2, 4, 5),
            _cell(1, 2, 5, 6),
            _cell(1, 2, 6, 7),
        ]
        texts = {
            (0, 1): "2024年",
            (0, 4): "2025年",
            (1, 1): "3月",
            (1, 2): "24年1月-24年6月",
            (1, 3): "24年1月-12月(自然年)",
            (1, 4): "2025年1月",
            (1, 5): "3月",
            (1, 6): "24年4月-25年3月(财年)",
        }
        resolved = resolve_column_period_keys(cells, texts)
        self.assertEqual(resolved[1], "2024-03")
        self.assertEqual(resolved[2], "2024-H1")
        self.assertEqual(resolved[3], "2024-CY")
        self.assertEqual(resolved[4], "2025-01")
        self.assertEqual(resolved[5], "2025-03")
        self.assertEqual(resolved[6], "FY2024")
        self.assertEqual(len(set(resolved.values())), 6)

    def test_quarter_and_bare_month(self):
        self.assertEqual(normalize_period_key("24年Q1"), "2024-Q1")
        self.assertEqual(normalize_period_key("2月", inherited_year=2025), "2025-02")


if __name__ == "__main__":
    unittest.main()

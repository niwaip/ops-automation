"""Tests for tolerant numeric grounding audit against structured report receipts."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from dsh_modules.numeric_grounding import NOTICE_HEADER, audit_numeric_grounding  # noqa: E402


def _make_report_receipt(facts):
    return {
        "status": "success",
        "data": json.dumps(
            {"status": "ok", "mode": "targeted", "matched_count": len(facts), "facts": facts},
            ensure_ascii=False,
        ),
        "provenance": {"tool": "bash"},
    }


class NumericGroundingTests(unittest.TestCase):
    def setUp(self):
        self.facts = [
            {"row_path": "2.5L 24/6/3 L/O", "period_key": "2024-06", "slot_id": "production", "value": 3992.0, "raw_text": "3,992"},
            {"row_path": "2.5L 24/6/3 L/O", "period_key": "2024-06", "slot_id": "order", "value": 5045.0, "raw_text": "5,045"},
            {"row_path": "2.5L 24/6/3 L/O", "period_key": "2024-06", "slot_id": "sales", "value": 848.0, "raw_text": "848"},
            {"row_path": "2.5L 24/6/3 L/O", "period_key": "2024-06", "slot_id": "inventory", "value": 1400.0, "raw_text": "1,400"},
            {"row_path": "2.5L 24/6/3 L/O", "period_key": "2024-06", "slot_id": "rem_order", "value": 732.0, "raw_text": "732"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "production", "value": 56135.0, "raw_text": "56,135"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "prod_ap_diff", "value": 8394.0, "raw_text": "+8,394"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "order", "value": 5777.0, "raw_text": "5,777"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "sales", "value": 75457.0, "raw_text": "75,457"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "inventory", "value": 53084.0, "raw_text": "53,084"},
            {"row_path": "2.0L 24/3/8 L/O", "period_key": "2024-06", "slot_id": "rem_order", "value": 9395.0, "raw_text": "9,395"},
        ]
        self.evidence = [_make_report_receipt(self.facts)]

    def test_flags_wholesale_fabricated_values(self):
        fabricated_answer = (
            "## 2024年6月新款 ORVEX HV 数据\n"
            "- 2.5L（2024年6月3日 L/O）：生产 **11,154**，订单 **4,330**，销售 **10,544**，在库 **3,374**，剩余订单 2,371。\n"
            "- 2.0L（2024年3月8日 L/O）：生产 **56,135**（年计差 +8,394），订单 **4,548**，销售 **55,912**，在库 **599**，剩余订单 334。\n"
        )
        out, meta = audit_numeric_grounding(fabricated_answer, self.evidence)
        self.assertTrue(meta["checked"])
        self.assertTrue(meta["flagged"])
        self.assertGreaterEqual(meta["ungrounded_count"], 8)
        self.assertIn(NOTICE_HEADER, out)
        # Non-destructive: original content stays intact
        self.assertIn("11,154", out)

    def test_allows_grounded_values_plus_derived_calculations(self):
        accurate_with_derived = (
            "## 2024年6月新款 ORVEX HV 数据\n"
            "- 2.5L（2024年6月3日 L/O）：生产 3,992 台，订单 5,045 台，销售 848 台，在库 1,400 台，剩余订单 732 台。\n"
            "- 2.0L（2024年3月8日 L/O）：生产 56,135 台，订单 5,777 台，销售 75,457 台，在库 53,084 台，剩余订单 9,395 台。\n"
            "- 两款合计生产 60,127 台（2.5L 占比 6.64%），合计订单 10,822 台，2.0L 产销差 -19,322 台，自定义加权指标 12,345。\n"
        )
        out, meta = audit_numeric_grounding(accurate_with_derived, self.evidence)
        self.assertTrue(meta["checked"])
        self.assertFalse(meta["flagged"])
        self.assertNotIn(NOTICE_HEADER, out)
        self.assertEqual(out, accurate_with_derived)

    def test_skips_when_no_structured_report_facts(self):
        non_report_evidence = [{"status": "success", "data": "hello world 123", "provenance": {"tool": "bash"}}]
        answer = "总计 11,154 台，订单 4,330 台，销售 10,544 台。"
        out, meta = audit_numeric_grounding(answer, non_report_evidence)
        self.assertFalse(meta["checked"])
        self.assertFalse(meta["flagged"])
        self.assertEqual(out, answer)


if __name__ == "__main__":
    unittest.main()

"""Unit tests for mathematical reconciliation, VLM auto-heal, diff engine, and xlsx export."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import openpyxl
from PIL import Image

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.diff import compare_snapshots, export_diff_xlsx, export_snapshot_xlsx  # noqa: E402
from report_analyst.extract import _CellSlotsOut, _ChunkExtractOut  # noqa: E402
from report_analyst.models import (  # noqa: E402
    CellSlot,
    CellValue,
    PeriodSnapshot,
    ReconciliationAssertion,
    ReportProfile,
    SnapshotFact,
)
from report_analyst.reconcile import reconcile_snapshot  # noqa: E402


def _make_profile() -> ReportProfile:
    return ReportProfile(
        profile_id="test_prof",
        domain_name="测试供需表",
        status="active",
        dry_run_verified=True,
        cell_slots=[
            CellSlot(slot_id="production", label="生产", position_hint="左上第3行", unit="台"),
            CellSlot(slot_id="sales", label="销售", position_hint="中列第4行", unit="台"),
        ],
        assertions=[
            ReconciliationAssertion(
                id="h1_sum",
                kind="horizontal_sum",
                target_period="2024-H1",
                parts=["2024-01", "2024-02"],
                slots=["production"],
                tolerance=1.0,
            ),
            ReconciliationAssertion(
                id="v_sum",
                kind="vertical_sum",
                parent_row_role="total",
                slots=["production"],
                tolerance=1.0,
            ),
        ],
    )


def _fact(row: str, role: str, pk: str, slot: str, val: float, *, grid_ref: str = "R1:C1") -> SnapshotFact:
    return SnapshotFact(
        row_path=row,
        row_role=role,
        period_key=pk,
        slot_id=slot,
        cell=CellValue(state="numeric", value=val, raw_text=str(int(val))),
        page=1,
        grid_ref=grid_ref,
        norm_bbox=(0.1, 0.1, 0.2, 0.2),
    )


class ReconcileAndDiffTests(unittest.TestCase):
    def test_reconcile_passes_when_sums_match(self):
        prof = _make_profile()
        snap = PeriodSnapshot(
            snapshot_id="test_prof__2024-06__0604",
            profile_id="test_prof",
            period="2024-06",
            revision="0604",
            role="rolling_period",
            source_file="dummy.pdf",
            sha256="abc",
            facts=[
                _fact("总计", "total", "2024-01", "production", 100),
                _fact("总计", "total", "2024-02", "production", 200),
                _fact("总计", "total", "2024-H1", "production", 300),
                _fact("系列A", "subtotal", "2024-01", "production", 40),
                _fact("系列B", "subtotal", "2024-01", "production", 60),
                _fact("系列A", "subtotal", "2024-02", "production", 80),
                _fact("系列B", "subtotal", "2024-02", "production", 120),
                _fact("系列A", "subtotal", "2024-H1", "production", 120),
                _fact("系列B", "subtotal", "2024-H1", "production", 180),
            ],
        )
        out = reconcile_snapshot(snap, prof, auto_heal=False)
        self.assertEqual(out.status, "verified")
        self.assertTrue(all(r["passed"] for r in out.reconciliation_results))
        self.assertTrue(all(not f.unreconciled for f in out.facts))

    def test_reconcile_auto_heals_with_high_zoom_vlm(self):
        prof = _make_profile()
        prof.assertions = [prof.assertions[0]]  # horizontal only
        snap = PeriodSnapshot(
            snapshot_id="test_prof__2024-06__0604",
            profile_id="test_prof",
            period="2024-06",
            revision="0604",
            role="rolling_period",
            source_file="dummy.pdf",
            sha256="abc",
            facts=[
                _fact("总计", "total", "2024-01", "production", 100, grid_ref="R1:C1"),
                _fact("总计", "total", "2024-02", "production", 200, grid_ref="R1:C2"),
                _fact("总计", "total", "2024-H1", "production", 999, grid_ref="R1:C3"),
            ],
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_pdf = Path(tmp) / "dummy.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4")

            def _mock_vlm(img, prompt, schema, **kwargs):
                if "C3" in prompt:
                    return _ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R1", col_tag="C3", slots={"production": "300"})])
                if "C2" in prompt:
                    return _ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R1", col_tag="C2", slots={"production": "200"})])
                return _ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R1", col_tag="C1", slots={"production": "100"})])

            with (
                patch("report_analyst.reconcile.render_pdf_page", return_value=Image.new("RGB", (800, 600), "white")),
                patch("report_analyst.reconcile.call_vlm_json", side_effect=_mock_vlm),
            ):
                out = reconcile_snapshot(snap, prof, pdf_path=fake_pdf, auto_heal=True)

        self.assertEqual(out.status, "verified")
        self.assertEqual(out.facts[2].cell.value, 300.0)
        self.assertFalse(out.facts[2].unreconciled)

    def test_diff_and_xlsx_export(self):
        prof = _make_profile()
        base = PeriodSnapshot(
            snapshot_id="test_prof__2024-05__0504",
            profile_id="test_prof",
            period="2024-05",
            revision="0504",
            role="interim_baseline",
            source_file="may.pdf",
            sha256="111",
            facts=[
                _fact("总计", "total", "2024-01", "production", 100),
                _fact("总计", "total", "2024-01", "sales", 80),
            ],
        )
        target = PeriodSnapshot(
            snapshot_id="test_prof__2024-06__0604",
            profile_id="test_prof",
            period="2024-06",
            revision="0604",
            role="rolling_period",
            source_file="jun.pdf",
            sha256="222",
            facts=[
                _fact("总计", "total", "2024-01", "production", 120),
                SnapshotFact(
                    row_path="总计",
                    row_role="total",
                    period_key="2024-01",
                    slot_id="sales",
                    cell=CellValue(state="formula_na", value=None, raw_text="#DIV/0!"),
                ),
                _fact("总计", "total", "2024-02", "production", 200),
            ],
        )
        diff = compare_snapshots(base, target, profile=prof)
        self.assertEqual(diff["summary"]["changed"], 1)
        self.assertEqual(diff["summary"]["state_changed"], 1)
        self.assertEqual(diff["summary"]["added"], 1)
        self.assertEqual(diff["items"][0]["delta"], 20.0)

        with tempfile.TemporaryDirectory() as tmp:
            xlsx_path = export_diff_xlsx(diff, Path(tmp) / "diff.xlsx", base=base, target=target)
            snap_xlsx = export_snapshot_xlsx(target, Path(tmp) / "snap.xlsx", profile=prof)
            self.assertTrue(xlsx_path.is_file())
            self.assertTrue(snap_xlsx.is_file())

            wb = openpyxl.load_workbook(xlsx_path)
            self.assertEqual(wb.sheetnames, ["对比摘要", "跨期明细对比", "钩稽审计"])
            self.assertEqual(wb["跨期明细对比"].cell(row=2, column=10).value, 20)

    def test_auto_heal_respects_max_cells_and_emits_stderr_progress(self):
        from contextlib import redirect_stderr
        import io
        from report_analyst.reconcile import _auto_heal_discrepancies

        prof = _make_profile()
        facts = [
            _fact("总计", "total", "2024-01", "production", 100, grid_ref="R1:C1"),
            _fact("总计", "total", "2024-02", "production", 200, grid_ref="R1:C2"),
            _fact("总计", "total", "2024-H1", "production", 999, grid_ref="R1:C3"),
        ]
        failures = [{"involved_facts": facts}]
        with tempfile.TemporaryDirectory() as tmp:
            fake_pdf = Path(tmp) / "dummy.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4")
            snap = PeriodSnapshot(
                snapshot_id="test_prof__2024-06__0604",
                profile_id="test_prof",
                period="2024-06",
                revision="0604",
                role="rolling_period",
                source_file="dummy.pdf",
                sha256="abc",
                facts=facts,
            )
            err_buf = io.StringIO()
            with (
                patch("report_analyst.reconcile.render_pdf_page", return_value=Image.new("RGB", (800, 600), "white")),
                patch(
                    "report_analyst.reconcile.call_vlm_json",
                    return_value=_ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R1", col_tag="C1", slots={"production": "100"})]),
                ) as mock_vlm,
                redirect_stderr(err_buf),
            ):
                healed = _auto_heal_discrepancies(snap, prof, failures, fake_pdf, max_heal_cells=2)

        self.assertEqual(healed, 2)
        self.assertEqual(mock_vlm.call_count, 2)
        self.assertIn("⏳ [structured-report] 钩稽自愈进度:", err_buf.getvalue())

    def test_reconcile_flags_blank_target_and_heals_all_slots_in_cell(self):
        prof = _make_profile()
        prof.assertions = [
            ReconciliationAssertion(
                id="h1_sum",
                kind="horizontal_sum",
                target_period="2024-H1",
                parts=["2024-01", "2024-02"],
                slots=["production", "sales"],
                tolerance=1.0,
            )
        ]
        blank_h1_sales = SnapshotFact(
            row_path="系列A",
            row_role="subtotal",
            period_key="2024-H1",
            slot_id="sales",
            cell=CellValue(state="blank", value=None, raw_text=""),
            page=1,
            grid_ref="R4:C7",
            norm_bbox=(0.3, 0.3, 0.4, 0.4),
        )
        snap = PeriodSnapshot(
            snapshot_id="test_prof__2024-06__0604",
            profile_id="test_prof",
            period="2024-06",
            revision="0604",
            role="rolling_period",
            source_file="dummy.pdf",
            sha256="abc",
            facts=[
                _fact("系列A", "subtotal", "2024-01", "production", 100, grid_ref="R4:C1"),
                _fact("系列A", "subtotal", "2024-02", "production", 200, grid_ref="R4:C2"),
                _fact("系列A", "subtotal", "2024-H1", "production", 999, grid_ref="R4:C7"),
                _fact("系列A", "subtotal", "2024-01", "sales", 50, grid_ref="R4:C1"),
                _fact("系列A", "subtotal", "2024-02", "sales", 70, grid_ref="R4:C2"),
                blank_h1_sales,
            ],
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_pdf = Path(tmp) / "dummy.pdf"
            fake_pdf.write_bytes(b"%PDF-1.4")

            def _mock_vlm(img, prompt, schema, **kwargs):
                if "C7" in prompt:
                    return _ChunkExtractOut(
                        cells=[_CellSlotsOut(row_tag="R4", col_tag="C7", slots={"production": "300", "sales": "120"})]
                    )
                if "C2" in prompt:
                    return _ChunkExtractOut(
                        cells=[_CellSlotsOut(row_tag="R4", col_tag="C2", slots={"production": "200", "sales": "70"})]
                    )
                return _ChunkExtractOut(
                    cells=[_CellSlotsOut(row_tag="R4", col_tag="C1", slots={"production": "100", "sales": "50"})]
                )

            with (
                patch("report_analyst.reconcile.render_pdf_page", return_value=Image.new("RGB", (800, 600), "white")),
                patch("report_analyst.reconcile.call_vlm_json", side_effect=_mock_vlm),
            ):
                out = reconcile_snapshot(snap, prof, pdf_path=fake_pdf, auto_heal=True)

        self.assertEqual(out.status, "verified")
        self.assertEqual(blank_h1_sales.cell.state, "numeric")
        self.assertEqual(blank_h1_sales.cell.value, 120.0)


if __name__ == "__main__":
    unittest.main()

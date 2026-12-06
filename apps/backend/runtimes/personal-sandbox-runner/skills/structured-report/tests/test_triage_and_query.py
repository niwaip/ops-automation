"""Unit tests for scanned PDF triage probe matching, workspace arg positioning, and snapshot query."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import report_cli  # noqa: E402
from report_analyst.models import CellValue, PeriodSnapshot, SnapshotFact  # noqa: E402
from report_analyst.store import load_profile, match_profile, save_snapshot  # noqa: E402


class TriageAndQueryTests(unittest.TestCase):
    def test_match_profile_uses_probe_text_for_anonymized_filename(self):
        prof = load_profile("car_supply_demand")
        self.assertIsNotNone(prof)
        # Anonymized filename alone fails to match
        matched0, score0 = match_profile(Path("测试数据 1_脱敏.pdf"), [prof], page_size=(1755, 1241), probe_text="")
        self.assertIsNone(matched0)
        self.assertEqual(score0, 0.0)
        # With probe_text from title/legend band, it matches strongly
        matched1, score1 = match_profile(
            Path("测试数据 1_脱敏.pdf"),
            [prof],
            page_size=(1755, 1241),
            probe_text="【订单会送信】6月月度供需表-0604 NVMC 生产 在库",
        )
        self.assertIsNotNone(matched1)
        self.assertEqual(matched1.profile_id, "car_supply_demand")
        self.assertGreaterEqual(score1, 16.0)

    def test_cli_accepts_workspace_flag_after_subcommand(self):
        parser = report_cli.build_parser()
        args = parser.parse_args(["list", "--workspace", "/tmp"])
        self.assertEqual(args.workspace, "/tmp")
        args_before = parser.parse_args(["--workspace", "/tmp", "list"])
        self.assertEqual(args_before.workspace, "/tmp")

    def test_cmd_query_filters_by_row_and_period(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "sample.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            snap = PeriodSnapshot(
                snapshot_id="car_supply_demand__2024-06__0604",
                profile_id="car_supply_demand",
                period="2024-06",
                revision="0604",
                role="rolling_period",
                source_file="sample.pdf",
                sha256="a" * 64,
                facts=[
                    SnapshotFact(
                        row_path="NVMC 合计",
                        row_role="total",
                        period_key="2024-06",
                        slot_id="production",
                        cell=CellValue(state="numeric", value=44663.0, raw_text="44,663"),
                    ),
                    SnapshotFact(
                        row_path="ORVEX 合计",
                        row_role="subtotal",
                        period_key="2024-05",
                        slot_id="production",
                        cell=CellValue(state="numeric", value=12345.0, raw_text="12,345"),
                    ),
                ],
            )
            save_snapshot(snap, pdf, workspace=tmp)
            parser = report_cli.build_parser()
            args = parser.parse_args(["query", snap.snapshot_id, "--workspace", tmp, "--row", "NVMC", "--period", "2024-06"])
            import io
            from contextlib import redirect_stdout

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = args.func(args)
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["matched_count"], 1)
            self.assertEqual(payload["facts"][0]["value"], 44663.0)

    def test_cmd_query_space_insensitive_multi_period_slots_and_empty_hints(self):
        import io
        from contextlib import redirect_stdout

        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "sample.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            snap = PeriodSnapshot(
                snapshot_id="car_supply_demand__2024-06__0604",
                profile_id="car_supply_demand",
                period="2024-06",
                revision="0604",
                role="rolling_period",
                source_file="sample.pdf",
                sha256="b" * 64,
                facts=[
                    SnapshotFact(
                        row_path="现款ORVEX Gas 24/2打切",
                        row_role="subtotal",
                        period_key="2024-02",
                        slot_id="production",
                        cell=CellValue(state="numeric", value=7849.0, raw_text="7,849"),
                    ),
                    SnapshotFact(
                        row_path="现款ORVEX Gas 24/2打切",
                        row_role="subtotal",
                        period_key="2024-01",
                        slot_id="production",
                        cell=CellValue(state="numeric", value=34165.0, raw_text="34,165"),
                    ),
                    SnapshotFact(
                        row_path="现款ORVEX Gas 24/2打切",
                        row_role="subtotal",
                        period_key="2024-H1",
                        slot_id="sales",
                        cell=CellValue(state="numeric", value=18904.0, raw_text="18,904"),
                    ),
                ],
            )
            save_snapshot(snap, pdf, workspace=tmp)
            parser = report_cli.build_parser()
            # Row with extra space + multi-period + slots filter + sorted order
            args = parser.parse_args([
                "query", snap.snapshot_id, "--workspace", tmp,
                "--row", "现款 ORVEX Gas", "--period", "2024-01,2024-02,2024-H1", "--slots", "production,sales",
            ])
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = args.func(args)
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["matched_count"], 3)
            self.assertEqual([f["period_key"] for f in payload["facts"]], ["2024-01", "2024-02", "2024-H1"])

            # Zero-match query returns available_row_paths and available_period_keys
            args_miss = parser.parse_args(["query", snap.snapshot_id, "--workspace", tmp, "--row", "NOT_EXIST"])
            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                args_miss.func(args_miss)
            miss_payload = json.loads(buf2.getvalue())
            self.assertEqual(miss_payload["matched_count"], 0)
            self.assertIn("现款ORVEX Gas 24/2打切", miss_payload["available_row_paths"])
            self.assertIn("2024-H1", miss_payload["available_period_keys"])

    def test_multi_row_slot_alias_and_compact_emit(self):
        import io
        from contextlib import redirect_stdout
        from report_analyst.extract import resolve_slot_filter

        prof = load_profile("car_supply_demand")
        self.assertIsNotNone(prof)
        matched_ids, unknown = resolve_slot_filter("production,orders,remaining_order,lo_date", prof.cell_slots)
        self.assertEqual(matched_ids, {"production", "order", "rem_order"})
        self.assertEqual(unknown, ["lo_date"])

        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "sample.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            snap = PeriodSnapshot(
                snapshot_id="car_supply_demand__2024-06__0604",
                profile_id="car_supply_demand",
                period="2024-06",
                revision="0604",
                role="rolling_period",
                source_file="sample.pdf",
                sha256="c" * 64,
                facts=[
                    SnapshotFact(
                        row_path="2.5L 24/6/3 L/O",
                        row_role="leaf",
                        period_key="2024-06",
                        slot_id="order",
                        cell=CellValue(state="numeric", value=5045.0, raw_text="5,045"),
                    ),
                    SnapshotFact(
                        row_path="2.0L 24/3/8 L/O",
                        row_role="leaf",
                        period_key="2024-06",
                        slot_id="order",
                        cell=CellValue(state="numeric", value=5777.0, raw_text="5,777"),
                    ),
                ],
            )
            save_snapshot(snap, pdf, workspace=tmp)
            parser = report_cli.build_parser()
            args = parser.parse_args([
                "query", snap.snapshot_id, "--workspace", tmp,
                "--row", "2.5L 24/6/3 L/O,2.0L 24/3/8 L/O",
                "--period", "2024-06",
                "--slots", "orders,lo_date",
            ])
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = args.func(args)
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(payload["matched_count"], 2)
            self.assertEqual(payload["unknown_slots"], ["lo_date"])
            self.assertIn("order", payload["valid_slot_ids"])

            # Verify compact emit compresses large fact payloads while staying valid JSON
            large_payload = {"status": "ok", "facts": [{"row_path": f"R{i}", "value": i} for i in range(12)]}
            buf_compact = io.StringIO()
            with redirect_stdout(buf_compact):
                report_cli._emit(large_payload)
            raw_out = buf_compact.getvalue().strip()
            self.assertNotIn("\n  ", raw_out)
            self.assertEqual(len(json.loads(raw_out)["facts"]), 12)

    def test_sub_box_montage_and_completeness_validator(self):
        from PIL import Image
        from report_analyst.extract import _CellSlotsOut, _ChunkExtractOut
        from report_analyst.models import Grid
        from report_analyst.sub_box_montage import (
            build_exploded_slots_prompt,
            compose_exploded_sub_box_image,
            has_sub_box_layout,
            is_cell_visually_blank,
            make_slots_completeness_validator,
        )

        prof = load_profile("car_supply_demand")
        self.assertIsNotNone(prof)
        grid = Grid(
            width=400,
            height=200,
            x_lines=[0, 50, 100, 150, 200],
            y_lines=[0, 50, 100, 150],
            cells=[],
        )
        row_t = (1, 3, 50, 150)  # 2 sub-rows
        col_t = (1, 4, 50, 200)  # 3 sub-cols
        self.assertTrue(has_sub_box_layout(prof, grid, row_t, col_t))
        img = Image.new("RGB", (400, 200), "white")
        self.assertTrue(is_cell_visually_blank(img, (50, 50, 200, 150)))
        montage = compose_exploded_sub_box_image(img, grid, row_t, col_t, prof, zoom=2.0)
        self.assertGreater(montage.width, 500)
        prompt = build_exploded_slots_prompt(prof.cell_slots, "R4", "C2")
        self.assertIn("BOX1_PROD", prompt)
        self.assertIn("BOX3_SALES", prompt)

        req_ids = [s.slot_id for s in prof.cell_slots]
        validator = make_slots_completeness_validator([("R4", "C1")], req_ids)
        partial = _ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R4", col_tag="C1", slots={"production": "34,165"})])
        err = validator(partial)
        self.assertIsNotNone(err)
        self.assertIn("缺少必填槽位键", err)
        full = _ChunkExtractOut(cells=[_CellSlotsOut(row_tag="R4", col_tag="C1", slots={k: "" for k in req_ids})])
        self.assertIsNone(validator(full))

    def test_spot_extraction_cache_roundtrip_and_invalidation(self):
        from report_analyst.spot_cache import SpotExtractionCache

        prof = load_profile("car_supply_demand")
        self.assertIsNotNone(prof)
        self.assertLessEqual(prof.max_concurrency, 4)
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            c1 = SpotExtractionCache.for_pdf(out_dir, pdf_sha256="deadbeef" * 8, profile=prof)
            c1.set_page_meta(1, period_keys=["2024-01", "2024-H1"], stub_rows=[("现款ORVEX Gas 24/2打切", "subtotal")])
            c1.set_cell(1, "R4", "C1", {"production": "34,165", "sales": "64,246"})
            c1.flush()

            # Reload from disk -> hit
            c2 = SpotExtractionCache.for_pdf(out_dir, pdf_sha256="deadbeef" * 8, profile=prof)
            pkeys, srows = c2.get_page_meta(1, expected_cols=2, expected_rows=1)
            self.assertEqual(pkeys, ["2024-01", "2024-H1"])
            self.assertEqual(srows, [("现款ORVEX Gas 24/2打切", "subtotal")])
            self.assertEqual(c2.get_cell(1, "R4", "C1"), {"production": "34,165", "sales": "64,246"})

            # Different PDF sha -> cache miss
            c3 = SpotExtractionCache.for_pdf(out_dir, pdf_sha256="cafebabe" * 8, profile=prof)
            self.assertIsNone(c3.get_cell(1, "R4", "C1"))

            # CLI extract parser supports --slots, --output, --quiet, --no-cache
            parser = report_cli.build_parser()
            args = parser.parse_args([
                "extract", "/tmp/a.pdf", "--profile", "car_supply_demand",
                "--period", "2024-06", "--revision", "0604",
                "--row", "现款ORVEX Gas", "--target-period", "2024-01,2024-H1",
                "--slots", "production,sales", "--output", "/tmp/out.json", "--quiet",
            ])
            self.assertEqual(args.slots, "production,sales")
            self.assertEqual(args.output, "/tmp/out.json")
            self.assertTrue(args.quiet)

    def test_multiband_header_trims_partial_banner_and_propagates_parent_years(self):
        from PIL import Image
        from report_analyst.header_ocr import (
            _propagate_parent_group_years,
            detect_full_width_header_start_row,
            render_multiband_tagged_header,
        )
        from report_analyst.models import Grid, GridCell

        # Synthetic 3-row header: r=0 is partial banner covering only cols 4..9; r=1 is full parent group; r=2 is 9 leaf cols
        x_lines = [0] + [100 * i for i in range(1, 11)]  # stub col 0..1, 9 data cols 1..10
        y_lines = [0, 30, 50, 70, 120]
        def _cell(r0, r1, c0, c1):
            bx = (x_lines[c0], y_lines[r0], x_lines[c1], y_lines[r1])
            nb = (bx[0] / 1000.0, bx[1] / 120.0, bx[2] / 1000.0, bx[3] / 120.0)
            return GridCell(r0=r0, r1=r1, c0=c0, c1=c1, bbox=bx, norm_bbox=nb)

        cells = [
            # r=0: stub-spanning empty top border (c0=0..5) + partial annotation banner (c0=5..10)
            _cell(0, 1, 0, 5),
            _cell(0, 1, 5, 10),
            # r=1: full-width parent group headers (cols 1..7 share one merged group, cols 7..10 share another)
            _cell(1, 2, 1, 7),
            _cell(1, 2, 7, 10),
        ] + [_cell(2, 3, c, c + 1) for c in range(1, 10)]

        # Pure geometry trims r=0 partial banner (even with stub-spanning cell) and starts at r=1
        grid = Grid(width=1000, height=120, x_lines=x_lines, y_lines=y_lines, cells=cells)
        cols = [(c, c + 1, x_lines[c], x_lines[c + 1]) for c in range(1, 10)]
        self.assertEqual(detect_full_width_header_start_row(grid, header_end_r=3, cols=cols), 1)

        img = Image.new("RGB", (1000, 120), "white")
        stacked = render_multiband_tagged_header(img, grid, header_end_r=3, header_end_y=70, cols=cols, max_cols_per_band=6, zoom=2.0)
        # 9 cols with max_cols_per_band=6 -> 2 stacked bands -> taller than a single strip, narrower than 9*200
        self.assertLess(stacked.width, 1300)
        self.assertGreater(stacked.height, 140)

        # Year detected only at index 5 (parent row) propagates to 0..5; single-period 2025 at index 6 carries to 7..8
        group_years = [None, None, None, None, None, 2024, None, 2025, None]
        single_years = [None, None, None, None, None, None, 2025, None, None]
        resolved = _propagate_parent_group_years(grid, header_end_r=3, cols=cols, group_years=group_years, single_label_years=single_years)
        self.assertEqual(resolved, [2024, 2024, 2024, 2024, 2024, 2024, 2025, 2025, 2025])

    def test_summary_panel_detection_and_multiband_rendering(self):
        from PIL import Image, ImageDraw
        from report_analyst.summary_ocr import detect_summary_panels, render_summary_multiband

        # Draw a synthetic 1200x100 horizontal summary banner with 4 boxed panels (5 vertical borders)
        img = Image.new("RGB", (1200, 100), "white")
        draw = ImageDraw.Draw(img)
        draw.rectangle([10, 5, 1190, 95], outline="black", width=3)
        for vx in (305, 600, 895):
            draw.line([(vx, 5), (vx, 95)], fill="black", width=3)

        panels = detect_summary_panels(img)
        self.assertEqual(len(panels), 4)
        mb, n_panels = render_summary_multiband(img, max_panels_per_band=2, zoom=1.5)
        self.assertEqual(n_panels, 4)
        # 4 panels in 2x2 grid -> narrower than 1200*1.5, taller than 100*1.5*2
        self.assertLess(mb.width, 1200)
        self.assertGreater(mb.height, 300)

        # CLI parser accepts `summary` subcommand
        parser = report_cli.build_parser()
        args = parser.parse_args(["summary", "/tmp/a.pdf", "--workspace", "/tmp", "--page", "1", "--no-cache"])
        self.assertEqual(args.command, "summary")
        self.assertTrue(args.no_cache)

    def test_column_annotations_banner_rendering_and_cache(self):
        from PIL import Image, ImageDraw
        from report_analyst.header_ocr import detect_annotation_box_spans, render_column_annotations_multiband
        from report_analyst.models import Grid, GridCell
        from report_analyst.spot_cache import SpotExtractionCache

        x_lines = [0] + [100 * i for i in range(1, 11)]
        y_lines = [0, 30, 50, 70, 120]
        def _cell(r0, r1, c0, c1):
            bx = (x_lines[c0], y_lines[r0], x_lines[c1], y_lines[r1])
            nb = (bx[0] / 1000.0, bx[1] / 120.0, bx[2] / 1000.0, bx[3] / 120.0)
            return GridCell(r0=r0, r1=r1, c0=c0, c1=c1, bbox=bx, norm_bbox=nb)

        cells = [
            _cell(0, 1, 0, 5),
            _cell(0, 1, 5, 10),
            _cell(1, 2, 1, 7),
            _cell(1, 2, 7, 10),
        ] + [_cell(2, 3, c, c + 1) for c in range(1, 10)]
        grid = Grid(width=1000, height=120, x_lines=x_lines, y_lines=y_lines, cells=cells)
        cols = [(c, c + 1, x_lines[c], x_lines[c + 1]) for c in range(1, 10)]

        # Blank r=0 -> returns [] and None cleanly
        blank_img = Image.new("RGB", (1000, 120), "white")
        self.assertEqual(detect_annotation_box_spans(blank_img, grid, header_end_r=3, cols=cols), [])
        self.assertIsNone(render_column_annotations_multiband(blank_img, grid, header_end_r=3, cols=cols))

        # Two adjacent boxes: single-col box on C5 (x=500..600, index 4) + multi-col box on C6..C8 (x=600..900, indices 5..7)
        ink_img = Image.new("RGB", (1000, 120), "white")
        d = ImageDraw.Draw(ink_img)
        d.rectangle([500, 2, 600, 28], outline="black", width=3)
        d.rectangle([520, 10, 580, 20], fill="black")  # interior text ink
        d.rectangle([600, 2, 900, 28], outline="black", width=3)
        d.rectangle([700, 10, 800, 20], fill="black")  # interior text ink
        spans = detect_annotation_box_spans(ink_img, grid, header_end_r=3, cols=cols)
        self.assertEqual(spans, [(4, 4), (5, 7)])
        banner = render_column_annotations_multiband(ink_img, grid, header_end_r=3, cols=cols, spans=spans)
        self.assertIsNotNone(banner)
        self.assertGreater(banner.width, 500)

        # SpotExtractionCache persists column_annotations cleanly
        prof = load_profile("car_supply_demand")
        with tempfile.TemporaryDirectory() as tmp:
            c1 = SpotExtractionCache.for_pdf(Path(tmp), pdf_sha256="12345678" * 8, profile=prof)
            c1.set_page_meta(1, column_annotations=[{"cols": ["C8"], "periods": ["2024-07"], "text": "N-1调整"}])
            c1.flush()
            c2 = SpotExtractionCache.for_pdf(Path(tmp), pdf_sha256="12345678" * 8, profile=prof)
            self.assertEqual(c2.get_column_annotations(1), [{"cols": ["C8"], "periods": ["2024-07"], "text": "N-1调整"}])


if __name__ == "__main__":
    unittest.main()

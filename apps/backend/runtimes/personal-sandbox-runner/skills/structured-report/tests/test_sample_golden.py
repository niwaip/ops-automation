"""Golden layout test against real sample PDF (skips gracefully if absent)."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.anchors import decompose_page_anchors  # noqa: E402
from report_analyst.grid import detect_grid, detect_table_regions  # noqa: E402
from report_analyst.pdf_render import render_pdf_page  # noqa: E402
from report_analyst.preview import render_anchors_overlay  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[5]
SAMPLE_PDF = (
    REPO_ROOT
    / "data"
    / "users"
    / "e7fce333-a8f4-4097-9a53-f0a4c729da46"
    / "workspace"
    / "测试数据 1_脱敏.pdf"
)


class SampleGoldenLayoutTests(unittest.TestCase):
    @unittest.skipUnless(SAMPLE_PDF.is_file(), f"Sample PDF not found at {SAMPLE_PDF}")
    def test_sample_pdf_grid_and_anchors_include_jan_feb(self):
        img = render_pdf_page(SAMPLE_PDF, 1, dpi=300)
        w, h = img.size
        self.assertGreaterEqual(w, 3400)
        self.assertGreaterEqual(h, 2400)

        regions = detect_table_regions(img, min_area_ratio=0.008)
        self.assertGreaterEqual(len(regions), 2)

        grid = detect_grid(img, roi_bbox=regions[0], deskew=True)
        _, anchors = decompose_page_anchors(img, page=1, main_grid=grid)

        by_id = {a.region_id: a for a in anchors}
        self.assertIn("left_stub", by_id)
        self.assertIn("top_header", by_id)
        self.assertIn("main_matrix", by_id)

        stub = by_id["left_stub"]
        hdr = by_id["top_header"]
        mat = by_id["main_matrix"]

        # Left boundary near 0.038; stub ends around 0.0816 (NOT 0.179!)
        self.assertAlmostEqual(stub.bbox[0], 0.038, delta=0.008)
        self.assertLess(stub.bbox[2], 0.095, f"Stub leaked into Jan column: {stub.bbox}")

        # Main matrix and top header must start right after stub (~0.0816) so 1月 and 2月 are captured
        self.assertAlmostEqual(hdr.bbox[0], stub.bbox[2], delta=0.003)
        self.assertAlmostEqual(mat.bbox[0], stub.bbox[2], delta=0.003)
        self.assertGreater(mat.bbox[2], 0.95)

        with tempfile.TemporaryDirectory() as tmp:
            out = render_anchors_overlay(img, anchors, Path(tmp) / "overlay.png")
            self.assertTrue(out.is_file())


if __name__ == "__main__":
    unittest.main()

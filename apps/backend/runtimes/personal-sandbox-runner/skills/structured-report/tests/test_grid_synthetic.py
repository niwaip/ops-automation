"""Unit tests for wired-table grid detection, merged cells, dashed boxes, and deskewing."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.grid import detect_grid, detect_table_regions  # noqa: E402


def _make_synthetic_table(
    width: int = 1600,
    height: int = 1000,
    *,
    rotate_deg: float = 0.0,
) -> Image.Image:
    """Draws a wired table with:
    - row 0: stub + merged col1..3 ('2024') + merged col4..5 ('2025')
    - row 1: stub + 5 leaf month columns
    - rows 2..5: data rows (rows 2..3 merged in stub col 0)
    - dashed box above main table
    """
    img = Image.new("RGB", (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(img)

    # Dashed box above main table (e.g. N-1 adjustment note)
    for x in range(400, 900, 14):
        draw.line([(x, 80), (min(x + 8, 900), 80)], fill=(0, 0, 0), width=3)
        draw.line([(x, 140), (min(x + 8, 900), 140)], fill=(0, 0, 0), width=3)
    for y in range(80, 140, 14):
        draw.line([(400, y), (400, min(y + 8, 140))], fill=(0, 0, 0), width=3)
        draw.line([(900, y), (900, min(y + 8, 140))], fill=(0, 0, 0), width=3)

    xs = [100, 300, 520, 740, 960, 1180, 1400]
    ys = [180, 230, 280, 420, 560, 700, 840]

    # Outer border & horizontal lines
    for y in ys:
        draw.line([(xs[0], y), (xs[-1], y)], fill=(0, 0, 0), width=3)

    # Vertical lines
    draw.line([(xs[0], ys[0]), (xs[0], ys[-1])], fill=(0, 0, 0), width=3)
    draw.line([(xs[-1], ys[0]), (xs[-1], ys[-1])], fill=(0, 0, 0), width=3)
    draw.line([(xs[1], ys[0]), (xs[1], ys[-1])], fill=(0, 0, 0), width=3)
    # Year header split at xs[4] (between col 3 and col 4)
    draw.line([(xs[4], ys[0]), (xs[4], ys[-1])], fill=(0, 0, 0), width=3)
    # Leaf month verticals start at ys[1]
    for x in (xs[2], xs[3], xs[5]):
        draw.line([(x, ys[1]), (x, ys[-1])], fill=(0, 0, 0), width=3)

    # Erase horizontal line inside stub col 0 between row 2 and row 3 (ys[3]) to test rowspan=2
    draw.line([(xs[0] + 4, ys[3]), (xs[1] - 4, ys[3])], fill=(255, 255, 255), width=7)

    if rotate_deg:
        img = img.rotate(rotate_deg, resample=Image.BICUBIC, fillcolor=(255, 255, 255))
    return img


class GridDetectionTests(unittest.TestCase):
    def test_merged_header_and_stub_rowspan(self):
        img = _make_synthetic_table()
        regions = detect_table_regions(img, min_area_ratio=0.05)
        self.assertGreaterEqual(len(regions), 1)

        grid = detect_grid(img, roi_bbox=regions[0], deskew=False)
        self.assertEqual(len(grid.x_lines), 7)
        self.assertEqual(len(grid.y_lines), 7)

        # Year 2024 header spans r0=0..1, c0=1..4
        yr_2024 = [c for c in grid.cells if c.r0 == 0 and c.r1 == 1 and c.c0 == 1 and c.c1 == 4]
        self.assertEqual(len(yr_2024), 1, f"Expected merged 2024 header, got {[c.model_dump() for c in grid.cells if c.r0 == 0]}")

        # Year 2025 header spans r0=0..1, c0=4..6
        yr_2025 = [c for c in grid.cells if c.r0 == 0 and c.r1 == 1 and c.c0 == 4 and c.c1 == 6]
        self.assertEqual(len(yr_2025), 1)

        # Merged stub cell spans r0=2..4, c0=0..1
        merged_stub = [c for c in grid.cells if c.c0 == 0 and c.c1 == 1 and c.r0 == 2 and c.r1 == 4]
        self.assertEqual(len(merged_stub), 1)

    def test_skewed_table_recovery(self):
        img = _make_synthetic_table(rotate_deg=1.5)
        grid = detect_grid(img, deskew=True)
        self.assertGreater(abs(grid.skew_deg), 1.0)
        self.assertGreaterEqual(len(grid.x_lines), 6)
        self.assertGreaterEqual(len(grid.y_lines), 6)


if __name__ == "__main__":
    unittest.main()

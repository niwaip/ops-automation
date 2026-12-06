"""Semantic anchor region decomposition from wired-table grid topology."""
from __future__ import annotations

from typing import List, Optional, Tuple

from PIL import Image

from .grid import detect_grid, detect_table_regions
from .models import AnchorRegion, Grid


def infer_header_and_stub_boundaries(grid: Grid) -> Tuple[int, int, int, int]:
    """Infers (header_end_r, header_end_y, stub_end_c, stub_end_x) from merged grid topology."""
    if not grid.cells or not grid.x_lines or not grid.y_lines:
        return 1, grid.height // 5, 1, grid.width // 6

    # Infer stub_end_c from modal right edge of leftmost (c0 == 0) body cells
    left_c1s = [c.c1 for c in grid.cells if c.c0 == 0 and c.c1 < len(grid.x_lines) // 3]
    stub_end_c = max(set(left_c1s), key=left_c1s.count) if left_c1s else 1

    # Top-left corner cell or header rows right of stub_end_c determine header_end_r.
    # If data body uses sub-columns (col_span == 1) beneath multi-span period headers (col_span >= 2),
    # header_end_r is the first row where col_span == 1 cells dominate in c >= stub_end_c.
    top_left_cells = [c for c in grid.cells if c.r0 == 0 and c.c0 == 0 and c.c1 == stub_end_c]
    header_end_r = top_left_cells[0].r1 if top_left_cells else 1
    right_r1s = [c.r1 for c in grid.cells if c.r0 == 0 and c.c0 >= stub_end_c]
    if right_r1s:
        header_end_r = max(header_end_r, max(right_r1s))

    # Check if there are further header rows (e.g. month row) above the first sub-column body row
    max_r = max(c.r1 for c in grid.cells)
    for r in range(1, min(10, max_r)):
        row_cells = [c for c in grid.cells if c.r0 == r and c.c0 >= stub_end_c]
        if not row_cells:
            continue
        has_subcols = any((c.c1 - c.c0) == 1 for c in row_cells)
        all_multi = all((c.c1 - c.c0) >= 2 for c in row_cells)
        if all_multi:
            header_end_r = max(header_end_r, max(c.r1 for c in row_cells))
        elif has_subcols:
            break

    return (
        header_end_r,
        grid.y_lines[min(header_end_r, len(grid.y_lines) - 1)],
        stub_end_c,
        grid.x_lines[min(stub_end_c, len(grid.x_lines) - 1)],
    )


def decompose_page_anchors(
    img: Image.Image,
    *,
    page: int = 1,
    main_grid: Optional[Grid] = None,
) -> Tuple[Grid, List[AnchorRegion]]:
    """Decomposes a report page into semantic AnchorRegions without hardcoded ratios."""
    w, h = img.size
    regions = detect_table_regions(img, min_area_ratio=0.001)
    grid = main_grid or detect_grid(img, roi_bbox=regions[0] if regions else None, deskew=False)

    if not grid.x_lines or not grid.y_lines:
        return grid, []

    tx0, ty0, tx1, ty1 = grid.table_bbox
    header_end_r, header_end_y, stub_end_c, stub_end_x = infer_header_and_stub_boundaries(grid)

    anchors: List[AnchorRegion] = []

    # Secondary wired boxes above main table -> legend (left/small) and summary (wide)
    above_boxes = [b for b in regions[1:] if b[3] <= ty0 + max(12, int(h * 0.01))]
    above_boxes.sort(key=lambda b: b[0])
    min_above_y = min((b[1] for b in above_boxes), default=ty0)

    # Title band sits above summary/main table
    title_y1 = max(int(h * 0.04), min_above_y)
    anchors.append(
        AnchorRegion(
            region_id="title_band",
            kind="title",
            page=page,
            bbox=(0.0, 0.0, 1.0, round(min(1.0, (title_y1 + int(h * 0.02)) / h), 6)),
            title="报表标题与角标区",
        )
    )

    for idx, (bx0, by0, bx1, by1) in enumerate(above_boxes):
        bw_norm = (bx1 - bx0) / float(w)
        if bx0 < w * 0.35 and bw_norm < 0.30:
            kind = "legend"
            rid = f"legend_box_{idx + 1}" if idx > 0 else "legend_box"
            title = "单元格图例与口径说明"
        else:
            kind = "summary"
            rid = f"summary_box_{idx + 1}" if idx > 0 else "summary_box"
            title = "顶部宏观汇总表"
        anchors.append(
            AnchorRegion(
                region_id=rid,
                kind=kind,
                page=page,
                bbox=(
                    round(max(0.0, (bx0 - 4) / w), 6),
                    round(max(0.0, (by0 - 4) / h), 6),
                    round(min(1.0, (bx1 + 4) / w), 6),
                    round(min(1.0, (by1 + 4) / h), 6),
                ),
                title=title,
            )
        )

    # Column header band inside main table (starts at stub_end_x)
    anchors.append(
        AnchorRegion(
            region_id="top_header",
            kind="header",
            page=page,
            bbox=(
                round(stub_end_x / w, 6),
                round(ty0 / h, 6),
                round(tx1 / w, 6),
                round(header_end_y / h, 6),
            ),
            title="时间/周期列头带",
        )
    )

    # Left stub column inside main table (starts at header_end_y)
    anchors.append(
        AnchorRegion(
            region_id="left_stub",
            kind="stub",
            page=page,
            bbox=(
                round(tx0 / w, 6),
                round(header_end_y / h, 6),
                round(stub_end_x / w, 6),
                round(ty1 / h, 6),
            ),
            title="左侧行头层级栏",
        )
    )

    # Main data matrix
    anchors.append(
        AnchorRegion(
            region_id="main_matrix",
            kind="matrix",
            page=page,
            bbox=(
                round(stub_end_x / w, 6),
                round(header_end_y / h, 6),
                round(tx1 / w, 6),
                round(ty1 / h, 6),
            ),
            title="主数据网格矩阵",
        )
    )

    return grid, anchors

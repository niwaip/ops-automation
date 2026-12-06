"""Geometry-aligned multi-band column header rendering and parent-span year propagation.

Solves ultra-wide multi-row table headers without domain hardcoding:
1. Trims partial floating annotation banners above the full-width header rows using grid spans.
2. Splits wide column sets into multi-band strips (<= max_cols_per_band) at 2x zoom with
   explicit vertical column boundary lines so every column label fits under VLM max_dim without
   horizontal squishing or cross-column drift.
3. Uses detected merged parent-row cell geometry to share year_group across sibling columns
   that belong to the same merged header cell.
"""
from __future__ import annotations

from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw
from pydantic import BaseModel, Field

from .models import Grid
from .periods import extract_year_from_text, normalize_period_key
from .preview import _load_font
from .vlm_client import call_vlm_json


class HeaderColItem(BaseModel):
    col_tag: str
    year_group: str = ""
    label: str = ""


class HeaderOut(BaseModel):
    columns: List[HeaderColItem] = Field(default_factory=list)


class ColumnAnnotationItem(BaseModel):
    box_tag: str
    text: str = ""


class ColumnAnnotationsOut(BaseModel):
    annotations: List[ColumnAnnotationItem] = Field(default_factory=list)


def detect_full_width_header_start_row(
    grid: Grid,
    header_end_r: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    min_coverage_ratio: float = 0.85,
) -> int:
    """Returns the first header row index that spans the main column area.

    Partial callout/annotation banners sitting above only a subset of columns are excluded
    purely by horizontal coverage geometry.
    """
    if header_end_r <= 1 or not cols:
        return 0
    col_x0 = cols[0][2]
    col_x1 = cols[-1][3]
    total_w = max(1, col_x1 - col_x0)
    min_c0 = cols[0][0]
    max_c1 = cols[-1][1]

    for r in range(header_end_r):
        row_cells = [
            c for c in grid.cells
            if c.r0 <= r < c.r1 and c.c0 >= min_c0 and c.c1 <= max_c1
        ]
        if not row_cells:
            continue
        covered_x0 = min(grid.x_lines[c.c0] for c in row_cells)
        covered_x1 = max(grid.x_lines[c.c1] for c in row_cells)
        coverage = max(0, covered_x1 - covered_x0) / float(total_w)
        if coverage >= min_coverage_ratio:
            return r
    return max(0, header_end_r - 1)


def render_multiband_tagged_header(
    img: Image.Image,
    grid: Grid,
    header_end_r: int,
    header_end_y: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    max_cols_per_band: int = 6,
    zoom: float = 2.0,
) -> Image.Image:
    """Renders column headers as vertically stacked high-res bands with column guide lines."""
    r_start = detect_full_width_header_start_row(grid, header_end_r, cols)
    ty0 = grid.y_lines[r_start] if r_start < len(grid.y_lines) else grid.table_bbox[1]
    ty1 = max(ty0 + 8, header_end_y)
    leaf_y0 = grid.y_lines[header_end_r - 1] if 0 < header_end_r <= len(grid.y_lines) else ty0

    step = max(1, int(max_cols_per_band))
    bands: List[Image.Image] = []
    strip_h = 34
    font = _load_font(20)
    scale = max(1.0, float(zoom))

    for start_idx in range(0, len(cols), step):
        chunk = cols[start_idx : start_idx + step]
        sx0 = chunk[0][2]
        sx1 = chunk[-1][3]
        raw_crop = img.crop((sx0, ty0, sx1, ty1)).convert("RGB")
        zw = max(1, int(round(raw_crop.width * scale)))
        zh = max(1, int(round(raw_crop.height * scale)))
        zoomed = raw_crop.resize((zw, zh), Image.Resampling.LANCZOS)

        band = Image.new("RGB", (zw + 16, zh + strip_h + 8), (255, 255, 255))
        band.paste(zoomed, (8, strip_h))
        draw = ImageDraw.Draw(band)
        rel_leaf_y = strip_h + int(round((leaf_y0 - ty0) * scale))

        for local_i, (_, _, x0, x1) in enumerate(chunk):
            global_idx = start_idx + local_i + 1
            lx0 = 8 + int(round((x0 - sx0) * scale))
            lx1 = 8 + int(round((x1 - sx0) * scale))
            cx = (lx0 + lx1) // 2
            # Draw column tag and crisp vertical guide lines through tag strip and leaf row
            draw.rectangle([lx0, 2, lx1, strip_h - 2], fill=(254, 242, 242), outline=(220, 38, 38), width=2)
            draw.text((max(lx0 + 4, cx - 18), 6), f"C{global_idx}", fill=(185, 28, 28), font=font)
            draw.line([(lx0, strip_h), (lx0, strip_h + zh)], fill=(220, 38, 38), width=2)
            if local_i == len(chunk) - 1:
                draw.line([(lx1, strip_h), (lx1, strip_h + zh)], fill=(220, 38, 38), width=2)
        # Subtle horizontal divider highlighting the bottom leaf-label row
        if rel_leaf_y > strip_h + 4:
            draw.line([(8, rel_leaf_y), (8 + zw, rel_leaf_y)], fill=(37, 99, 235), width=2)
        bands.append(band)

    gap = 18
    canvas_w = max(b.width for b in bands)
    canvas_h = sum(b.height for b in bands) + gap * max(0, len(bands) - 1) + 16
    canvas = Image.new("RGB", (canvas_w, canvas_h), (248, 250, 252))
    y_cursor = 8
    for b in bands:
        canvas.paste(b, (0, y_cursor))
        y_cursor += b.height + gap
    return canvas


def _is_range_label(label: str) -> bool:
    return any(sep in (label or "") for sep in ("-", "—", "–", "~", "至"))


def _propagate_parent_group_years(
    grid: Grid,
    header_end_r: int,
    cols: Sequence[Tuple[int, int, int, int]],
    group_years: List[Optional[int]],
    single_label_years: Optional[List[Optional[int]]] = None,
) -> List[Optional[int]]:
    """Shares parent-row year_group across merged header spans without range-label pollution."""
    r_start = detect_full_width_header_start_row(grid, header_end_r, cols)
    resolved = list(group_years)
    # 1. Propagate parent-row year_group across sibling columns inside the same merged parent cell
    for r in range(r_start, max(r_start, header_end_r - 1)):
        parent_cells = [c for c in grid.cells if c.r0 <= r < c.r1]
        for pc in parent_cells:
            covered_indices = [
                i for i, (c0, c1, _, _) in enumerate(cols)
                if c0 >= pc.c0 and c1 <= pc.c1
            ]
            if len(covered_indices) <= 1:
                continue
            known = [resolved[i] for i in covered_indices if resolved[i] is not None]
            if known:
                shared_yr = max(sorted(set(known)), key=known.count)
                for i in covered_indices:
                    if resolved[i] is None:
                        resolved[i] = shared_yr

    # 2. Apply explicit single-period (non-range) label years (e.g. "2025年1月")
    if single_label_years:
        for i, syr in enumerate(single_label_years):
            if syr is not None:
                resolved[i] = syr

    # 3. Forward carry for trailing columns, then backward fill for leading columns
    last_yr: Optional[int] = None
    for i, yr in enumerate(resolved):
        if yr is not None:
            last_yr = yr
        elif last_yr is not None:
            resolved[i] = last_yr
    first_yr = next((yr for yr in resolved if yr is not None), None)
    if first_yr is not None:
        for i, yr in enumerate(resolved):
            if yr is None:
                resolved[i] = first_yr
            else:
                break
    return resolved


def read_column_period_keys_multiband(
    img: Image.Image,
    grid: Grid,
    header_end_r: int,
    header_end_y: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    fiscal_start_month: int = 4,
    model: Optional[str] = None,
    timeout: float = 45.0,
) -> List[str]:
    """Reads all column period keys cleanly via multi-band zoomed header rendering."""
    tagged = render_multiband_tagged_header(img, grid, header_end_r, header_end_y, cols)
    expected_tags = [f"C{i}" for i in range(1, len(cols) + 1)]
    prompt = (
        f"图像将表格列头按顺序切分为多行水平条带，每一列顶部红框标有唯一编号 C1 至 C{len(cols)}，"
        "红竖线为严格列边界，蓝横线下方为该列的最底层周期标签格。\n"
        f"请严格按编号逐一转录全部 {len(cols)} 列（必须正好输出 C1 至 C{len(cols)}，不得漏列或串列）：\n"
        "- year_group：该列蓝横线上方所属的跨列分组年份/大类文字（若该列上方空白则留空字符串）。\n"
        "- label：严格逐字转录该列蓝横线下方最底格内的完整周期文字（如月份、季度、半年/自然年/财年区间等）。\n"
        '请严格返回 JSON 对象：`{"columns": [{"col_tag": "C1", "year_group": "...", "label": "..."}]}`。'
    )

    def _validate_completeness(parsed: HeaderOut) -> Optional[str]:
        got = {item.col_tag.upper(): item for item in parsed.columns}
        missing = [t for t in expected_tags if t not in got or not (got[t].label or "").strip()]
        if missing:
            return f"缺少列或列标签为空: {', '.join(missing[:8])}"
        return None

    out = call_vlm_json(
        tagged,
        prompt,
        HeaderOut,
        model=model,
        max_tokens=8192,
        timeout=timeout,
        post_validator=_validate_completeness,
    )
    by_tag: Dict[str, HeaderColItem] = {item.col_tag.upper(): item for item in out.columns}

    group_years: List[Optional[int]] = []
    single_label_years: List[Optional[int]] = []
    for tag in expected_tags:
        item = by_tag.get(tag)
        if item is None:
            group_years.append(None)
            single_label_years.append(None)
        else:
            group_years.append(extract_year_from_text(item.year_group))
            single_label_years.append(
                None if _is_range_label(item.label) else extract_year_from_text(item.label)
            )

    resolved_years = _propagate_parent_group_years(
        grid, header_end_r, cols, group_years, single_label_years=single_label_years
    )
    keys: List[str] = []
    for idx, tag in enumerate(expected_tags):
        item = by_tag.get(tag)
        if item is None:
            keys.append(tag)
            continue
        keys.append(
            normalize_period_key(
                item.label,
                inherited_year=resolved_years[idx],
                fiscal_start_month=fiscal_start_month,
            )
        )
    return keys


def detect_annotation_box_spans(
    img: Image.Image,
    grid: Grid,
    header_end_r: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    vertical_divider_threshold: float = 0.62,
    top_border_threshold: float = 0.20,
    min_box_ink: float = 0.01,
) -> List[Tuple[int, int]]:
    """Deterministically segments bordered annotation boxes in rows 0..r_start-1 into (i0, i1) col spans.

    Uses pure pixel-level border and ink geometry so column spans never rely on VLM visual guessing.
    """
    r_start = detect_full_width_header_start_row(grid, header_end_r, cols)
    if r_start <= 0 or not cols or r_start >= len(grid.y_lines):
        return []
    ty0 = max(0, grid.y_lines[0])
    ty1 = min(img.height, grid.y_lines[r_start])
    h = ty1 - ty0
    if h < 10:
        return []

    arr = np.asarray(img.convert("L"))[ty0:ty1, :]
    dark = arr < 185
    w = dark.shape[1]
    pad_y = min(4, max(1, h // 6))
    top_band = min(6, max(2, h // 4))

    col_active: List[bool] = []
    col_ink: List[float] = []
    col_left_v: List[bool] = []
    col_right_v: List[bool] = []

    for _, _, x0, x1 in cols:
        ix0 = min(x1, x0 + 6)
        ix1 = max(ix0 + 1, x1 - 6)
        interior = dark[pad_y : max(pad_y + 1, h - pad_y), ix0:ix1]
        ink = float(interior.mean()) if interior.size else 0.0
        top_h = float(dark[:top_band, ix0:ix1].any(axis=0).mean()) if ix1 > ix0 else 0.0
        lv_slice = dark[2 : max(3, h - 2), max(0, x0 - 5) : min(w, x0 + 6)]
        rv_slice = dark[2 : max(3, h - 2), max(0, x1 - 5) : min(w, x1 + 6)]
        lv = float(lv_slice.any(axis=1).mean()) if lv_slice.size else 0.0
        rv = float(rv_slice.any(axis=1).mean()) if rv_slice.size else 0.0

        col_ink.append(ink)
        col_active.append(ink >= min_box_ink or top_h >= top_border_threshold)
        col_left_v.append(lv >= vertical_divider_threshold)
        col_right_v.append(rv >= vertical_divider_threshold)

    spans: List[Tuple[int, int]] = []
    cur_start: Optional[int] = None
    for i in range(len(cols)):
        if not col_active[i]:
            if cur_start is not None:
                spans.append((cur_start, i - 1))
                cur_start = None
            continue
        if cur_start is None:
            cur_start = i
        elif col_left_v[i] or col_right_v[i - 1]:
            spans.append((cur_start, i - 1))
            cur_start = i
    if cur_start is not None:
        spans.append((cur_start, len(cols) - 1))

    # Keep only boxes with real ink inside
    return [
        (i0, i1) for (i0, i1) in spans
        if max(col_ink[i0 : i1 + 1], default=0.0) >= min_box_ink
    ]


def render_column_annotations_multiband(
    img: Image.Image,
    grid: Grid,
    header_end_r: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    zoom: float = 2.0,
    spans: Optional[Sequence[Tuple[int, int]]] = None,
) -> Optional[Image.Image]:
    """Renders each geometrically segmented annotation box as an intact labeled card (B1, B2, ...)."""
    box_spans = list(spans) if spans is not None else detect_annotation_box_spans(img, grid, header_end_r, cols)
    if not box_spans:
        return None
    r_start = detect_full_width_header_start_row(grid, header_end_r, cols)
    if r_start <= 0 or r_start >= len(grid.y_lines):
        return None
    ty0 = max(0, grid.y_lines[0] - 4)
    ty1 = min(img.height, grid.y_lines[r_start] + 2)
    if ty1 - ty0 < 8:
        return None

    strip_h = 34
    font = _load_font(20)
    cards: List[Image.Image] = []
    max_card_w = 2200

    for idx, (i0, i1) in enumerate(box_spans, start=1):
        sx0 = max(0, cols[i0][2] - 4)
        sx1 = min(img.width, cols[i1][3] + 4)
        raw_crop = img.crop((sx0, ty0, sx1, ty1)).convert("RGB")
        scale = min(max(1.0, float(zoom)), max_card_w / float(max(1, raw_crop.width)))
        zw = max(1, int(round(raw_crop.width * scale)))
        zh = max(1, int(round(raw_crop.height * scale)))
        zoomed = raw_crop.resize((zw, zh), Image.Resampling.LANCZOS)

        tag_label = f"B{idx} (C{i0 + 1})" if i0 == i1 else f"B{idx} (C{i0 + 1}..C{i1 + 1})"
        card_w = max(zw + 16, 260)
        card = Image.new("RGB", (card_w, zh + strip_h + 10), (255, 255, 255))
        card.paste(zoomed, (8, strip_h + 4))
        draw = ImageDraw.Draw(card)
        draw.rectangle([4, 2, card_w - 4, strip_h], fill=(254, 242, 242), outline=(220, 38, 38), width=2)
        draw.text((12, 6), tag_label, fill=(185, 28, 28), font=font)
        draw.rectangle([4, strip_h, card_w - 4, zh + strip_h + 6], outline=(220, 38, 38), width=2)
        cards.append(card)

    gap = 18
    canvas_w = max(c.width for c in cards) + 16
    canvas_h = sum(c.height for c in cards) + gap * max(0, len(cards) - 1) + 16
    canvas = Image.new("RGB", (canvas_w, canvas_h), (248, 250, 252))
    y_cursor = 8
    for c in cards:
        canvas.paste(c, (8, y_cursor))
        y_cursor += c.height + gap
    return canvas


def read_column_annotations_multiband(
    img: Image.Image,
    grid: Grid,
    header_end_r: int,
    cols: Sequence[Tuple[int, int, int, int]],
    period_keys: Sequence[str],
    *,
    model: Optional[str] = None,
    timeout: float = 45.0,
) -> List[Dict[str, object]]:
    """Extracts callout/annotation banners sitting above specific columns (r < r_start).

    Column spans are determined purely by pixel-border geometry; VLM only transcribes text.
    """
    spans = detect_annotation_box_spans(img, grid, header_end_r, cols)
    if not spans:
        return []
    banner = render_column_annotations_multiband(img, grid, header_end_r, cols, spans=spans)
    if banner is None:
        return []

    expected_tags = [f"B{i}" for i in range(1, len(spans) + 1)]
    prompt = (
        f"图像包含 {len(spans)} 个独立的表头批注卡片，顶部红框分别标有编号 B1 至 B{len(spans)}。\n"
        f"请严格逐一转录全部 {len(spans)} 个卡片内部框中的完整文字原文（不得漏卡、不得改写）：\n"
        '请严格返回 JSON 对象：`{"annotations": [{"box_tag": "B1", "text": "..."}]}`。'
    )

    def _validate_boxes(parsed: ColumnAnnotationsOut) -> Optional[str]:
        got = {item.box_tag.upper(): item for item in parsed.annotations}
        missing = [t for t in expected_tags if t not in got or not (got[t].text or "").strip()]
        if missing:
            return f"缺少卡片或文字为空: {', '.join(missing)}"
        return None

    out = call_vlm_json(
        banner,
        prompt,
        ColumnAnnotationsOut,
        model=model,
        max_tokens=2048,
        timeout=timeout,
        post_validator=_validate_boxes,
    )
    by_tag = {item.box_tag.upper(): (item.text or "").strip() for item in out.annotations}
    results: List[Dict[str, object]] = []
    for idx, (i0, i1) in enumerate(spans, start=1):
        txt = by_tag.get(f"B{idx}", "")
        if not txt:
            continue
        col_tags = [f"C{c + 1}" for c in range(i0, i1 + 1)]
        periods = [period_keys[c] for c in range(i0, i1 + 1) if 0 <= c < len(period_keys)]
        results.append({"cols": col_tags, "periods": periods, "text": txt})
    return results

"""Physical sub-box montage decomposition and completeness validation for dense nested cells."""
from __future__ import annotations

from collections import OrderedDict
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw

from .models import CellSlot, Grid, ReportProfile
from .preview import _load_font


def is_cell_visually_blank(img: Image.Image, bbox: Tuple[int, int, int, int], *, ink_threshold: float = 0.0015) -> bool:
    """Fast local ink-density check on the interior of a cell (excluding borders) to skip blank VLM calls."""
    x0, y0, x1, y1 = bbox
    w = x1 - x0
    h = y1 - y0
    if w < 12 or h < 12:
        return False
    pad_x = max(3, int(w * 0.08))
    pad_y = max(3, int(h * 0.08))
    ix0, iy0 = x0 + pad_x, y0 + pad_y
    ix1, iy1 = x1 - pad_x, y1 - pad_y
    if ix1 <= ix0 or iy1 <= iy0:
        return False
    crop = img.crop((ix0, iy0, ix1, iy1)).convert("L")
    arr = np.asarray(crop)
    # Ignore thin internal grid lines by checking dark ink pixels after stripping full-span grid strokes
    dark = arr < 185
    # Remove rows/cols that are >75% dark (internal grid lines)
    if dark.shape[0] > 4 and dark.shape[1] > 4:
        row_dark = dark.mean(axis=1) > 0.75
        col_dark = dark.mean(axis=0) > 0.75
        if row_dark.any() or col_dark.any():
            dark = dark.copy()
            dark[row_dark, :] = False
            dark[:, col_dark] = False
    return float(dark.mean()) < ink_threshold


def has_sub_box_layout(
    profile: ReportProfile,
    grid: Grid,
    row_tuple: Tuple[int, int, int, int],
    col_tuple: Tuple[int, int, int, int],
) -> bool:
    """Returns True when profile slots declare sub_grid_span matching the cell's detected elementary grid."""
    spanned = [s for s in profile.cell_slots if s.sub_box and s.sub_grid_span]
    if not spanned or len(spanned) < len(profile.cell_slots):
        return False
    r0, r1, _, _ = row_tuple
    c0, c1, _, _ = col_tuple
    sub_cols = c1 - c0
    sub_rows = r1 - r0
    if sub_cols < 1 or sub_rows < 1:
        return False
    for s in spanned:
        sc0, sc1, sr0, sr1 = s.sub_grid_span  # type: ignore[misc]
        if sc0 < 0 or sr0 < 0 or sc1 > sub_cols or sr1 > sub_rows or sc1 <= sc0 or sr1 <= sr0:
            return False
        if c0 + sc1 >= len(grid.x_lines) or r0 + sr1 >= len(grid.y_lines):
            return False
    return True


def _grouped_sub_boxes(slots: Sequence[CellSlot]) -> "OrderedDict[str, Tuple[Tuple[int, int, int, int], List[CellSlot]]]":
    groups: "OrderedDict[str, Tuple[Tuple[int, int, int, int], List[CellSlot]]]" = OrderedDict()
    for sl in slots:
        if not sl.sub_box or not sl.sub_grid_span:
            continue
        if sl.sub_box not in groups:
            groups[sl.sub_box] = (sl.sub_grid_span, [])
        groups[sl.sub_box][1].append(sl)
    return groups


def compose_exploded_sub_box_image(
    img: Image.Image,
    grid: Grid,
    row_tuple: Tuple[int, int, int, int],
    col_tuple: Tuple[int, int, int, int],
    profile: ReportProfile,
    *,
    zoom: float = 2.0,
) -> Image.Image:
    """Physically splits a nested cell along detected OpenCV sub-grid lines into labeled isolated panels."""
    r0, _, _, _ = row_tuple
    c0, _, _, _ = col_tuple
    scale_x = img.width / float(max(1, grid.width))
    scale_y = img.height / float(max(1, grid.height))
    groups = _grouped_sub_boxes(profile.cell_slots)

    crops: List[Tuple[str, Image.Image]] = []
    inset = max(1, int(round(2 * max(scale_x, scale_y))))
    for box_id, (span, _) in groups.items():
        sc0, sc1, sr0, sr1 = span
        x0 = max(0, int(round(grid.x_lines[c0 + sc0] * scale_x)) + inset)
        x1 = min(img.width, int(round(grid.x_lines[c0 + sc1] * scale_x)) - inset)
        y0 = max(0, int(round(grid.y_lines[r0 + sr0] * scale_y)) + inset)
        y1 = min(img.height, int(round(grid.y_lines[r0 + sr1] * scale_y)) - inset)
        if x1 <= x0 + 2:
            x0, x1 = max(0, int(round(grid.x_lines[c0 + sc0] * scale_x))), min(img.width, int(round(grid.x_lines[c0 + sc1] * scale_x)))
        if y1 <= y0 + 2:
            y0, y1 = max(0, int(round(grid.y_lines[r0 + sr0] * scale_y))), min(img.height, int(round(grid.y_lines[r0 + sr1] * scale_y)))
        crop = img.crop((x0, y0, max(x0 + 1, x1), max(y0 + 1, y1))).convert("RGB")
        if zoom and zoom != 1.0:
            crop = crop.resize(
                (max(1, int(round(crop.width * zoom))), max(1, int(round(crop.height * zoom)))),
                Image.Resampling.LANCZOS,
            )
        crops.append((box_id, crop))

    gap = 28
    hdr_h = 34
    min_panel_w = 130
    panel_widths = [max(min_panel_w, c.width) for _, c in crops]
    total_w = sum(panel_widths) + gap * (len(crops) + 1)
    max_h = max((c.height for _, c in crops), default=80) + hdr_h + gap * 2
    canvas = Image.new("RGB", (total_w, max_h), (245, 245, 245))
    draw = ImageDraw.Draw(canvas)
    font = _load_font(16)

    cur_x = gap
    for (box_id, c), pw in zip(crops, panel_widths):
        draw.rectangle([cur_x, gap, cur_x + pw, gap + hdr_h], fill=(30, 64, 175))
        draw.text((cur_x + 6, gap + 7), box_id, fill=(255, 255, 255), font=font)
        # White panel background so narrow crops have clean borders
        draw.rectangle([cur_x, gap + hdr_h, cur_x + pw, gap + hdr_h + c.height], fill=(255, 255, 255))
        paste_x = cur_x + (pw - c.width) // 2
        canvas.paste(c, (paste_x, gap + hdr_h))
        draw.rectangle([cur_x, gap + hdr_h, cur_x + pw, gap + hdr_h + c.height], outline=(30, 64, 175), width=2)
        cur_x += pw + gap
    return canvas


def build_exploded_slots_prompt(slots: Sequence[CellSlot], row_tag: str, col_tag: str) -> str:
    """Builds a strict per-sub-box extraction prompt listing all required slot keys explicitly."""
    groups = _grouped_sub_boxes(slots)
    box_lines: List[str] = []
    for box_id, (_, box_slots) in groups.items():
        slot_parts = []
        for s in box_slots:
            hint = f"（{s.format_hint}）" if s.format_hint else f"（{s.position_hint}，单位={s.unit or '无'}，符号={s.sign_rule}）"
            slot_parts.append(f"`{s.slot_id}`[{s.label}]{hint}")
        box_lines.append(f"- **{box_id}**: " + "；".join(slot_parts))
    all_keys = ", ".join(f'"{s.slot_id}"' for s in slots)
    return (
        f"图像已将单元格 ({row_tag}, {col_tag}) 按物理网格线拆分为 {len(groups)} 个独立蓝色标题小框。"
        "请严格按小框编号逐框从上到下转录每个小框内的原文，严禁跨框串位！\n"
        + "\n".join(box_lines)
        + "\n\n强制转录规则：\n"
        "1. 必须逐字保留 `▲`（如 `▲208`）、`±0`、`%`、`#DIV/0!`、`#N/A`。\n"
        "2. 必须输出全部必填槽位键（共 " + str(len(slots)) + " 个）：" + all_keys + "。任何空白槽位必须显式填 `\"\"`，不得省略键名！\n"
        "3. 若某小框完全空白，其对应槽位全部填 `\"\"`；若确实模糊不可辨认填 `\"[模糊不可辨认]\"`；严禁将底部未定义百分比或相邻框内容填入错误槽位。\n"
        f'4. 严格返回 JSON：`{{"cells": [{{"row_tag": "{row_tag}", "col_tag": "{col_tag}", "slots": {{...}}}}]}}`。'
    )


def make_slots_completeness_validator(
    expected_pairs: Sequence[Tuple[str, str]],
    required_slot_ids: Sequence[str],
) -> Callable[[Any], Optional[str]]:
    """Validates that every requested cell and every required slot_id key is present in VLM JSON output."""
    req_set = list(required_slot_ids)
    expected_upper = [(r.upper(), c.upper()) for r, c in expected_pairs]

    def _validate(out: Any) -> Optional[str]:
        cells = getattr(out, "cells", None) or []
        by_key: Dict[Tuple[str, str], Dict[str, str]] = {
            (str(item.row_tag).upper(), str(item.col_tag).upper()): (item.slots or {})
            for item in cells
        }
        missing_cells = [f"{r}:{c}" for r, c in expected_upper if (r, c) not in by_key]
        if missing_cells:
            return f"缺少单元格记录: {', '.join(missing_cells[:6])}"
        for r, c in expected_upper:
            present = set(by_key[(r, c)].keys())
            missing_slots = [sid for sid in req_set if sid not in present]
            if missing_slots:
                return f"单元格 {r}:{c} 缺少必填槽位键 ({len(missing_slots)} 个): {', '.join(missing_slots[:10])}（空槽请显式填 \"\"）"
        return None

    return _validate

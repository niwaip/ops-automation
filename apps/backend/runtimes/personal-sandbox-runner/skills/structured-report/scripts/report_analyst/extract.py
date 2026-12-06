"""Chunked grid-aligned VLM extraction, four-state cell parsing, and dry-run spot-checking."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw
from pydantic import BaseModel, Field

from .anchors import decompose_page_anchors, infer_header_and_stub_boundaries
from .grid import detect_grid, detect_table_regions
from .header_ocr import read_column_annotations_multiband, read_column_period_keys_multiband
from .models import CellSlot, CellValue, Grid, GridCell, PeriodSnapshot, ReportProfile, SnapshotFact
from .pdf_render import get_pdf_page_count, render_pdf_page, sha256_file
from .periods import extract_year_from_text, normalize_period_key
from .preview import _load_font
from .spot_cache import SpotExtractionCache
from .sub_box_montage import (
    build_exploded_slots_prompt,
    compose_exploded_sub_box_image,
    has_sub_box_layout,
    is_cell_visually_blank,
    make_slots_completeness_validator,
)
from .vlm_client import call_vlm_json, run_concurrent_tasks

_FORMULA_NA_TOKENS = {"#div/0!", "#n/a", "#value!", "#ref!", "#name?", "n/a", "na", "-", "--", "—", "无"}
_BLANK_TOKENS = {"", "[空白]", "空白"}
_SPOT_CELL_TIMEOUT = float(os.environ.get("REPORT_VLM_SPOT_TIMEOUT", "35.0"))
_META_OCR_TIMEOUT = float(os.environ.get("REPORT_VLM_META_TIMEOUT", "45.0"))


def _norm_match_text(text: str) -> str:
    return re.sub(r"\s+", "", str(text or "")).lower()


def parse_cell_value(raw_text: str, *, sign_rule: str = "normal") -> CellValue:
    raw = str(raw_text or "").strip()
    low = raw.lower()
    if low in _BLANK_TOKENS:
        return CellValue(state="blank", value=None, raw_text=raw)
    if "[模糊" in raw or "illegible" in low:
        return CellValue(state="illegible", value=None, raw_text=raw)
    if low in _FORMULA_NA_TOKENS:
        return CellValue(state="formula_na", value=None, raw_text=raw)

    has_tri = "▲" in raw or "△" in raw
    cleaned = raw.replace(",", "").replace("，", "").replace("▲", "-").replace("△", "-").replace("±", "")
    m = re.search(r"([+-]?\d+(?:\.\d+)?)", cleaned)
    if not m:
        return CellValue(state="illegible", value=None, raw_text=raw)
    try:
        val = float(m.group(1))
    except ValueError:
        return CellValue(state="illegible", value=None, raw_text=raw)
    if has_tri and val > 0:
        val = -val
    return CellValue(state="numeric", value=val, raw_text=raw)


class _HeaderItem(BaseModel):
    col_tag: str
    year_group: str = ""
    label: str


class _HeaderOut(BaseModel):
    columns: List[_HeaderItem] = Field(default_factory=list)


class _StubItem(BaseModel):
    row_tag: str
    label: str
    row_role: str = "leaf"  # total | subtotal | leaf


class _StubOut(BaseModel):
    rows: List[_StubItem] = Field(default_factory=list)


class _CellSlotsOut(BaseModel):
    row_tag: str
    col_tag: str
    slots: Dict[str, str] = Field(default_factory=dict)


class _ChunkExtractOut(BaseModel):
    cells: List[_CellSlotsOut] = Field(default_factory=list)


def _get_logical_columns(grid: Grid, header_end_r: int, stub_end_c: int) -> List[Tuple[int, int, int, int]]:
    """Returns sorted list of (c0, c1, x0, x1) for each leaf period column."""
    leaf_row = max(0, header_end_r - 1)
    hdr_cells = [
        c for c in grid.cells
        if c.c0 >= stub_end_c and c.r0 <= leaf_row and c.r1 >= header_end_r
    ]
    if not hdr_cells:
        # Fallback to elementary columns if header cells weren't merged
        return [
            (c, c + 1, grid.x_lines[c], grid.x_lines[c + 1])
            for c in range(stub_end_c, len(grid.x_lines) - 1)
        ]
    hdr_cells.sort(key=lambda c: c.c0)
    return [(c.c0, c.c1, c.bbox[0], c.bbox[2]) for c in hdr_cells]


def _get_logical_rows(grid: Grid, header_end_r: int, stub_end_c: int) -> List[Tuple[int, int, int, int]]:
    """Returns sorted non-overlapping (r0, r1, y0, y1) for each body row in the left stub."""
    right_edge_cells = [
        c for c in grid.cells
        if c.r0 >= header_end_r and c.c1 == stub_end_c and c.c0 < stub_end_c
    ]
    body_stub_cells = right_edge_cells or [
        c for c in grid.cells
        if c.r0 >= header_end_r and c.c0 == 0 and c.c1 <= stub_end_c
    ]
    if not body_stub_cells:
        return [
            (r, r + 1, grid.y_lines[r], grid.y_lines[r + 1])
            for r in range(header_end_r, len(grid.y_lines) - 1)
        ]
    r0s = sorted({c.r0 for c in body_stub_cells})
    max_r1 = max((c.r1 for c in body_stub_cells), default=len(grid.y_lines) - 1)
    max_r1 = min(max_r1, len(grid.y_lines) - 1)
    rows: List[Tuple[int, int, int, int]] = []
    for idx, r0 in enumerate(r0s):
        r1 = r0s[idx + 1] if idx + 1 < len(r0s) else max_r1
        if r1 <= r0:
            r1 = min(r0 + 1, len(grid.y_lines) - 1)
        rows.append((r0, r1, grid.y_lines[r0], grid.y_lines[r1]))
    return rows


def _render_tagged_header(img: Image.Image, grid: Grid, header_end_y: int, cols: Sequence[Tuple[int, int, int, int]]) -> Image.Image:
    ty0 = grid.table_bbox[1]
    sx0 = cols[0][2]
    sx1 = cols[-1][3]
    hdr_crop = img.crop((sx0, ty0, sx1, header_end_y)).convert("RGB")
    strip_h = 28
    canvas = Image.new("RGB", (hdr_crop.width, hdr_crop.height + strip_h), (255, 255, 255))
    canvas.paste(hdr_crop, (0, strip_h))
    draw = ImageDraw.Draw(canvas)
    font = _load_font(16)
    for idx, (_, _, x0, x1) in enumerate(cols, start=1):
        cx = ((x0 + x1) // 2) - sx0
        draw.text((max(2, cx - 12), 4), f"C{idx}", fill=(220, 38, 38), font=font)
    return canvas


def _render_tagged_stub(img: Image.Image, grid: Grid, stub_end_x: int, rows: Sequence[Tuple[int, int, int, int]]) -> Image.Image:
    tx0 = grid.table_bbox[0]
    sy0 = rows[0][2]
    sy1 = rows[-1][3]
    stub_crop = img.crop((tx0, sy0, stub_end_x, sy1)).convert("RGB")
    strip_w = 54
    canvas = Image.new("RGB", (stub_crop.width + strip_w, stub_crop.height), (255, 255, 255))
    canvas.paste(stub_crop, (strip_w, 0))
    draw = ImageDraw.Draw(canvas)
    font = _load_font(16)
    for idx, (_, _, y0, y1) in enumerate(rows, start=1):
        cy = ((y0 + y1) // 2) - sy0
        draw.text((6, max(2, cy - 8)), f"R{idx}", fill=(37, 99, 235), font=font)
    return canvas


def read_column_period_keys(
    img: Image.Image,
    grid: Grid,
    header_end_y: int,
    cols: Sequence[Tuple[int, int, int, int]],
    *,
    header_end_r: Optional[int] = None,
    fiscal_start_month: int = 4,
    model: Optional[str] = None,
) -> List[str]:
    eff_end_r = header_end_r
    if eff_end_r is None:
        eff_end_r = next((i for i, y in enumerate(grid.y_lines) if y >= header_end_y), 1)
    return read_column_period_keys_multiband(
        img,
        grid,
        max(1, eff_end_r),
        header_end_y,
        cols,
        fiscal_start_month=fiscal_start_month,
        model=model,
        timeout=_META_OCR_TIMEOUT,
    )


def read_stub_rows(
    img: Image.Image,
    grid: Grid,
    stub_end_x: int,
    rows: Sequence[Tuple[int, int, int, int]],
    *,
    model: Optional[str] = None,
) -> List[Tuple[str, str]]:
    tagged = _render_tagged_stub(img, grid, stub_end_x, rows)
    prompt = (
        f"请逐行读取图像中左侧标记为 R1 至 R{len(rows)} 的行头名称。\n"
        "label 逐字转录名称（不要遗漏型号/排量/打切/L/O日期）；"
        "row_role 按层级判断为 total（全表总计）、subtotal（系列合计）或 leaf（具体明细行）。\n"
        '请严格返回 JSON 对象：`{"rows": [{"row_tag": "R1", "label": "NVMC 合计", "row_role": "total"}]}`。'
    )
    out = call_vlm_json(tagged, prompt, _StubOut, model=model, max_tokens=8192, timeout=_META_OCR_TIMEOUT)
    by_tag = {item.row_tag.upper(): item for item in out.rows}
    res: List[Tuple[str, str]] = []
    for idx in range(1, len(rows) + 1):
        tag = f"R{idx}"
        item = by_tag.get(tag)
        res.append((item.label.strip() if item else tag, item.row_role if item else "leaf"))
    return res


def _compose_chunk_image(
    img: Image.Image,
    grid: Grid,
    header_end_y: int,
    stub_end_x: int,
    row_slice: Sequence[Tuple[int, int, int, int]],
    col_slice: Sequence[Tuple[int, int, int, int]],
    row_tags: Sequence[str],
    col_tags: Sequence[str],
) -> Image.Image:
    ty0 = grid.table_bbox[1]
    tx0 = grid.table_bbox[0]
    cx0, cx1 = col_slice[0][2], col_slice[-1][3]
    cy0, cy1 = row_slice[0][2], row_slice[-1][3]

    hdr_img = img.crop((cx0, ty0, cx1, header_end_y)).convert("RGB")
    stub_img = img.crop((tx0, cy0, stub_end_x, cy1)).convert("RGB")
    data_img = img.crop((cx0, cy0, cx1, cy1)).convert("RGB")

    pad_top, pad_left, div = 26, 52, 2
    cw = pad_left + stub_img.width + div + data_img.width
    ch = pad_top + hdr_img.height + div + data_img.height
    canvas = Image.new("RGB", (cw, ch), (255, 255, 255))

    ox = pad_left + stub_img.width + div
    oy = pad_top + hdr_img.height + div
    canvas.paste(img.crop((tx0, ty0, stub_end_x, header_end_y)).convert("RGB"), (pad_left, pad_top))
    canvas.paste(hdr_img, (ox, pad_top))
    canvas.paste(stub_img, (pad_left, oy))
    canvas.paste(data_img, (ox, oy))

    draw = ImageDraw.Draw(canvas)
    draw.rectangle([0, pad_top + hdr_img.height, cw, oy - 1], fill=(100, 100, 100))
    draw.rectangle([pad_left + stub_img.width, 0, ox - 1, ch], fill=(100, 100, 100))
    # Highlight outer boundaries between adjacent logical columns/rows so multi-cell chunks never drift across sub-columns
    if len(col_slice) > 1:
        for _, _, _, x1 in col_slice[:-1]:
            bx = ox + (x1 - cx0)
            draw.line([(bx, pad_top), (bx, ch)], fill=(220, 38, 38), width=3)
    if len(row_slice) > 1:
        for _, _, _, y1 in row_slice[:-1]:
            by = oy + (y1 - cy0)
            draw.line([(pad_left, by), (cw, by)], fill=(37, 99, 235), width=3)
    font = _load_font(15)
    for tag, (_, _, x0, x1) in zip(col_tags, col_slice):
        draw.text((ox + ((x0 + x1) // 2 - cx0) - 10, 4), tag, fill=(220, 38, 38), font=font)
    for tag, (_, _, y0, y1) in zip(row_tags, row_slice):
        draw.text((6, oy + ((y0 + y1) // 2 - cy0) - 8), tag, fill=(37, 99, 235), font=font)
    if max(canvas.width, canvas.height) < 1600:
        canvas = canvas.resize((int(canvas.width * 1.5), int(canvas.height * 1.5)), Image.Resampling.LANCZOS)
    return canvas


def _build_slots_prompt(slots: Sequence[CellSlot], row_tags: Sequence[str], col_tags: Sequence[str]) -> str:
    slot_desc = "\n".join(
        f"- `{s.slot_id}` ({s.label}): 位置={s.position_hint}，单位={s.unit or '无'}，符号={s.sign_rule}"
        + (f"，格式要求={s.format_hint}" if s.format_hint else "")
        for s in slots
    )
    all_keys = ", ".join(f'"{s.slot_id}"' for s in slots)
    return (
        "请逐格转录图像数据区中每个交叉单元格（行标签 × 列标签）的数字或状态。\n"
        f"行范围: {', '.join(row_tags)}；列范围: {', '.join(col_tags)}。\n"
        f"每个单元格内部包含以下指标槽位：\n{slot_desc}\n\n"
        "转录规则：\n"
        "1. 必须逐字保留 `▲`（如 `▲208`）、`±0`、`%`、`#DIV/0!`、`#N/A`。\n"
        "2. 严格按每个单元格内部子列/子格位置对应槽位（特别注意区分左列、中列与右列，切勿串格或漏掉右列指标）。\n"
        f"3. 必须完整输出全部 {len(slots)} 个槽位键（{all_keys}），空白槽位请显式填 `\"\"`（空字符串），严禁省略键名；模糊无法辨认填 `\"[模糊不可辨认]\"`；严禁推测或补全。\n"
        "4. 返回 JSON：`{\"cells\": [{\"row_tag\": \"R1\", \"col_tag\": \"C1\", \"slots\": {\"slot_id\": \"原文\"}}]}`。"
    )


def dry_run_profile(
    pdf_path: Path,
    profile: ReportProfile,
    out_dir: Path,
    *,
    page: int = 1,
    offline: bool = False,
) -> Dict[str, Any]:
    """Extracts 2 representative cells with zoomed PNGs for human Dry-Run Spot Check."""
    out_dir.mkdir(parents=True, exist_ok=True)
    img = render_pdf_page(pdf_path, page, dpi=300)
    regions = detect_table_regions(img, min_area_ratio=0.008)
    grid = detect_grid(img, roi_bbox=regions[0] if regions else None, deskew=True)
    header_end_r, header_end_y, stub_end_c, stub_end_x = infer_header_and_stub_boundaries(grid)
    cols = _get_logical_columns(grid, header_end_r, stub_end_c)
    rows = _get_logical_rows(grid, header_end_r, stub_end_c)

    pick_rows = [0, min(1, len(rows) - 1)]
    pick_cols = [0, min(1, len(cols) - 1)]

    sample_results: List[Dict[str, Any]] = []
    for idx, (ri, ci) in enumerate(zip(pick_rows, pick_cols), start=1):
        r_slice = [rows[ri]]
        c_slice = [cols[ci]]
        r_tag = f"R{ri + 1}"
        c_tag = f"C{ci + 1}"
        cell_img = _compose_chunk_image(img, grid, header_end_y, stub_end_x, r_slice, c_slice, [r_tag], [c_tag])
        # Zoom 2x for crisp human/VLM inspection
        zoomed = cell_img.resize((cell_img.width * 2, cell_img.height * 2), Image.Resampling.LANCZOS)
        png_path = out_dir / f"dry_run_cell_{idx}_{r_tag}_{c_tag}.png"
        zoomed.save(png_path, format="PNG")

        parsed_slots: Dict[str, Any] = {}
        if not offline and profile.cell_slots:
            prompt = _build_slots_prompt(profile.cell_slots, [r_tag], [c_tag])
            out = call_vlm_json(zoomed, prompt, _ChunkExtractOut)
            raw_map = (out.cells[0].slots if out.cells else {})
            for sl in profile.cell_slots:
                parsed_slots[sl.slot_id] = parse_cell_value(raw_map.get(sl.slot_id, ""), sign_rule=sl.sign_rule).model_dump()

        sample_results.append(
            {
                "sample_id": idx,
                "row_tag": r_tag,
                "col_tag": c_tag,
                "slice_png": str(png_path),
                "slots": parsed_slots,
            }
        )

    return {
        "status": "ok",
        "profile_id": profile.profile_id,
        "offline": offline,
        "samples": sample_results,
        "note": "请用自然语言向用户报出上述样本格子的解析值并附切片图，确认无误后再调用 save-profile --confirmed。",
    }


def _grids_isomorphic(base: Grid, cand: Grid) -> bool:
    if not base.x_lines or not cand.x_lines:
        return False
    return abs(len(base.x_lines) - len(cand.x_lines)) <= 2 and len(cand.y_lines) >= 4


def extract_snapshot(
    pdf_path: Path,
    profile: ReportProfile,
    *,
    role: str,
    period: str,
    revision: str,
    workspace: Optional[str] = None,
) -> PeriodSnapshot:
    """Runs multi-page grid-chunked VLM extraction to build a PeriodSnapshot."""
    page_count = get_pdf_page_count(pdf_path)
    sha = sha256_file(pdf_path)

    base_grid: Optional[Grid] = None
    inherited_period_keys: List[str] = []
    pages_processed: List[int] = []
    pages_skipped: List[int] = []
    facts: List[SnapshotFact] = []

    for pg in range(1, page_count + 1):
        img = render_pdf_page(pdf_path, pg, dpi=300)
        regions = detect_table_regions(img, min_area_ratio=0.008)
        if not regions:
            pages_skipped.append(pg)
            continue
        grid = detect_grid(img, roi_bbox=regions[0], deskew=True)
        if base_grid is None:
            base_grid = grid
        elif not _grids_isomorphic(base_grid, grid):
            pages_skipped.append(pg)
            continue

        pages_processed.append(pg)
        header_end_r, header_end_y, stub_end_c, stub_end_x = infer_header_and_stub_boundaries(grid)
        cols = _get_logical_columns(grid, header_end_r, stub_end_c)
        rows = _get_logical_rows(grid, header_end_r, stub_end_c)

        if pg == 1 or not inherited_period_keys or len(cols) != len(inherited_period_keys):
            period_keys = read_column_period_keys(
                img,
                grid,
                header_end_y,
                cols,
                header_end_r=header_end_r,
                fiscal_start_month=profile.fiscal_year_start_month,
            )
            if pg == 1:
                inherited_period_keys = period_keys
        else:
            period_keys = inherited_period_keys

        stub_rows = read_stub_rows(img, grid, stub_end_x, rows)

        # Build extraction tasks: prefer physical 1x1 exploded sub-box montage when profile declares sub_grid_span
        use_exploded = bool(rows and cols and has_sub_box_layout(profile, grid, rows[0], cols[0]))
        slot_ids = [s.slot_id for s in profile.cell_slots]
        w, h = img.size

        if use_exploded:
            img_hi = render_pdf_page(pdf_path, pg, dpi=450)
            cell_tasks: List[Tuple[int, int, Tuple[int, int, int, int], Tuple[int, int, int, int]]] = []
            blank_cells: Dict[Tuple[int, int], bool] = {}
            for r_idx, r_t in enumerate(rows):
                for c_idx, c_t in enumerate(cols):
                    if is_cell_visually_blank(img, (c_t[2], r_t[2], c_t[3], r_t[3])):
                        blank_cells[(r_idx, c_idx)] = True
                    else:
                        cell_tasks.append((r_idx, c_idx, r_t, c_t))

            def _run_exploded_cell(task):
                r_idx, c_idx, r_t, c_t = task
                r_tag, c_tag = f"R{r_idx + 1}", f"C{c_idx + 1}"
                if has_sub_box_layout(profile, grid, r_t, c_t):
                    m_img = compose_exploded_sub_box_image(img_hi, grid, r_t, c_t, profile, zoom=2.0)
                    prompt = build_exploded_slots_prompt(profile.cell_slots, r_tag, c_tag)
                else:
                    m_img = _compose_chunk_image(img, grid, header_end_y, stub_end_x, [r_t], [c_t], [r_tag], [c_tag])
                    prompt = _build_slots_prompt(profile.cell_slots, [r_tag], [c_tag])
                validator = make_slots_completeness_validator([(r_tag, c_tag)], slot_ids)
                return call_vlm_json(m_img, prompt, _ChunkExtractOut, timeout=_SPOT_CELL_TIMEOUT, post_validator=validator)

            def _report_exploded_progress(done: int, total: int, page_num: int = pg) -> None:
                if done == 1 or done == total or done % 10 == 0:
                    print(
                        f"⏳ [structured-report] 表格提取进度 (第{page_num}页): {done}/{total}",
                        file=sys.stderr,
                        flush=True,
                    )

            exp_results = run_concurrent_tasks(
                cell_tasks,
                _run_exploded_cell,
                max_concurrency=profile.max_concurrency,
                on_progress=_report_exploded_progress,
            )
            by_rc: Dict[Tuple[int, int], Tuple[Optional[_ChunkExtractOut], Optional[Exception]]] = {
                (r_idx, c_idx): (out, err) for (r_idx, c_idx, _, _), out, err in exp_results
            }
            for r_idx, (_, _, y0, y1) in enumerate(rows):
                r_tag = f"R{r_idx + 1}"
                row_label, row_role = stub_rows[r_idx]
                for c_idx, (_, _, x0, x1) in enumerate(cols):
                    c_tag = f"C{c_idx + 1}"
                    p_key = period_keys[c_idx]
                    nb = (round(x0 / w, 6), round(y0 / h, 6), round(x1 / w, 6), round(y1 / h, 6))
                    if blank_cells.get((r_idx, c_idx)):
                        for sl in profile.cell_slots:
                            facts.append(
                                SnapshotFact(
                                    row_path=row_label,
                                    row_role=row_role,
                                    period_key=p_key,
                                    slot_id=sl.slot_id,
                                    cell=CellValue(state="blank", value=None, raw_text=""),
                                    page=pg,
                                    grid_ref=f"{r_tag}:{c_tag}",
                                    norm_bbox=nb,
                                )
                            )
                        continue
                    out, err = by_rc.get((r_idx, c_idx), (None, None))
                    raw_slots: Dict[str, str] = {}
                    if out is not None:
                        for item in out.cells:
                            if item.row_tag.upper() == r_tag and item.col_tag.upper() == c_tag:
                                raw_slots = item.slots
                                break
                        if not raw_slots and out.cells:
                            raw_slots = out.cells[0].slots
                    for sl in profile.cell_slots:
                        if err is not None:
                            cv = CellValue(state="illegible", raw_text="[OCR请求失败]")
                        else:
                            cv = parse_cell_value(raw_slots.get(sl.slot_id, ""), sign_rule=sl.sign_rule)
                        facts.append(
                            SnapshotFact(
                                row_path=row_label,
                                row_role=row_role,
                                period_key=p_key,
                                slot_id=sl.slot_id,
                                cell=cv,
                                page=pg,
                                grid_ref=f"{r_tag}:{c_tag}",
                                norm_bbox=nb,
                            )
                        )
            continue

        # Standard chunk tasks for flat / non-sub-box profiles
        tasks: List[Tuple[int, int, List[Tuple[int, int, int, int]], List[Tuple[int, int, int, int]]]] = []
        r_step = max(1, profile.ocr_chunk_rows)
        c_step = max(1, profile.ocr_chunk_cols)
        for rs in range(0, len(rows), r_step):
            for cs in range(0, len(cols), c_step):
                tasks.append((rs, cs, rows[rs : rs + r_step], cols[cs : cs + c_step]))

        def _run_chunk(task):
            rs, cs, r_sl, c_sl = task
            r_tags = [f"R{rs + i + 1}" for i in range(len(r_sl))]
            c_tags = [f"C{cs + j + 1}" for j in range(len(c_sl))]
            c_img = _compose_chunk_image(img, grid, header_end_y, stub_end_x, r_sl, c_sl, r_tags, c_tags)
            prompt = _build_slots_prompt(profile.cell_slots, r_tags, c_tags)
            expected_pairs = [(rt, ct) for rt in r_tags for ct in c_tags]
            validator = make_slots_completeness_validator(expected_pairs, slot_ids)
            return call_vlm_json(c_img, prompt, _ChunkExtractOut, post_validator=validator)

        def _report_extract_progress(done: int, total: int, page_num: int = pg) -> None:
            if done == 1 or done == total or done % 3 == 0:
                print(
                    f"⏳ [structured-report] 表格提取进度 (第{page_num}页): {done}/{total}",
                    file=sys.stderr,
                    flush=True,
                )

        results = run_concurrent_tasks(
            tasks,
            _run_chunk,
            max_concurrency=profile.max_concurrency,
            on_progress=_report_extract_progress,
        )
        slot_by_id = {s.slot_id: s for s in profile.cell_slots}

        for (rs, cs, r_sl, c_sl), out, err in results:
            cell_map: Dict[Tuple[str, str], Dict[str, str]] = {}
            if out is not None:
                for item in out.cells:
                    cell_map[(item.row_tag.upper(), item.col_tag.upper())] = item.slots

            for i, (_, _, y0, y1) in enumerate(r_sl):
                r_idx = rs + i
                r_tag = f"R{r_idx + 1}"
                row_label, row_role = stub_rows[r_idx]
                for j, (_, _, x0, x1) in enumerate(c_sl):
                    c_idx = cs + j
                    c_tag = f"C{c_idx + 1}"
                    p_key = period_keys[c_idx]
                    raw_slots = cell_map.get((r_tag, c_tag), {})
                    nb = (round(x0 / w, 6), round(y0 / h, 6), round(x1 / w, 6), round(y1 / h, 6))
                    for sl in profile.cell_slots:
                        if err is not None:
                            cv = CellValue(state="illegible", raw_text="[OCR请求失败]")
                        else:
                            cv = parse_cell_value(raw_slots.get(sl.slot_id, ""), sign_rule=sl.sign_rule)
                        facts.append(
                            SnapshotFact(
                                row_path=row_label,
                                row_role=row_role,
                                period_key=p_key,
                                slot_id=sl.slot_id,
                                cell=cv,
                                page=pg,
                                grid_ref=f"{r_tag}:{c_tag}",
                                norm_bbox=nb,
                            )
                        )

    return PeriodSnapshot(
        snapshot_id=f"{profile.profile_id}__{period}__{revision}",
        profile_id=profile.profile_id,
        period=period,
        revision=revision,
        role=role,  # type: ignore[arg-type]
        source_file=pdf_path.name,
        sha256=sha,
        pages_processed=pages_processed,
        pages_skipped=pages_skipped,
        facts=facts,
    )


_SLOT_ALIAS_MAP = {
    "orders": "order",
    "remaining_order": "rem_order",
    "remaining_orders": "rem_order",
    "remainingorder": "rem_order",
    "remainingorders": "rem_order",
    "rem_orders": "rem_order",
    "remaining_order_months": "rem_order_months",
    "inv": "inventory",
    "stock": "inventory",
    "inventory_months": "inv_months",
    "prod": "production",
    "sale": "sales",
}


def resolve_slot_filter(
    slot_filter: Optional[str],
    cell_slots: Sequence[CellSlot],
) -> Tuple[set[str], List[str]]:
    """Resolves user-provided slot filter tokens to canonical slot_ids with common alias/plural fallback.

    Returns (matched_slot_ids, unknown_tokens). When slot_filter is empty, matched_slot_ids is empty (meaning all slots).
    """
    raw_tokens = [tok.strip() for tok in re.split(r"[,，、;；]+", slot_filter or "") if tok.strip()]
    if not raw_tokens:
        return set(), []

    norm_id_to_slot = {_norm_match_text(s.slot_id): s.slot_id for s in cell_slots}
    norm_label_to_slot = {_norm_match_text(s.label): s.slot_id for s in cell_slots if s.label}

    matched: set[str] = set()
    unknown: List[str] = []
    for tok in raw_tokens:
        nk = _norm_match_text(tok)
        canonical = norm_id_to_slot.get(nk) or norm_label_to_slot.get(nk)
        if canonical is None:
            alias_target = _SLOT_ALIAS_MAP.get(nk)
            if alias_target:
                canonical = norm_id_to_slot.get(_norm_match_text(alias_target))
        if canonical is None and nk.endswith("s") and len(nk) > 2:
            canonical = norm_id_to_slot.get(nk[:-1])
        if canonical is None and not nk.endswith("s"):
            canonical = norm_id_to_slot.get(nk + "s")
        if canonical is not None:
            matched.add(canonical)
        else:
            unknown.append(tok)
    return matched, unknown


def extract_targeted_cells(
    pdf_path: Path,
    profile: ReportProfile,
    *,
    row_filter: Optional[str] = None,
    period_filter: Optional[str] = None,
    slot_filter: Optional[str] = None,
    out_dir: Optional[Path] = None,
    quiet: bool = False,
    use_cache: bool = True,
) -> Dict[str, Any]:
    """Targeted 450 DPI exploded VLM extraction with disk caching for stub/header/cells."""
    page_count = get_pdf_page_count(pdf_path)
    row_kws = [_norm_match_text(tok) for tok in re.split(r"[,，、;；]+", row_filter or "") if tok.strip()]
    period_kws = [_norm_match_text(tok) for tok in re.split(r"[,，、;；]+", period_filter or "") if tok.strip()]
    resolved_slot_ids, unknown_slots = resolve_slot_filter(slot_filter, profile.cell_slots)
    has_slot_filter = bool(slot_filter and slot_filter.strip())
    label_map = {s.slot_id: s.label for s in profile.cell_slots}
    slot_ids = [s.slot_id for s in profile.cell_slots]

    base_grid: Optional[Grid] = None
    inherited_period_keys: List[str] = []
    available_rows: List[str] = []
    available_periods: List[str] = []
    column_annotations: List[Dict[str, Any]] = []
    matched_facts: List[Dict[str, Any]] = []
    slice_pngs: List[str] = []
    cache_hits = {"page_meta": 0, "cells": 0}
    cache: Optional[SpotExtractionCache] = None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        if use_cache:
            cache = SpotExtractionCache.for_pdf(out_dir, pdf_sha256=sha256_file(pdf_path), profile=profile)

    for pg in range(1, page_count + 1):
        img = render_pdf_page(pdf_path, pg, dpi=300)
        regions = detect_table_regions(img, min_area_ratio=0.008)
        if not regions:
            continue
        grid = detect_grid(img, roi_bbox=regions[0], deskew=True)
        if base_grid is None:
            base_grid = grid
        elif not _grids_isomorphic(base_grid, grid):
            continue

        header_end_r, header_end_y, stub_end_c, stub_end_x = infer_header_and_stub_boundaries(grid)
        cols = _get_logical_columns(grid, header_end_r, stub_end_c)
        rows = _get_logical_rows(grid, header_end_r, stub_end_c)

        cached_pkeys: Optional[List[str]] = None
        cached_srows: Optional[List[Tuple[str, str]]] = None
        if cache is not None:
            cached_pkeys, cached_srows = cache.get_page_meta(pg, expected_cols=len(cols), expected_rows=len(rows))

        if cached_pkeys is not None:
            period_keys = cached_pkeys
            cache_hits["page_meta"] += 1
            if pg == 1:
                inherited_period_keys = period_keys
        elif pg == 1 or not inherited_period_keys or len(cols) != len(inherited_period_keys):
            period_keys = read_column_period_keys(
                img,
                grid,
                header_end_y,
                cols,
                header_end_r=header_end_r,
                fiscal_start_month=profile.fiscal_year_start_month,
            )
            if pg == 1:
                inherited_period_keys = period_keys
            if cache is not None:
                cache.set_page_meta(pg, period_keys=period_keys)
        else:
            period_keys = inherited_period_keys

        if cached_srows is not None:
            stub_rows = cached_srows
            cache_hits["page_meta"] += 1
        else:
            stub_rows = read_stub_rows(img, grid, stub_end_x, rows)
            if cache is not None:
                cache.set_page_meta(pg, stub_rows=stub_rows)

        cached_ann = cache.get_column_annotations(pg) if cache is not None else None
        if cached_ann is not None:
            page_ann = cached_ann
            cache_hits["page_meta"] += 1
        else:
            try:
                page_ann = read_column_annotations_multiband(
                    img, grid, header_end_r, cols, period_keys, timeout=_META_OCR_TIMEOUT
                )
            except Exception:
                page_ann = []
            if cache is not None:
                cache.set_page_meta(pg, column_annotations=page_ann)
        for ann in page_ann:
            if ann not in column_annotations:
                column_annotations.append(ann)

        for rlbl, _ in stub_rows:
            if rlbl not in available_rows:
                available_rows.append(rlbl)
        for pk in period_keys:
            if pk not in available_periods:
                available_periods.append(pk)

        sel_rows = [
            ri for ri, (rlbl, _) in enumerate(stub_rows)
            if not row_kws or any(rkw in _norm_match_text(rlbl) for rkw in row_kws)
        ]
        sel_cols = [
            ci for ci, pk in enumerate(period_keys)
            if not period_kws or any(pkw in _norm_match_text(pk) for pkw in period_kws)
        ]
        if not sel_rows or not sel_cols:
            continue

        use_exploded = bool(rows and cols and has_sub_box_layout(profile, grid, rows[sel_rows[0]], cols[sel_cols[0]]))

        if use_exploded:
            all_tasks: List[Tuple[List[int], List[int]]] = [([ri], [ci]) for ri in sel_rows for ci in sel_cols]
        else:
            r_step = max(1, min(2, profile.ocr_chunk_rows))
            c_step = max(1, min(2, profile.ocr_chunk_cols))
            all_tasks = []
            for rs in range(0, len(sel_rows), r_step):
                for cs in range(0, len(sel_cols), c_step):
                    all_tasks.append((sel_rows[rs : rs + r_step], sel_cols[cs : cs + c_step]))

        # Partition tasks into cache hits vs live VLM misses before paying 450 DPI render cost
        cached_results: List[Tuple[Tuple[List[int], List[int]], Optional[Tuple[_ChunkExtractOut, Optional[str]]], Optional[Exception]]] = []
        miss_tasks: List[Tuple[List[int], List[int]]] = []
        for task in all_tasks:
            r_idxs, c_idxs = task
            if cache is not None and len(r_idxs) == 1 and len(c_idxs) == 1:
                r_tag = f"R{r_idxs[0] + 1}"
                c_tag = f"C{c_idxs[0] + 1}"
                hit_slots = cache.get_cell(pg, r_tag, c_tag)
                if hit_slots is not None:
                    cache_hits["cells"] += 1
                    existing_png = (out_dir / f"p{pg}_{r_tag}_{c_tag}_exploded.png") if out_dir is not None else None
                    spath = str(existing_png) if (existing_png and existing_png.is_file()) else None
                    cached_results.append(
                        (task, (_ChunkExtractOut(cells=[_CellSlotsOut(row_tag=r_tag, col_tag=c_tag, slots=hit_slots)]), spath), None)
                    )
                    continue
            miss_tasks.append(task)

        img_hi = render_pdf_page(pdf_path, pg, dpi=450) if (use_exploded and miss_tasks) else None

        def _run_spot(task):
            r_idxs, c_idxs = task
            r_sl = [rows[ri] for ri in r_idxs]
            c_sl = [cols[ci] for ci in c_idxs]
            r_tags = [f"R{ri + 1}" for ri in r_idxs]
            c_tags = [f"C{ci + 1}" for ci in c_idxs]
            saved_path = None
            if use_exploded and img_hi is not None and len(r_idxs) == 1 and len(c_idxs) == 1:
                r_t, c_t = r_sl[0], c_sl[0]
                if is_cell_visually_blank(img, (c_t[2], r_t[2], c_t[3], r_t[3])):
                    empty_slots = {sid: "" for sid in slot_ids}
                    return _ChunkExtractOut(cells=[_CellSlotsOut(row_tag=r_tags[0], col_tag=c_tags[0], slots=empty_slots)]), None
                zoomed = compose_exploded_sub_box_image(img_hi, grid, r_t, c_t, profile, zoom=2.0)
                if out_dir is not None:
                    saved_path = out_dir / f"p{pg}_{r_tags[0]}_{c_tags[0]}_exploded.png"
                    zoomed.save(saved_path, format="PNG")
                prompt = build_exploded_slots_prompt(profile.cell_slots, r_tags[0], c_tags[0])
                validator = make_slots_completeness_validator([(r_tags[0], c_tags[0])], slot_ids)
                return call_vlm_json(
                    zoomed, prompt, _ChunkExtractOut, timeout=_SPOT_CELL_TIMEOUT, post_validator=validator
                ), (str(saved_path) if saved_path else None)

            c_img = _compose_chunk_image(img, grid, header_end_y, stub_end_x, r_sl, c_sl, r_tags, c_tags)
            zoomed = c_img.resize((c_img.width * 2, c_img.height * 2), Image.Resampling.LANCZOS)
            if out_dir is not None:
                saved_path = out_dir / f"p{pg}_{'_'.join(r_tags)}_{'_'.join(c_tags)}.png"
                zoomed.save(saved_path, format="PNG")
            prompt = _build_slots_prompt(profile.cell_slots, r_tags, c_tags)
            expected_pairs = [(rt, ct) for rt in r_tags for ct in c_tags]
            validator = make_slots_completeness_validator(expected_pairs, slot_ids)
            return call_vlm_json(
                zoomed, prompt, _ChunkExtractOut, timeout=_SPOT_CELL_TIMEOUT, post_validator=validator
            ), (str(saved_path) if saved_path else None)

        def _report_spot_progress(done: int, total: int, page_num: int = pg) -> None:
            if not quiet and (done == 1 or done == total or done % 3 == 0):
                print(
                    f"⏳ [structured-report] 局部提取进度 (第{page_num}页): {done}/{total}",
                    file=sys.stderr,
                    flush=True,
                )

        live_results = (
            run_concurrent_tasks(
                miss_tasks,
                _run_spot,
                max_concurrency=profile.max_concurrency,
                on_progress=_report_spot_progress,
            )
            if miss_tasks
            else []
        )
        # Persist successful live cell extractions to cache
        if cache is not None:
            for (r_idxs, c_idxs), res_pair, err in live_results:
                if err is None and res_pair is not None and res_pair[0] is not None:
                    for item in res_pair[0].cells:
                        cache.set_cell(pg, item.row_tag, item.col_tag, item.slots)
            cache.flush()

        for (r_idxs, c_idxs), res_pair, err in (cached_results + live_results):
            out, spath = res_pair if res_pair is not None else (None, None)
            if spath:
                slice_pngs.append(spath)
            cell_map: Dict[Tuple[str, str], Dict[str, str]] = {}
            if out is not None:
                for item in out.cells:
                    cell_map[(item.row_tag.upper(), item.col_tag.upper())] = item.slots
            for ri in r_idxs:
                r_tag = f"R{ri + 1}"
                row_label, row_role = stub_rows[ri]
                for ci in c_idxs:
                    c_tag = f"C{ci + 1}"
                    p_key = period_keys[ci]
                    raw_slots = cell_map.get((r_tag, c_tag), {})
                    for sl in profile.cell_slots:
                        if has_slot_filter and sl.slot_id not in resolved_slot_ids:
                            continue
                        if err is not None:
                            cv = CellValue(state="illegible", raw_text="[OCR请求失败]")
                        else:
                            cv = parse_cell_value(raw_slots.get(sl.slot_id, ""), sign_rule=sl.sign_rule)
                        matched_facts.append(
                            {
                                "row_path": row_label,
                                "row_role": row_role,
                                "period_key": p_key,
                                "slot_id": sl.slot_id,
                                "label": label_map.get(sl.slot_id, sl.slot_id),
                                "state": cv.state,
                                "value": cv.value,
                                "raw_text": cv.raw_text,
                                "grid_ref": f"{r_tag}:{c_tag}",
                            }
                        )

    if cache is not None:
        cache.flush()

    slot_order = {s.slot_id: idx for idx, s in enumerate(profile.cell_slots)}
    row_order = {rp: idx for idx, rp in enumerate(available_rows)}
    period_order = {pk: idx for idx, pk in enumerate(available_periods)}
    matched_facts.sort(
        key=lambda item: (
            row_order.get(item["row_path"], 9999),
            period_order.get(item["period_key"], 9999),
            slot_order.get(item["slot_id"], 9999),
        )
    )
    payload: Dict[str, Any] = {
        "status": "ok",
        "mode": "targeted",
        "profile_id": profile.profile_id,
        "domain_name": profile.domain_name,
        "domain_notes": profile.domain_notes,
        "row_filter": row_filter,
        "period_filter": period_filter,
        "slot_filter": slot_filter,
        "matched_count": len(matched_facts),
        "cache_hits": cache_hits,
        "available_row_paths": available_rows,
        "available_period_keys": available_periods,
        "column_annotations": column_annotations,
        "slice_pngs": slice_pngs,
        "facts": matched_facts,
    }
    if unknown_slots:
        payload["unknown_slots"] = unknown_slots
        payload["valid_slot_ids"] = slot_ids
    return payload

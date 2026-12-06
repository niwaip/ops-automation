"""Geometry-driven multi-band rendering and structured OCR for auxiliary/summary regions.

Handles wide horizontal summary banners (quarterly/half-year/KPI overview strips sitting
outside the main data matrix) without any domain-specific hardcoding:
1. Detects internal full-height vertical dividers purely from ink projection geometry.
2. Splits panels into a crisp multi-band card sheet (<= max_panels_per_band per row) at
   450 DPI so every panel stays well under VLM max_dim with zero horizontal squishing.
3. Extracts each panel into a domain-agnostic structured schema (title, columns, rows)
   with completeness validation and disk caching keyed by (pdf_sha256, page).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw
from pydantic import BaseModel, Field

from .anchors import decompose_page_anchors, infer_header_and_stub_boundaries
from .extract import _get_logical_columns
from .grid import detect_grid, detect_table_regions
from .header_ocr import (
    detect_full_width_header_start_row,
    read_column_annotations_multiband,
    read_column_period_keys_multiband,
)
from .pdf_render import render_pdf_page, sha256_file
from .preview import _load_font, crop_norm_box
from .vlm_client import call_vlm_json

SUMMARY_CACHE_VERSION = 3
_SUMMARY_VLM_TIMEOUT = float(os.environ.get("REPORT_VLM_SUMMARY_TIMEOUT", "45.0"))


class SummaryRow(BaseModel):
    row_label: str = ""
    values: Dict[str, str] = Field(default_factory=dict)


class SummaryPanelOut(BaseModel):
    panel_tag: str
    title: str = ""
    columns: List[str] = Field(default_factory=list)
    rows: List[SummaryRow] = Field(default_factory=list)


class SummaryRegionOut(BaseModel):
    panels: List[SummaryPanelOut] = Field(default_factory=list)


def detect_summary_panels(crop: Image.Image) -> List[Tuple[int, int]]:
    """Detects side-by-side boxed panels inside a horizontal summary strip via ink projection."""
    w, h = crop.size
    if w <= 0 or h <= 0:
        return []
    arr = np.asarray(crop.convert("L"))
    dark = arr < 185

    row_ratio = dark.mean(axis=1)
    ys = np.where(row_ratio > 0.45)[0]
    by0, by1 = (int(ys[0]), int(ys[-1])) if len(ys) >= 2 and (ys[-1] - ys[0]) >= max(16, int(h * 0.4)) else (0, h - 1)
    inner = dark[by0 : by1 + 1, :]
    col_ratio = inner.mean(axis=0)
    xs = np.where(col_ratio > 0.65)[0]

    clusters: List[List[int]] = []
    for x in xs:
        xi = int(x)
        if not clusters or xi - clusters[-1][-1] > 8:
            clusters.append([xi])
        else:
            clusters[-1].append(xi)

    dividers = [int(round(float(np.mean(c)))) for c in clusters]
    min_panel_w = max(24, int((by1 - by0 + 1) * 0.45))
    panels: List[Tuple[int, int]] = []
    if len(dividers) >= 2:
        for i in range(len(dividers) - 1):
            x0, x1 = dividers[i], dividers[i + 1]
            if x1 - x0 >= min_panel_w:
                panels.append((max(0, x0 - 2), min(w, x1 + 2)))
    if not panels:
        panels = [(0, w)]
    return panels


def render_summary_multiband(
    crop: Image.Image,
    *,
    max_panels_per_band: int = 3,
    zoom: float = 1.6,
) -> Tuple[Image.Image, int]:
    """Splits a wide summary banner into labeled multi-band cards with crisp typography."""
    panels = detect_summary_panels(crop)
    n_panels = len(panels)
    if n_panels <= 1:
        scale = max(1.0, float(zoom))
        zw = max(1, int(round(crop.width * scale)))
        zh = max(1, int(round(crop.height * scale)))
        zoomed = crop.convert("RGB").resize((zw, zh), Image.Resampling.LANCZOS)
        strip_h = 34
        canvas = Image.new("RGB", (zw + 16, zh + strip_h + 16), (255, 255, 255))
        canvas.paste(zoomed, (8, strip_h + 8))
        draw = ImageDraw.Draw(canvas)
        font = _load_font(20)
        draw.rectangle([8, 4, zw + 8, strip_h + 4], fill=(254, 242, 242), outline=(220, 38, 38), width=2)
        draw.text((16, 8), "S1", fill=(185, 28, 28), font=font)
        return canvas, 1

    scale = max(1.0, float(zoom))
    step = max(1, int(max_panels_per_band))
    strip_h = 34
    card_gap_x = 14
    band_gap_y = 18
    font = _load_font(20)
    rgb = crop.convert("RGB")
    h = rgb.height

    card_imgs: List[Image.Image] = []
    for idx, (x0, x1) in enumerate(panels, start=1):
        sub = rgb.crop((x0, 0, x1, h))
        zw = max(1, int(round(sub.width * scale)))
        zh = max(1, int(round(sub.height * scale)))
        zoomed = sub.resize((zw, zh), Image.Resampling.LANCZOS)
        card = Image.new("RGB", (zw + 4, zh + strip_h + 4), (255, 255, 255))
        card.paste(zoomed, (2, strip_h + 2))
        draw = ImageDraw.Draw(card)
        draw.rectangle([2, 2, zw + 2, strip_h], fill=(254, 242, 242), outline=(220, 38, 38), width=2)
        draw.text((max(8, zw // 2 - 14), 6), f"S{idx}", fill=(185, 28, 28), font=font)
        draw.rectangle([2, strip_h, zw + 2, zh + strip_h + 2], outline=(220, 38, 38), width=2)
        card_imgs.append(card)

    rows_imgs: List[Image.Image] = []
    for start in range(0, len(card_imgs), step):
        row_cards = card_imgs[start : start + step]
        rw = sum(c.width for c in row_cards) + card_gap_x * max(0, len(row_cards) - 1)
        rh = max(c.height for c in row_cards)
        row_canvas = Image.new("RGB", (rw, rh), (248, 250, 252))
        x_cur = 0
        for c in row_cards:
            row_canvas.paste(c, (x_cur, 0))
            x_cur += c.width + card_gap_x
        rows_imgs.append(row_canvas)

    canvas_w = max(r.width for r in rows_imgs) + 16
    canvas_h = sum(r.height for r in rows_imgs) + band_gap_y * max(0, len(rows_imgs) - 1) + 16
    canvas = Image.new("RGB", (canvas_w, canvas_h), (248, 250, 252))
    y_cur = 8
    for r in rows_imgs:
        canvas.paste(r, (8, y_cur))
        y_cur += r.height + band_gap_y
    return canvas, n_panels


def extract_summary_regions(
    pdf_path: Path,
    *,
    page: int = 1,
    out_dir: Optional[Path] = None,
    use_cache: bool = True,
    model: Optional[str] = None,
) -> Dict[str, Any]:
    """Extracts all auxiliary summary regions (kind=='summary') on a page into structured JSON."""
    sha = sha256_file(pdf_path)
    cache_path: Optional[Path] = None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        cache_path = out_dir / f"summary_cache_{sha[:12]}_p{page}.json"
        if use_cache and cache_path.is_file():
            try:
                cached = json.loads(cache_path.read_text(encoding="utf-8"))
                if (
                    isinstance(cached, dict)
                    and cached.get("cache_version") == SUMMARY_CACHE_VERSION
                    and cached.get("pdf_sha256") == sha
                    and cached.get("page") == page
                ):
                    cached["cache_hit"] = True
                    return cached
            except Exception:
                pass

    img300 = render_pdf_page(pdf_path, page, dpi=300)
    regions = detect_table_regions(img300, min_area_ratio=0.008)
    grid = detect_grid(img300, roi_bbox=regions[0] if regions else None, deskew=True)
    _, anchors = decompose_page_anchors(img300, page=page, main_grid=grid)
    summary_anchors = [a for a in anchors if a.kind == "summary"]

    column_annotations: List[Dict[str, Any]] = []
    try:
        if grid.x_lines and grid.y_lines:
            header_end_r, header_end_y, stub_end_c, _ = infer_header_and_stub_boundaries(grid)
            cols = _get_logical_columns(grid, header_end_r, stub_end_c)
            if cols and detect_full_width_header_start_row(grid, header_end_r, cols) > 0:
                pkeys = read_column_period_keys_multiband(
                    img300, grid, header_end_r, header_end_y, cols, model=model, timeout=_SUMMARY_VLM_TIMEOUT
                )
                column_annotations = read_column_annotations_multiband(
                    img300, grid, header_end_r, cols, pkeys, model=model, timeout=_SUMMARY_VLM_TIMEOUT
                )
    except Exception:
        column_annotations = []

    if not summary_anchors:
        payload_empty: Dict[str, Any] = {
            "status": "ok",
            "pdf": str(pdf_path),
            "pdf_sha256": sha,
            "page": page,
            "cache_version": SUMMARY_CACHE_VERSION,
            "cache_hit": False,
            "regions_count": 0,
            "summary_regions": [],
            "column_annotations": column_annotations,
        }
        if cache_path is not None:
            tmp_path = cache_path.with_suffix(".json.tmp")
            tmp_path.write_text(json.dumps(payload_empty, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp_path, cache_path)
        return payload_empty

    img450 = render_pdf_page(pdf_path, page, dpi=450)
    extracted_regions: List[Dict[str, Any]] = []

    for anchor in summary_anchors:
        crop_hi = crop_norm_box(img450, anchor.bbox)
        multiband_img, n_panels = render_summary_multiband(crop_hi)
        slice_path: Optional[str] = None
        if out_dir is not None:
            sp = out_dir / f"page_{page}_{anchor.region_id}_multiband.png"
            multiband_img.save(sp, format="PNG")
            slice_path = str(sp)

        expected_tags = [f"S{i}" for i in range(1, n_panels + 1)]
        prompt = (
            f"图像包含 {n_panels} 个独立的汇总卡片，每个卡片顶部红框标有唯一编号 S1 至 S{n_panels}。\n"
            f"请严格逐一转录全部 {n_panels} 个卡片（必须正好输出 S1 至 S{n_panels}，严禁漏卡、合并或串卡）：\n"
            "- title：该卡片左上角或顶部的标题/周期名称（逐字转录）。\n"
            "- columns：该卡片第一行中除标题外的所有指标列名列表（按从左到右顺序逐字转录）。\n"
            "- rows：该卡片下方的每一行数据；每行包含 row_label（该行最左侧行名）和 values（字典，键为 columns 中的列名，值为该单元格的精确原文，保留逗号、百分号或负号）。\n"
            '请严格返回 JSON 对象：`{"panels": [{"panel_tag": "S1", "title": "...", "columns": ["..."], "rows": [{"row_label": "...", "values": {"...": "..."}}]}]}`。'
        )

        def _validate_panels(parsed: SummaryRegionOut) -> Optional[str]:
            got = {p.panel_tag.upper(): p for p in parsed.panels}
            missing = [t for t in expected_tags if t not in got or not got[t].rows]
            if missing:
                return f"缺少卡片或卡片行数据为空: {', '.join(missing[:8])}"
            return None

        out = call_vlm_json(
            multiband_img,
            prompt,
            SummaryRegionOut,
            model=model,
            max_tokens=8192,
            timeout=_SUMMARY_VLM_TIMEOUT,
            post_validator=_validate_panels,
        )
        by_tag = {p.panel_tag.upper(): p for p in out.panels}
        ordered_panels = [
            by_tag[t].model_dump() if t in by_tag else {"panel_tag": t, "title": "", "columns": [], "rows": []}
            for t in expected_tags
        ]
        extracted_regions.append(
            {
                "region_id": anchor.region_id,
                "title": anchor.title,
                "bbox": list(anchor.bbox),
                "panel_count": n_panels,
                "slice_png": slice_path,
                "panels": ordered_panels,
            }
        )

    payload: Dict[str, Any] = {
        "status": "ok",
        "pdf": str(pdf_path),
        "pdf_sha256": sha,
        "page": page,
        "cache_version": SUMMARY_CACHE_VERSION,
        "cache_hit": False,
        "regions_count": len(extracted_regions),
        "summary_regions": extracted_regions,
        "column_annotations": column_annotations,
    }
    if cache_path is not None:
        tmp_path = cache_path.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_path, cache_path)
    return payload

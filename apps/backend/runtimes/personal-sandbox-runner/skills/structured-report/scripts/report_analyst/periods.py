"""Merged-header year inheritance and canonical period key normalization."""
from __future__ import annotations

import re
from typing import Dict, List, Optional, Sequence, Tuple

from .models import GridCell


def _expand_year(y_str: str) -> int:
    y = int(y_str)
    return 2000 + y if y < 100 else y


def extract_year_from_text(text: str) -> Optional[int]:
    if not text:
        return None
    m4 = re.search(r"(20\d{2})\s*年?", text)
    if m4:
        return int(m4.group(1))
    m2 = re.search(r"(?<!\d)(\d{2})\s*年", text)
    if m2:
        return 2000 + int(m2.group(1))
    return None


def normalize_period_key(
    raw_label: str,
    *,
    inherited_year: Optional[int] = None,
    fiscal_start_month: int = 4,
) -> str:
    """Converts a raw column header into an unambiguous Canonical Period Key."""
    s = re.sub(r"\s+", "", str(raw_label or "")).strip()
    if not s:
        return ""

    # 1. Fiscal year: e.g. 24年4月-25年3月(财年), FY24, 2024财年
    m_fy_range = re.search(r"(\d{2,4})年\d{1,2}月[-—~至](\d{2,4})年\d{1,2}月.*财年", s)
    if m_fy_range:
        return f"FY{_expand_year(m_fy_range.group(1))}"
    m_fy = re.search(r"(?:FY|财年)\s*(\d{2,4})|(\d{2,4})年?财年", s, re.I)
    if m_fy:
        yr = m_fy.group(1) or m_fy.group(2)
        return f"FY{_expand_year(yr)}"

    # 2. Calendar year / full year: e.g. 24年1月-12月(自然年), 23年全年
    m_cy_range = re.search(r"(\d{2,4})年1月[-—~至](?:\d{2,4}年)?12月", s)
    if m_cy_range or "自然年" in s or "全年" in s:
        yr = extract_year_from_text(s) or inherited_year
        if yr:
            return f"{yr}-CY"

    # 3. Half year: e.g. 24年1月-24年6月, 24年上半年
    m_h1 = re.search(r"(\d{2,4})年1月[-—~至](?:\d{2,4}年)?6月", s)
    if m_h1:
        return f"{_expand_year(m_h1.group(1))}-H1"
    m_h2 = re.search(r"(\d{2,4})年7月[-—~至](?:\d{2,4}年)?12月", s)
    if m_h2:
        return f"{_expand_year(m_h2.group(1))}-H2"
    if "上半年" in s:
        yr = extract_year_from_text(s) or inherited_year
        if yr:
            return f"{yr}-H1"
    if "下半年" in s:
        yr = extract_year_from_text(s) or inherited_year
        if yr:
            return f"{yr}-H2"

    # 4. Quarter: e.g. 24年Q1, 2024Q2
    m_q = re.search(r"(?:(\d{2,4})\s*年?\s*)?Q([1-4])", s, re.I)
    if m_q:
        yr = _expand_year(m_q.group(1)) if m_q.group(1) else inherited_year
        if yr:
            return f"{yr}-Q{m_q.group(2)}"

    # 5. Explicit YYYYMM or YYYY-MM
    m_ym = re.fullmatch(r"(20\d{2})[-_/]?([01]?\d)", s)
    if m_ym:
        mo = int(m_ym.group(2))
        if 1 <= mo <= 12:
            return f"{int(m_ym.group(1))}-{mo:02d}"

    # 6. Year + Month: e.g. 2025年1月, 24年3月
    m_cn_ym = re.search(r"(\d{2,4})年(\d{1,2})月", s)
    if m_cn_ym:
        yr = _expand_year(m_cn_ym.group(1))
        mo = int(m_cn_ym.group(2))
        if 1 <= mo <= 12:
            return f"{yr}-{mo:02d}"

    # 7. Bare month: e.g. 3月 (inherits year from spanning header or fiscal roll)
    m_mo = re.fullmatch(r"(\d{1,2})月", s)
    if m_mo:
        mo = int(m_mo.group(1))
        if 1 <= mo <= 12:
            if inherited_year is not None:
                return f"{inherited_year}-{mo:02d}"
            return f"M{mo:02d}"

    return s


def resolve_column_period_keys(
    header_cells: Sequence[GridCell],
    cell_texts: Dict[Tuple[int, int], str],
    *,
    fiscal_start_month: int = 4,
) -> Dict[int, str]:
    """Builds canonical period keys per elementary column index using spanning parent headers."""
    if not header_cells:
        return {}
    max_r = max(c.r1 for c in header_cells)
    leaf_cells = [c for c in header_cells if c.r1 == max_r]
    parent_cells = [c for c in header_cells if c.r1 < max_r]

    col_keys: Dict[int, str] = {}
    for leaf in sorted(leaf_cells, key=lambda c: c.c0):
        raw = cell_texts.get((leaf.r0, leaf.c0), "").strip()
        if not raw:
            continue
        # Find nearest covering ancestor with a year
        inherited_year: Optional[int] = None
        ancestors = sorted(
            [p for p in parent_cells if p.c0 <= leaf.c0 and p.c1 >= leaf.c1],
            key=lambda p: p.r0,
            reverse=True,
        )
        for anc in ancestors:
            yr = extract_year_from_text(cell_texts.get((anc.r0, anc.c0), ""))
            if yr is not None:
                inherited_year = yr
                break
        key = normalize_period_key(
            raw,
            inherited_year=inherited_year,
            fiscal_start_month=fiscal_start_month,
        )
        if key:
            for c_idx in range(leaf.c0, leaf.c1):
                col_keys[c_idx] = key
    return col_keys

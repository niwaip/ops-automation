"""Lightweight, tolerance-aware numeric grounding check for structured report answers.

Only activates when structured report fact receipts exist in execution_evidence, and
checks significant integer claims against actual extracted fact values plus semantically
plausible derived values (same-slot cross-row sums/diffs, same-row cross-period sums/diffs,
and same-cell core metric sums/diffs). Avoids false flags on normal calculated KPIs while
catching wholesale fabrication after truncation or context compaction.
"""
from __future__ import annotations

import json
import math
import re
from collections import defaultdict
from typing import Any, Dict, Iterable, List, Sequence, Set, Tuple

NOTICE_HEADER = "【数值溯源核查提醒】"

# Exclude code blocks, dates, periods, model-displacement specs, percentages, and paths/URLs
_CODE_BLOCK_RE = re.compile(r"```[\s\S]*?```")
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_URL_OR_PATH_RE = re.compile(r"(?:https?://\S+|(?:/[\w.\-]+){2,})")
_DATE_RE = re.compile(
    r"(?:\b\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?|\b\d{2}/\d{1,2}/\d{1,2}\b|\b\d{4}年\b)"
)
_PERCENT_RE = re.compile(r"[+\-▲]?\s*\d[\d,]*(?:\.\d+)?\s*%")
_SPEC_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:L|T|kg|mm|cm|km|kW|Wh|kWh|dpi|DPI|KB|MB|GB|ms|s|月|天|年|日)\b",
    re.IGNORECASE,
)
_CANDIDATE_INT_RE = re.compile(
    r"(?<![A-Za-z0-9_.])([+\-▲]?\d{1,3}(?:,\d{3})+|[+\-▲]?\d{3,})(?![A-Za-z0-9_.])"
)
_FACT_RAW_NUM_RE = re.compile(r"[+\-▲]?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)")
_CORE_FLOW_SLOTS = frozenset({"production", "order", "sales", "inventory", "rem_order"})


def _extract_receipt_text(item: Any) -> str:
    if isinstance(item, dict):
        return str(item.get("data") or item.get("text_representation") or "")
    data = getattr(item, "data", None)
    if isinstance(data, (dict, list)):
        try:
            return json.dumps(data, ensure_ascii=False)
        except Exception:
            pass
    if isinstance(data, str) and data.strip():
        return data
    if hasattr(item, "render_text"):
        return str(item.render_text() or "")
    return str(data or "")


def _parse_structured_facts(execution_evidence: Sequence[Any]) -> Tuple[List[Dict[str, Any]], Set[float]]:
    """Extracts structured report `facts` entries and direct numeric values from those facts only."""
    all_facts: List[Dict[str, Any]] = []
    direct_nums: Set[float] = set()

    for item in execution_evidence or ():
        txt = _extract_receipt_text(item).strip()
        if not txt or '"facts"' not in txt:
            continue
        start = txt.find("{")
        end = txt.rfind("}")
        if start < 0 or end <= start:
            continue
        try:
            obj = json.loads(txt[start : end + 1])
        except Exception:
            continue
        facts = obj.get("facts") if isinstance(obj, dict) else None
        if not isinstance(facts, list) or not facts:
            continue
        for f in facts:
            if not isinstance(f, dict):
                continue
            if "slot_id" not in f or ("value" not in f and "raw_text" not in f):
                continue
            all_facts.append(f)
            v = f.get("value")
            if isinstance(v, (int, float)) and math.isfinite(v):
                direct_nums.add(abs(float(v)))
            raw_t = str(f.get("raw_text") or "")
            if raw_t:
                for m in _FACT_RAW_NUM_RE.finditer(raw_t):
                    try:
                        rv = abs(float(m.group(1).replace(",", "")))
                        if math.isfinite(rv):
                            direct_nums.add(rv)
                    except ValueError:
                        continue

    return all_facts, direct_nums


def _add_group_derivations(values: List[float], derived: Set[float]) -> None:
    if len(values) < 2:
        return
    s_val = sum(values)
    derived.add(abs(s_val))
    derived.add(abs(sum(abs(x) for x in values)))
    derived.add(abs(s_val / len(values)))
    capped = values[:20]
    for i in range(len(capped)):
        for j in range(i + 1, len(capped)):
            derived.add(abs(capped[i] + capped[j]))
            derived.add(abs(capped[i] - capped[j]))


def _build_derived_numbers(facts: Sequence[Dict[str, Any]]) -> Set[float]:
    """Builds semantically plausible derived numbers without exploding the number line."""
    derived: Set[float] = set()
    by_period_slot: Dict[Tuple[str, str], List[float]] = defaultdict(list)
    by_row_slot: Dict[Tuple[str, str], List[float]] = defaultdict(list)
    by_row_period_core: Dict[Tuple[str, str], List[float]] = defaultdict(list)

    for f in facts:
        v = f.get("value")
        if not isinstance(v, (int, float)) or not math.isfinite(v):
            continue
        fv = float(v)
        rp = str(f.get("row_path") or "")
        pk = str(f.get("period_key") or "")
        sid = str(f.get("slot_id") or "")
        if pk and sid:
            by_period_slot[(pk, sid)].append(fv)
        if rp and sid:
            by_row_slot[(rp, sid)].append(fv)
        if rp and pk and sid in _CORE_FLOW_SLOTS:
            by_row_period_core[(rp, pk)].append(fv)

    for group in (*by_period_slot.values(), *by_row_slot.values(), *by_row_period_core.values()):
        _add_group_derivations(group, derived)

    return derived


def _is_number_grounded(val: float, direct_nums: Iterable[float], derived_nums: Iterable[float]) -> bool:
    """Checks whether `val` matches any direct fact value or semantically derived calculation."""
    for base in direct_nums:
        if abs(val - base) <= 1.0:
            return True
    for drv in derived_nums:
        if abs(val - drv) <= 2.0:
            return True
    return False


def _extract_claimed_large_integers(text: str) -> List[Tuple[str, float]]:
    """Extracts unique significant integer claims (|n| >= 100) while skipping dates, years, specs, and percentages."""
    cleaned = _CODE_BLOCK_RE.sub(" ", text or "")
    cleaned = _INLINE_CODE_RE.sub(" ", cleaned)
    cleaned = _URL_OR_PATH_RE.sub(" ", cleaned)
    cleaned = _DATE_RE.sub(" ", cleaned)
    cleaned = _PERCENT_RE.sub(" ", cleaned)
    cleaned = _SPEC_RE.sub(" ", cleaned)

    results: List[Tuple[str, float]] = []
    seen_vals: Set[int] = set()
    for m in _CANDIDATE_INT_RE.finditer(cleaned):
        raw = m.group(1)
        digits = raw.lstrip("+-▲").replace(",", "")
        try:
            iv = int(digits)
        except ValueError:
            continue
        if iv < 100:
            continue
        # Skip plain calendar years (1990..2035) when not comma-formatted
        if "," not in raw and 1990 <= iv <= 2035:
            continue
        if iv in seen_vals:
            continue
        seen_vals.add(iv)
        results.append((raw, float(iv)))
    return results


def audit_numeric_grounding(
    final_text: str,
    execution_evidence: Sequence[Any],
    *,
    min_claims: int = 3,
    min_ungrounded: int = 3,
    ratio_threshold: float = 0.45,
) -> Tuple[str, Dict[str, Any]]:
    """Checks significant integer claims in final_text against structured report receipts.

    Intentionally tolerant of derived sums, differences, averages, percentages, and rounding.
    Only appends a non-destructive audit warning when a large fraction of claimed integers
    cannot be traced back to evidence or plausible derivations.
    """
    text = final_text or ""
    if not text.strip() or NOTICE_HEADER in text:
        return text, {"checked": False, "flagged": False, "reason": "skipped_empty_or_already_annotated"}

    facts, direct_nums = _parse_structured_facts(execution_evidence)
    if not facts or not direct_nums:
        return text, {"checked": False, "flagged": False, "reason": "no_structured_report_facts"}

    claims = _extract_claimed_large_integers(text)
    if len(claims) < min_claims:
        return text, {
            "checked": True,
            "flagged": False,
            "claims_count": len(claims),
            "ungrounded_count": 0,
            "ungrounded_ratio": 0.0,
        }

    derived_nums = _build_derived_numbers(facts)
    ungrounded: List[str] = []
    for raw, val in claims:
        if not _is_number_grounded(val, direct_nums, derived_nums):
            ungrounded.append(raw)

    ungrounded_count = len(ungrounded)
    ratio = round(ungrounded_count / len(claims), 4)
    flagged = (
        (ungrounded_count >= min_ungrounded and ratio >= ratio_threshold)
        or (ungrounded_count >= 5 and ratio >= 0.35)
    )

    meta: Dict[str, Any] = {
        "checked": True,
        "flagged": flagged,
        "claims_count": len(claims),
        "ungrounded_count": ungrounded_count,
        "ungrounded_ratio": ratio,
        "sample_ungrounded": ungrounded[:6],
    }

    if not flagged:
        return text, meta

    samples = "、".join(ungrounded[:6])
    notice = (
        f"\n\n---\n⚠️ **{NOTICE_HEADER}**：检测到回答中有 {ungrounded_count}/{len(claims)} 个主要数值"
        f"（如：{samples}）未在本次报表提取回执或常规汇总/差值计算中找到直接出处。"
        "若前序查询曾触发输出截断或上下文折叠，建议缩小行名/槽位范围重新提取核对后再采信。"
    )
    return text.rstrip() + notice, meta

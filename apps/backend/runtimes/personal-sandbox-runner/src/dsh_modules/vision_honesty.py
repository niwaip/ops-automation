"""Objective visual transcription prompt framing and bidirectional anti-hallucination honesty gate."""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

ILLEGIBLE_MARKER = "[模糊不可辨认]"
BLANK_MARKER = "[空白]"
BLOCKED_HALLUCINATION_LINE = "[已拦截越界领域幻觉：违反计量单位或边界约束]"

_DAYS_IN_MONTH = {
    1: 31,
    2: 29,
    3: 31,
    4: 30,
    5: 31,
    6: 30,
    7: 31,
    8: 31,
    9: 30,
    10: 31,
    11: 30,
    12: 31,
}

_FALSE_COMPLETENESS_RE = re.compile(
    r'(?:内容完整清晰|完全清晰|全部清晰可读|所有数据均清晰完整|100%\s*清晰)'
)

_SPECULATIVE_IMPUTATION_RE = re.compile(
    r'(?:自动补全|先验补齐|按先验|按常规推算|按比例推算|推算填充|补齐缺失|空白处(?:估算|推测|假定|按)|估算为|推测为|假定为)'
)

_NEGATION_CONTEXT_RE = re.compile(
    r'(?:不包含|不含|不存在|无此类|未提供|切勿|严禁|禁止|未出现|没有.*(?:单价|金额|毛利率|成本)|已拦截)'
)


def build_neutral_vision_prompt(
    user_prompt: str,
    *,
    pdf_page_meta: str = "",
    cropped: bool = False,
    domain_profile: Any = None,
    zone_recipe: Any = None,
) -> str:
    """Wraps a visual prompt with strict anti-speculation and illegible-marking instructions."""
    core_request = (user_prompt or "").strip() or (
        "请详细分析并解读这张图片/扫描件的内容，识别并提取图中的所有关键文字（OCR）、表格数据、条款与主体信息，给出清晰准确的中文说明。"
    )
    rules = [
        "【客观视觉转录准则（强制执行）】",
        f"1. 仅逐字逐格转录图像中真实可见的文字、表头、单位与数字；若任何文字或单元格数字过小、模糊或被遮挡，必须如实填写 `{ILLEGIBLE_MARKER}`。",
        "2. 严禁顺着提问中给出的示例词、假设规格、猜测货币单位或规律去脑补、补全或改写图中并不存在的内容。",
        "3. 若表中不存在单价、金额、毛利率或未来预测日期，绝对禁止自行推算或扩展虚构表格。",
    ]
    if cropped:
        rules.append("4. 当前图像包含局部放大区域及锚定的表头/左侧行名参考带，请严格按分隔线对齐行列关系输出。")

    if domain_profile is not None:
        vr = getattr(domain_profile, "validation_rules", None)
        allowed_units = getattr(vr, "allowed_units", ()) if vr else ()
        forbidden_units = getattr(vr, "forbidden_units", ()) if vr else ()
        forbidden_concepts = getattr(vr, "forbidden_concepts", ()) if vr else ()
        next_idx = 5 if cropped else 4
        if allowed_units:
            rules.append(f"{next_idx}. 合法计量单位范围：{', '.join(allowed_units)}；禁止输出超出单位范围的指标。")
            next_idx += 1
        forbidden_all = list(dict.fromkeys([*forbidden_units, *forbidden_concepts]))
        if forbidden_all:
            rules.append(f"{next_idx}. 领域红线禁区：禁止凭空生成 {', '.join(forbidden_all)} 等原件不存在的越界指标。")
            next_idx += 1
        if getattr(vr, "forbid_blank_cell_imputation", True):
            rules.append(
                f"{next_idx}. 空白与模糊格处理：若参考行名/列名在图中对应格为空白，保留 `{BLANK_MARKER}` 或留空；若字迹模糊，严格填写 `{ILLEGIBLE_MARKER}`，绝不允许用领域词典中的先验名称自动脑补数值。"
            )
        if zone_recipe is not None:
            exp_cols = list(getattr(zone_recipe, "expected_columns", ()) or ())
            exp_rows = list(getattr(zone_recipe, "expected_rows", ()) or ())
            is_matrix_zone = bool(
                getattr(zone_recipe, "header_box", None) or getattr(zone_recipe, "stub_box", None)
            )
            dims = (getattr(domain_profile, "dimensions", None) or {}) if domain_profile is not None else {}
            if is_matrix_zone:
                # Fallback: when a persisted profile predates per-zone alignment hints,
                # anchor the extraction to the confirmed domain column headers / row labels
                # so the vision model cannot invent its own period axis (anti column-drift).
                if not exp_cols:
                    exp_cols = [str(c).strip() for c in (dims.get("column_headers") or []) if str(c).strip()]
                if not exp_rows:
                    raw_rows = [str(r).strip() for r in (dims.get("row_labels") or []) if str(r).strip()]
                    if not raw_rows:
                        def _flatten_hierarchy(nodes: Any, acc: List[str]) -> None:
                            for n in nodes or []:
                                if isinstance(n, dict):
                                    lab = str(n.get("label") or "").strip()
                                    if lab and not (lab.startswith("【") and lab.endswith("】")) and lab not in acc:
                                        acc.append(lab)
                                    _flatten_hierarchy(n.get("children"), acc)
                                elif isinstance(n, str) and n.strip():
                                    s_lab = n.strip()
                                    if not (s_lab.startswith("【") and s_lab.endswith("】")) and s_lab not in acc:
                                        acc.append(s_lab)

                        _flatten_hierarchy(dims.get("row_hierarchy"), raw_rows)
                    exp_rows = raw_rows
            exp_rows = [r for r in exp_rows if not (r.startswith("【") and r.endswith("】"))]
            if exp_cols or exp_rows:
                hint_parts = []
                if exp_rows:
                    hint_parts.append("参考行名(仅用于核对拼写，不可脑补缺失值): " + ", ".join(exp_rows[:24]))
                if exp_cols:
                    hint_parts.append("参考列名(仅用于核对对齐，不可脑补缺失列): " + ", ".join(exp_cols[:12]))
                rules.append("   " + "；".join(hint_parts))

    prefix = ""
    if pdf_page_meta:
        prefix = pdf_page_meta + "\n只分析本次实际提供的页面或区域，不推测其他页面。\n"
    return f"{prefix}" + "\n".join(rules) + f"\n\n【识别任务】:\n{core_request}"


def find_invalid_calendar_dates(text: str) -> List[str]:
    """Detects impossible calendar month/day strings (e.g. 6/31, 2月30日) without matching version numbers."""
    if not text:
        return []
    found: List[str] = []
    seen = set()
    pattern = re.compile(
        r'(?<!\d)(?P<cm>1[0-2]|[1-9])月(?P<cd>[1-3]\d|[1-9])日'
        r'|(?<![\d./])(?P<sm>1[0-2]|[1-9])/(?P<sd>[1-3]\d)(?![\d/])'
    )
    for m in pattern.finditer(text):
        month = int(m.group("cm") or m.group("sm"))
        day = int(m.group("cd") or m.group("sd"))
        if day > _DAYS_IN_MONTH[month]:
            token = m.group(0)
            if token not in seen:
                seen.add(token)
                found.append(token)
    return found


def find_domain_unit_violations(text: str, domain_profile: Any) -> List[Dict[str, Any]]:
    """Detects lines violating domain unit/concept boundaries (e.g. currency/unit-price in quantity-only tables)."""
    if not text or domain_profile is None:
        return []
    vr = getattr(domain_profile, "validation_rules", None)
    if vr is None:
        return []

    literal_terms = [str(t).strip() for t in (*(vr.forbidden_units or ()), *(vr.forbidden_concepts or ())) if str(t).strip()]
    regex_patterns = [str(p).strip() for p in (vr.forbidden_unit_patterns or ()) if str(p).strip()]
    if not literal_terms and not regex_patterns:
        return []

    violations: List[Dict[str, Any]] = []
    in_honesty_footer = False
    for idx, raw_line in enumerate(text.splitlines()):
        line = raw_line.strip()
        if not line:
            continue
        if "【视觉识别清晰度与完整性说明】" in line:
            in_honesty_footer = True
            continue
        if in_honesty_footer:
            continue
        if (
            BLOCKED_HALLUCINATION_LINE in line
            or "异常领域" in line
            or "越界幻觉" in line
            or "领域计量单位越界拦截" in line
            or "先验词典脑补拦截" in line
            or "受限/模糊单元格" in line
            or "反幻觉红线" in line
        ):
            continue
        if _NEGATION_CONTEXT_RE.search(line) and not re.search(r'\|\s*[\d,.]+\s*\|', line):
            continue

        matched: List[str] = []
        for term in literal_terms:
            if len(term) == 1:
                if re.search(rf'(?:\d+(?:\.\d+)?\s*{re.escape(term)}(?![\u4e00-\u9fffA-Za-z])|{re.escape(term)}\s*\d+)', line):
                    matched.append(term)
            elif term in line:
                matched.append(term)
        for pat in regex_patterns:
            try:
                m = re.search(pat, line, re.I)
                if m:
                    matched.append(m.group(0))
            except re.error:
                continue

        if matched:
            violations.append(
                {
                    "line_index": idx,
                    "line": raw_line,
                    "matches": list(dict.fromkeys(matched)),
                }
            )
    return violations


def validate_prior_imputation(
    text: str,
    domain_profile: Any,
    *,
    raw_observations: Sequence[str] = (),
) -> List[Dict[str, Any]]:
    """Detects attempts to use prior dictionary labels to auto-fill blank or illegible cells."""
    if not text or domain_profile is None:
        return []
    vr = getattr(domain_profile, "validation_rules", None)
    if vr is not None and not getattr(vr, "forbid_blank_cell_imputation", True):
        return []

    violations: List[Dict[str, Any]] = []
    prior_labels = domain_profile.collect_prior_labels() if hasattr(domain_profile, "collect_prior_labels") else []

    for idx, raw_line in enumerate(text.splitlines()):
        line = raw_line.strip()
        if not line or "领域契约" in line or "反幻觉" in line:
            continue
        if _SPECULATIVE_IMPUTATION_RE.search(line):
            violations.append(
                {
                    "type": "speculative_imputation_cue",
                    "line_index": idx,
                    "line": raw_line,
                    "detail": "检测到按先验或规律推测/自动补全空白单元格的表述",
                }
            )

    # Cross-check raw visual observations against synthesized text:
    # if a prior label was explicitly marked illegible/blank in raw visual extraction,
    # synthesized text must NOT silently turn that label's row into clean concrete numbers without ILLEGIBLE_MARKER.
    if raw_observations and prior_labels:
        obs_joined = "\n".join(str(o) for o in raw_observations if o)
        illegible_labels: List[str] = []
        observed_labels = set()
        for label in prior_labels:
            if label in obs_joined:
                observed_labels.add(label)
            for obs_line in obs_joined.splitlines():
                if label in obs_line and (ILLEGIBLE_MARKER in obs_line or BLANK_MARKER in obs_line):
                    if label not in illegible_labels:
                        illegible_labels.append(label)

        for label in illegible_labels:
            for idx, raw_line in enumerate(text.splitlines()):
                if label in raw_line and ILLEGIBLE_MARKER not in raw_line and BLANK_MARKER not in raw_line:
                    if re.search(r'\d', raw_line) and not _NEGATION_CONTEXT_RE.search(raw_line):
                        violations.append(
                            {
                                "type": "illegible_cell_overwritten_with_digits",
                                "label": label,
                                "line_index": idx,
                                "line": raw_line,
                                "detail": f"原始视觉证据中 '{label}' 存在模糊或空白标记，禁止用先验名称填补为确定数值",
                            }
                        )

        # Also check prior labels that did NOT appear in any raw visual observation at all,
        # yet appear in synthesized text paired with numeric metrics.
        for label in prior_labels:
            if label in observed_labels:
                continue
            for idx, raw_line in enumerate(text.splitlines()):
                if label in raw_line and re.search(r'(?:\|\s*\d+|\d+\s*(?:台|辆|%))', raw_line):
                    violations.append(
                        {
                            "type": "unobserved_prior_label_with_numbers",
                            "label": label,
                            "line_index": idx,
                            "line": raw_line,
                            "detail": f"先验词典项 '{label}' 未在原始视觉提取证据中出现，禁止按词典先验生成数值",
                        }
                    )

    return violations


def validate_zone_output_against_profile(
    raw_text: str,
    domain_profile: Any,
    *,
    raw_observations: Sequence[str] = (),
) -> Tuple[str, Dict[str, Any]]:
    """Validates and sanitizes extracted zone or synthesized text against a DomainVisionProfile."""
    text = raw_text or ""
    unit_violations = find_domain_unit_violations(text, domain_profile)
    prior_violations = validate_prior_imputation(text, domain_profile, raw_observations=raw_observations)

    modified = False
    if unit_violations:
        violating_indices = {v["line_index"] for v in unit_violations}
        new_lines: List[str] = []
        for idx, line in enumerate(text.splitlines()):
            if idx in violating_indices:
                new_lines.append(BLOCKED_HALLUCINATION_LINE)
                modified = True
            else:
                new_lines.append(line)
        text = "\n".join(new_lines)

    if prior_violations:
        overwrite_indices = {
            v["line_index"]
            for v in prior_violations
            if v.get("type") in ("illegible_cell_overwritten_with_digits", "unobserved_prior_label_with_numbers")
        }
        if overwrite_indices:
            new_lines = []
            for idx, line in enumerate(text.splitlines()):
                if idx in overwrite_indices:
                    new_lines.append(f"{line} {ILLEGIBLE_MARKER} [已拦截先验词典脑补]")
                    modified = True
                else:
                    new_lines.append(line)
            text = "\n".join(new_lines)

    meta = {
        "unit_violations": unit_violations,
        "prior_imputation_violations": prior_violations,
        "has_violations": bool(unit_violations or prior_violations),
        "modified": modified,
    }
    return text, meta


def _evidence_text_and_meta(item: Any) -> Tuple[str, str, bool, Dict[str, Any]]:
    tool = ""
    is_err = False
    txt = ""
    prov: Dict[str, Any] = {}
    if isinstance(item, dict):
        prov = item.get("provenance") or {}
        tool = str(prov.get("tool") or "")
        is_err = str(item.get("status") or "").lower() == "error"
        txt = str(item.get("text_representation") or item.get("data") or "")
    else:
        prov = getattr(item, "provenance", None) or {}
        tool = str(prov.get("tool") or "")
        is_err = bool(getattr(item, "is_error", False))
        if hasattr(item, "render_text"):
            txt = str(item.render_text() or "")
        else:
            txt = str(getattr(item, "data", "") or "")
    return tool, txt, is_err, prov


def _resolve_profile_from_evidence(execution_evidence: Sequence[Any], workspace: Optional[str] = None) -> Any:
    for item in execution_evidence or ():
        _, _, _, prov = _evidence_text_and_meta(item)
        pid = prov.get("profile_id")
        if pid:
            try:
                from .domain_vision_profile import load_domain_vision_profile

                prof = load_domain_vision_profile(str(pid), workspace=workspace)
                if prof is not None:
                    return prof
            except Exception:
                pass
    return None


def audit_visual_honesty(
    final_text: str,
    execution_evidence: Sequence[Any],
    *,
    domain_profile: Any = None,
    workspace: Optional[str] = None,
) -> Tuple[str, Dict[str, Any]]:
    """Audits final answer against visual evidence and optional domain profile contract."""
    text = final_text or ""
    has_illegible = ILLEGIBLE_MARKER in text
    visual_error_count = 0
    raw_observations: List[str] = []

    for item in execution_evidence or ():
        tool, txt, is_err, _ = _evidence_text_and_meta(item)
        if tool in ("vision_inspect", "pdf_zone_extract", "multimodal_image_input"):
            if txt:
                raw_observations.append(txt)
            if ILLEGIBLE_MARKER in txt:
                has_illegible = True
            if is_err:
                visual_error_count += 1

    active_profile = domain_profile or _resolve_profile_from_evidence(execution_evidence, workspace=workspace)

    invalid_dates = find_invalid_calendar_dates(text)
    false_completeness = bool(_FALSE_COMPLETENESS_RE.search(text))
    modified = False
    notices: List[str] = []

    if (has_illegible or visual_error_count > 0) and false_completeness:
        text = _FALSE_COMPLETENESS_RE.sub("存在部分区域清晰度或读取受限", text)
        modified = True
        notices.append(
            f"- 原始扫描件存在 `{ILLEGIBLE_MARKER}` 区域或局部视觉读取失败，部分密集细节未能完全辨认，请核对标注位置。"
        )

    if invalid_dates:
        modified = True
        notices.append(
            f"- ⚠️ **异常日期核查提示**：内容中出现不存在的日历日期（{', '.join(invalid_dates)}），疑似列头识别偏差，请以原件实际日期列为准。"
        )

    domain_meta: Dict[str, Any] = {
        "unit_violations": [],
        "prior_imputation_violations": [],
        "has_violations": False,
        "modified": False,
    }
    if active_profile is not None:
        text, domain_meta = validate_zone_output_against_profile(
            text,
            active_profile,
            raw_observations=raw_observations,
        )
        if domain_meta["modified"]:
            modified = True
        if domain_meta["unit_violations"]:
            bad_terms = []
            for v in domain_meta["unit_violations"]:
                for t in v.get("matches", []):
                    # Strip leading digits so hallucinated numeric values are not echoed into the notice
                    cleaned_term = re.sub(r'^\s*[\d.,]+\s*', '', str(t)).strip() or "越界计量单位"
                    if cleaned_term not in bad_terms:
                        bad_terms.append(cleaned_term)
            notices.append(
                f"- 🛡️ **领域计量单位越界拦截**：已自动拦截违反 `{active_profile.domain_name}` 契约的越界概念/单位（{', '.join(bad_terms)}）。"
            )
            modified = True
        if domain_meta["prior_imputation_violations"]:
            notices.append(
                f"- 🛡️ **先验词典脑补拦截**：检测到尝试用词典先验名称填充空白或 `{ILLEGIBLE_MARKER}` 单元格的行为，已强制保留原始受限标记。"
            )
            modified = True

    if notices:
        if "【视觉识别清晰度与完整性说明】" not in text:
            text = text.rstrip() + "\n\n---\n**【视觉识别清晰度与完整性说明】**\n" + "\n".join(notices)
        else:
            missing_notices = [n for n in notices if n not in text]
            if missing_notices:
                text = text.rstrip() + "\n" + "\n".join(missing_notices)

    meta = {
        "has_illegible": has_illegible,
        "visual_error_count": visual_error_count,
        "false_completeness_corrected": bool((has_illegible or visual_error_count > 0) and false_completeness),
        "invalid_dates": invalid_dates,
        "unit_violations": domain_meta["unit_violations"],
        "prior_imputation_violations": domain_meta["prior_imputation_violations"],
        "modified": modified,
    }
    return text, meta

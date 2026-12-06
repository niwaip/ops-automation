"""Generic Domain Vision Profile protocol, schema validation, persistence, and PDF matching."""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

from .pdf_vision_crop import normalize_box

SUPPORTED_SCHEMA_VERSIONS = {"1.0", "1"}
_PROFILE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")


@dataclass(frozen=True)
class ZoneRecipe:
    """Normalized visual extraction zone with optional pinned header/stub anchor bands."""

    zone_id: str
    title: str
    crop_box: Tuple[float, float, float, float]
    header_box: Optional[Tuple[float, float, float, float]] = None
    stub_box: Optional[Tuple[float, float, float, float]] = None
    page: Union[int, str, Tuple[int, ...]] = 1
    prompt_instruction: str = ""
    priority: int = 1
    required: bool = True
    expected_columns: Tuple[str, ...] = ()
    expected_rows: Tuple[str, ...] = ()

    def resolve_pages(self, total_pages: int) -> List[int]:
        """Resolves zone target page spec against actual PDF page count."""
        if total_pages <= 0:
            return []
        if isinstance(self.page, str) and self.page.lower() == "all":
            return list(range(1, total_pages + 1))
        if isinstance(self.page, (tuple, list)):
            return [int(p) for p in self.page if 1 <= int(p) <= total_pages]
        p_int = int(self.page)
        return [p_int] if 1 <= p_int <= total_pages else []


@dataclass(frozen=True)
class DomainMatchRules:
    """Generic fingerprint rules used to match PDFs against a domain vision profile."""

    filename_patterns: Tuple[str, ...] = ()
    keyword_hints: Tuple[str, ...] = ()
    header_cues: Tuple[str, ...] = ()
    min_aspect_ratio: Optional[float] = None
    max_aspect_ratio: Optional[float] = None
    min_page_width: Optional[int] = None
    period_patterns: Tuple[str, ...] = ()


@dataclass(frozen=True)
class DomainValidationRules:
    """Bidirectional anti-hallucination boundaries for a domain profile."""

    allowed_units: Tuple[str, ...] = ()
    forbidden_units: Tuple[str, ...] = ()
    forbidden_unit_patterns: Tuple[str, ...] = ()
    forbidden_concepts: Tuple[str, ...] = ()
    forbid_blank_cell_imputation: bool = True
    forbid_calendar_fabrication: bool = True
    require_source_provenance: bool = True
    max_concurrency: int = 4


@dataclass(frozen=True)
class DomainVisionProfile:
    """Standardized declarative domain vision profile consumed by the multi-PDF engine."""

    schema_version: str
    profile_id: str
    domain_name: str
    zones: Tuple[ZoneRecipe, ...]
    description: str = ""
    skill_id: str = ""
    header_box: Optional[Tuple[float, float, float, float]] = None
    stub_box: Optional[Tuple[float, float, float, float]] = None
    title_box: Optional[Tuple[float, float, float, float]] = None
    match_rules: DomainMatchRules = field(default_factory=DomainMatchRules)
    dimensions: Dict[str, Any] = field(default_factory=dict)
    validation_rules: DomainValidationRules = field(default_factory=DomainValidationRules)
    metadata: Dict[str, Any] = field(default_factory=dict)
    raw: Dict[str, Any] = field(default_factory=dict)

    def collect_prior_labels(self) -> List[str]:
        """Flattens reference row/column/metric names from dimensions (alignment only, never imputation)."""
        labels: List[str] = []
        seen = set()

        def _add(val: Any) -> None:
            if isinstance(val, str):
                s = val.strip()
                if s and s not in seen:
                    seen.add(s)
                    labels.append(s)

        for key in ("row_labels", "column_headers", "sub_metrics"):
            items = self.dimensions.get(key) or []
            if isinstance(items, list):
                for it in items:
                    _add(it)

        def _walk_hierarchy(node: Any) -> None:
            if isinstance(node, str):
                _add(node)
            elif isinstance(node, dict):
                _add(node.get("label") or node.get("name") or node.get("title"))
                for sub_key in ("children", "items", "variants", "sub_metrics"):
                    sub_val = node.get(sub_key)
                    if isinstance(sub_val, list):
                        for child in sub_val:
                            _walk_hierarchy(child)
            elif isinstance(node, list):
                for child in node:
                    _walk_hierarchy(child)

        _walk_hierarchy(self.dimensions.get("row_hierarchy") or [])
        return labels


def _validate_str_list(val: Any, field_name: str, errors: List[str], *, compile_regex: bool = False) -> Tuple[str, ...]:
    if val is None:
        return ()
    if not isinstance(val, list):
        errors.append(f"{field_name} 必须是字符串数组")
        return ()
    cleaned: List[str] = []
    for idx, item in enumerate(val):
        if not isinstance(item, str) or not item.strip():
            errors.append(f"{field_name}[{idx}] 必须是非空字符串")
            continue
        s = item.strip()
        if compile_regex:
            try:
                re.compile(s)
            except re.error as exc:
                errors.append(f"{field_name}[{idx}] 正则表达式无效 ({s!r}): {exc}")
                continue
        cleaned.append(s)
    return tuple(cleaned)


def _validate_optional_box(val: Any, field_name: str, errors: List[str]) -> Optional[Tuple[float, float, float, float]]:
    if val is None:
        return None
    try:
        return normalize_box(val)
    except ValueError as exc:
        errors.append(f"{field_name}: {exc}")
        return None


def validate_domain_vision_profile(raw: Any) -> Tuple[bool, List[str]]:
    """Validates a raw dictionary against the generic Domain Vision Profile schema."""
    errors: List[str] = []
    if not isinstance(raw, dict):
        return False, ["领域知识配置必须是 JSON 对象"]

    sv = str(raw.get("schema_version") or "").strip()
    if sv not in SUPPORTED_SCHEMA_VERSIONS:
        errors.append(f"schema_version 必须是 {sorted(SUPPORTED_SCHEMA_VERSIONS)} 之一，收到 {sv!r}")

    pid = raw.get("profile_id")
    if not isinstance(pid, str) or not _PROFILE_ID_RE.match(pid.strip()):
        errors.append("profile_id 必须是非空标识符 (字母/数字/._-，最长64字符)")

    dname = raw.get("domain_name")
    if not isinstance(dname, str) or not dname.strip():
        errors.append("domain_name 必须是非空字符串")

    layout = raw.get("layout") or {}
    if not isinstance(layout, dict):
        errors.append("layout 必须是对象")
    else:
        _validate_optional_box(layout.get("header_box"), "layout.header_box", errors)
        _validate_optional_box(layout.get("stub_box"), "layout.stub_box", errors)
        _validate_optional_box(layout.get("title_box"), "layout.title_box", errors)

    zones = raw.get("zones")
    if not isinstance(zones, list) or len(zones) == 0:
        errors.append("zones 必须是非空分区配方数组")
    else:
        seen_zone_ids = set()
        for idx, z in enumerate(zones):
            prefix = f"zones[{idx}]"
            if not isinstance(z, dict):
                errors.append(f"{prefix} 必须是对象")
                continue
            zid = z.get("zone_id")
            if not isinstance(zid, str) or not zid.strip():
                errors.append(f"{prefix}.zone_id 必须是非空字符串")
            elif zid.strip() in seen_zone_ids:
                errors.append(f"{prefix}.zone_id 重复: {zid.strip()!r}")
            else:
                seen_zone_ids.add(zid.strip())

            ztitle = z.get("title")
            if not isinstance(ztitle, str) or not ztitle.strip():
                errors.append(f"{prefix}.title 必须是非空字符串")

            if z.get("crop_box") is None:
                errors.append(f"{prefix}.crop_box 为必填字段")
            else:
                _validate_optional_box(z.get("crop_box"), f"{prefix}.crop_box", errors)

            _validate_optional_box(z.get("header_box"), f"{prefix}.header_box", errors)
            _validate_optional_box(z.get("stub_box"), f"{prefix}.stub_box", errors)

            page_val = z.get("page", 1)
            if isinstance(page_val, bool):
                errors.append(f"{prefix}.page 不能为布尔值")
            elif isinstance(page_val, int):
                if page_val < 1:
                    errors.append(f"{prefix}.page 必须 >= 1")
            elif isinstance(page_val, str):
                if page_val.strip().lower() != "all":
                    errors.append(f"{prefix}.page 字符串仅支持 'all'")
            elif isinstance(page_val, list):
                if not page_val or any(isinstance(p, bool) or not isinstance(p, int) or p < 1 for p in page_val):
                    errors.append(f"{prefix}.page 数组元素必须为 >= 1 的整数")
            else:
                errors.append(f"{prefix}.page 类型无效")

            _validate_str_list(z.get("expected_columns"), f"{prefix}.expected_columns", errors)
            _validate_str_list(z.get("expected_rows"), f"{prefix}.expected_rows", errors)

    mr = raw.get("match_rules") or {}
    if not isinstance(mr, dict):
        errors.append("match_rules 必须是对象")
    else:
        _validate_str_list(mr.get("filename_patterns"), "match_rules.filename_patterns", errors, compile_regex=True)
        _validate_str_list(mr.get("keyword_hints"), "match_rules.keyword_hints", errors)
        _validate_str_list(mr.get("header_cues"), "match_rules.header_cues", errors)
        _validate_str_list(mr.get("period_patterns"), "match_rules.period_patterns", errors, compile_regex=True)
        ar = mr.get("page_aspect_ratio")
        if ar is not None:
            if not isinstance(ar, dict):
                errors.append("match_rules.page_aspect_ratio 必须是对象")
            else:
                min_ar = ar.get("min")
                max_ar = ar.get("max")
                if min_ar is not None and (isinstance(min_ar, bool) or not isinstance(min_ar, (int, float)) or min_ar <= 0):
                    errors.append("match_rules.page_aspect_ratio.min 必须 > 0")
                if max_ar is not None and (isinstance(max_ar, bool) or not isinstance(max_ar, (int, float)) or max_ar <= 0):
                    errors.append("match_rules.page_aspect_ratio.max 必须 > 0")
                if isinstance(min_ar, (int, float)) and isinstance(max_ar, (int, float)) and min_ar > max_ar:
                    errors.append("match_rules.page_aspect_ratio.min 不能大于 max")
        mpw = mr.get("min_page_width")
        if mpw is not None and (isinstance(mpw, bool) or not isinstance(mpw, int) or mpw < 0):
            errors.append("match_rules.min_page_width 必须是非负整数")

    dims = raw.get("dimensions") or {}
    if not isinstance(dims, dict):
        errors.append("dimensions 必须是对象")
    else:
        _validate_str_list(dims.get("row_labels"), "dimensions.row_labels", errors)
        _validate_str_list(dims.get("column_headers"), "dimensions.column_headers", errors)
        _validate_str_list(dims.get("sub_metrics"), "dimensions.sub_metrics", errors)
        rh = dims.get("row_hierarchy")
        if rh is not None and not isinstance(rh, list):
            errors.append("dimensions.row_hierarchy 必须是数组")

    vr = raw.get("validation_rules") or {}
    if not isinstance(vr, dict):
        errors.append("validation_rules 必须是对象")
    else:
        _validate_str_list(vr.get("allowed_units"), "validation_rules.allowed_units", errors)
        _validate_str_list(vr.get("forbidden_units"), "validation_rules.forbidden_units", errors)
        _validate_str_list(
            vr.get("forbidden_unit_patterns"),
            "validation_rules.forbidden_unit_patterns",
            errors,
            compile_regex=True,
        )
        _validate_str_list(vr.get("forbidden_concepts"), "validation_rules.forbidden_concepts", errors)
        for flag in ("forbid_blank_cell_imputation", "forbid_calendar_fabrication", "require_source_provenance"):
            if flag in vr and not isinstance(vr[flag], bool):
                errors.append(f"validation_rules.{flag} 必须是布尔值")
        mc = vr.get("max_concurrency")
        if mc is not None and (isinstance(mc, bool) or not isinstance(mc, int) or mc < 1):
            errors.append("validation_rules.max_concurrency 必须是 >= 1 的整数")

    return len(errors) == 0, errors


def parse_domain_vision_profile(raw: Dict[str, Any]) -> DomainVisionProfile:
    """Validates and parses a raw profile dict into a strongly typed DomainVisionProfile."""
    ok, errors = validate_domain_vision_profile(raw)
    if not ok:
        raise ValueError("领域视觉知识配置校验失败: " + "; ".join(errors))

    layout = raw.get("layout") or {}
    default_header = normalize_box(layout.get("header_box"))
    default_stub = normalize_box(layout.get("stub_box"))
    title_box = normalize_box(layout.get("title_box"))

    zones: List[ZoneRecipe] = []
    for z in raw.get("zones") or []:
        page_val = z.get("page", 1)
        if isinstance(page_val, list):
            resolved_page: Union[int, str, Tuple[int, ...]] = tuple(int(p) for p in page_val)
        elif isinstance(page_val, str):
            resolved_page = "all"
        else:
            resolved_page = int(page_val)
        zones.append(
            ZoneRecipe(
                zone_id=str(z["zone_id"]).strip(),
                title=str(z["title"]).strip(),
                crop_box=normalize_box(z["crop_box"]),  # type: ignore[arg-type]
                header_box=normalize_box(z.get("header_box")) if z.get("header_box") is not None else default_header,
                stub_box=normalize_box(z.get("stub_box")) if z.get("stub_box") is not None else default_stub,
                page=resolved_page,
                prompt_instruction=str(z.get("prompt_instruction") or "").strip(),
                priority=int(z.get("priority", 1)),
                required=bool(z.get("required", True)),
                expected_columns=tuple(str(c).strip() for c in (z.get("expected_columns") or []) if str(c).strip()),
                expected_rows=tuple(str(r).strip() for r in (z.get("expected_rows") or []) if str(r).strip()),
            )
        )

    mr_raw = raw.get("match_rules") or {}
    ar_raw = mr_raw.get("page_aspect_ratio") or {}
    match_rules = DomainMatchRules(
        filename_patterns=tuple(str(p).strip() for p in (mr_raw.get("filename_patterns") or []) if str(p).strip()),
        keyword_hints=tuple(str(k).strip() for k in (mr_raw.get("keyword_hints") or []) if str(k).strip()),
        header_cues=tuple(str(h).strip() for h in (mr_raw.get("header_cues") or []) if str(h).strip()),
        min_aspect_ratio=float(ar_raw["min"]) if ar_raw.get("min") is not None else None,
        max_aspect_ratio=float(ar_raw["max"]) if ar_raw.get("max") is not None else None,
        min_page_width=int(mr_raw["min_page_width"]) if mr_raw.get("min_page_width") is not None else None,
        period_patterns=tuple(str(p).strip() for p in (mr_raw.get("period_patterns") or []) if str(p).strip()),
    )

    vr_raw = raw.get("validation_rules") or {}
    validation_rules = DomainValidationRules(
        allowed_units=tuple(str(u).strip() for u in (vr_raw.get("allowed_units") or []) if str(u).strip()),
        forbidden_units=tuple(str(u).strip() for u in (vr_raw.get("forbidden_units") or []) if str(u).strip()),
        forbidden_unit_patterns=tuple(
            str(p).strip() for p in (vr_raw.get("forbidden_unit_patterns") or []) if str(p).strip()
        ),
        forbidden_concepts=tuple(str(c).strip() for c in (vr_raw.get("forbidden_concepts") or []) if str(c).strip()),
        forbid_blank_cell_imputation=bool(vr_raw.get("forbid_blank_cell_imputation", True)),
        forbid_calendar_fabrication=bool(vr_raw.get("forbid_calendar_fabrication", True)),
        require_source_provenance=bool(vr_raw.get("require_source_provenance", True)),
        max_concurrency=max(1, int(vr_raw.get("max_concurrency", 4))),
    )

    return DomainVisionProfile(
        schema_version=str(raw.get("schema_version")).strip(),
        profile_id=str(raw.get("profile_id")).strip(),
        domain_name=str(raw.get("domain_name")).strip(),
        description=str(raw.get("description") or "").strip(),
        skill_id=str(raw.get("skill_id") or "").strip(),
        header_box=default_header,
        stub_box=default_stub,
        title_box=title_box,
        zones=tuple(sorted(zones, key=lambda z: (z.priority, z.zone_id))),
        match_rules=match_rules,
        dimensions=dict(raw.get("dimensions") or {}),
        validation_rules=validation_rules,
        metadata=dict(raw.get("metadata") or {}),
        raw=dict(raw),
    )


def _get_profiles_dir(workspace: Optional[str] = None) -> Path:
    from . import config as dsh_config

    ws = workspace or getattr(dsh_config, "WORKSPACE_DIR", None) or os.environ.get("WORKSPACE") or "/workspace"
    return Path(ws).resolve() / ".dsh" / "memory" / "domain_vision_profiles"


def save_domain_vision_profile(
    profile: Union[Dict[str, Any], DomainVisionProfile],
    *,
    workspace: Optional[str] = None,
) -> Path:
    """Validates and persists a domain vision profile to workspace memory."""
    raw = profile.raw if isinstance(profile, DomainVisionProfile) else dict(profile)
    parsed = parse_domain_vision_profile(raw)
    profiles_dir = _get_profiles_dir(workspace)
    profiles_dir.mkdir(parents=True, exist_ok=True)
    dest = profiles_dir / f"{parsed.profile_id}.json"
    dest.write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")
    return dest


def load_domain_vision_profile(
    profile_id: str,
    *,
    workspace: Optional[str] = None,
) -> Optional[DomainVisionProfile]:
    """Loads a single persisted domain vision profile by ID."""
    if not profile_id or not _PROFILE_ID_RE.match(profile_id.strip()):
        return None
    p = _get_profiles_dir(workspace) / f"{profile_id.strip()}.json"
    if not p.exists():
        return None
    raw = json.loads(p.read_text(encoding="utf-8"))
    return parse_domain_vision_profile(raw)


def list_domain_vision_profiles(
    *,
    workspace: Optional[str] = None,
    skill_dirs: Optional[Sequence[Path]] = None,
) -> List[DomainVisionProfile]:
    """Discovers valid domain vision profiles from workspace memory and skill packages."""
    found: Dict[str, DomainVisionProfile] = {}

    if skill_dirs:
        for s_dir in skill_dirs:
            for candidate in (s_dir / "domain_profile.json", s_dir / "references" / "domain_profile.json"):
                if candidate.exists() and candidate.is_file():
                    try:
                        prof = parse_domain_vision_profile(json.loads(candidate.read_text(encoding="utf-8")))
                        found[prof.profile_id] = prof
                    except Exception:
                        pass

    profiles_dir = _get_profiles_dir(workspace)
    if profiles_dir.exists():
        for fp in sorted(profiles_dir.glob("*.json")):
            try:
                prof = parse_domain_vision_profile(json.loads(fp.read_text(encoding="utf-8")))
                found[prof.profile_id] = prof
            except Exception:
                pass

    return list(found.values())


def extract_period_label(
    file_name: str,
    profile: Optional[DomainVisionProfile] = None,
    header_text: str = "",
) -> str:
    """Extracts a normalized period/edition tag from filename or header cues."""
    stem = Path(file_name).stem
    sources = [stem]
    if header_text:
        sources.append(header_text)

    if profile is not None:
        for pat in profile.match_rules.period_patterns:
            for src in sources:
                m = re.search(pat, src, re.I)
                if m:
                    return (m.group(1) if m.lastindex else m.group(0)).strip()

    m_generic = re.search(r"(\d{4}[-_年]?\d{1,2}(?:月度?|[-_]\d{1,4})?|\d{1,2}月度?(?:[-_]\d{4})?)", stem)
    if m_generic:
        return m_generic.group(1).strip()
    return stem


def match_pdf_to_profile(
    pdf_path: Union[str, Path],
    profiles: Sequence[DomainVisionProfile],
    *,
    page_size: Optional[Tuple[int, int]] = None,
    probe_text: str = "",
) -> Optional[DomainVisionProfile]:
    """Matches a PDF against candidate domain vision profiles using generic fingerprint rules."""
    if not profiles:
        return None
    p = Path(pdf_path)
    fname = p.name
    stem_and_text = f"{fname}\n{probe_text or ''}".lower()

    best_score = 0
    best_profile: Optional[DomainVisionProfile] = None

    for prof in profiles:
        rules = prof.match_rules
        if page_size is not None:
            w, h = page_size
            if rules.min_page_width is not None and w < rules.min_page_width:
                continue
            if h > 0:
                ratio = w / float(h)
                if rules.min_aspect_ratio is not None and ratio < rules.min_aspect_ratio:
                    continue
                if rules.max_aspect_ratio is not None and ratio > rules.max_aspect_ratio:
                    continue

        score = 0
        for pat in rules.filename_patterns:
            if re.search(pat, fname, re.I):
                score += 10
        for kw in rules.keyword_hints:
            if kw.lower() in stem_and_text:
                score += 4
        for cue in rules.header_cues:
            if cue.lower() in (probe_text or "").lower():
                score += 6

        if score > best_score:
            best_score = score
            best_profile = prof

    return best_profile if best_score > 0 else None

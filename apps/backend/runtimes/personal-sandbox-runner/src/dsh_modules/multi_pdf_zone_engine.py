"""Domain-profile-driven multi-PDF controlled concurrent zoned extraction engine."""
from __future__ import annotations

import concurrent.futures
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

from .config import DEFAULT_PROXY_URL, VIRTUAL_API_KEY
from .domain_vision_profile import (
    DomainVisionProfile,
    ZoneRecipe,
    extract_period_label,
    list_domain_vision_profiles,
    match_pdf_to_profile,
    parse_domain_vision_profile,
)
from .pdf_vision_crop import (
    _hash_file_sha256,
    crop_and_compose_region,
    encode_vision_image,
    extract_pdf_page_image,
    get_vision_view_cache,
)
from .runtime_policy import RuntimePolicy
from .telemetry import TelemetryStats, get_active_telemetry
from .tool_result import TextToolOutput, ToolResult
from .vision_honesty import (
    ILLEGIBLE_MARKER,
    build_neutral_vision_prompt,
    validate_zone_output_against_profile,
)
from .web_tools import check_deadline


@dataclass
class ZoneExtractionResult:
    """Structured extraction result for a single (file, page, zone) slice."""

    file_name: str
    file_path: str
    file_sha256: str
    period_label: str
    page: int
    total_pages: int
    zone_id: str
    zone_title: str
    crop_box: Tuple[float, float, float, float]
    profile_id: str
    status: str  # "success" | "cached" | "error"
    raw_text: str = ""
    sanitized_text: str = ""
    has_illegible: bool = False
    violations: Dict[str, Any] = field(default_factory=dict)
    error_code: str = ""
    error_message: str = ""
    model: str = ""
    duration_ms: float = 0.0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "file_name": self.file_name,
            "file_path": self.file_path,
            "file_sha256": self.file_sha256,
            "period_label": self.period_label,
            "page": self.page,
            "total_pages": self.total_pages,
            "zone_id": self.zone_id,
            "zone_title": self.zone_title,
            "crop_box": list(self.crop_box),
            "profile_id": self.profile_id,
            "status": self.status,
            "raw_text": self.raw_text,
            "sanitized_text": self.sanitized_text,
            "has_illegible": self.has_illegible,
            "violations": self.violations,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "model": self.model,
            "duration_ms": round(self.duration_ms, 2),
        }


@dataclass
class DocumentExtractionResult:
    """Per-document extraction summary preserving source provenance."""

    file_name: str
    file_path: str
    file_sha256: str
    period_label: str
    total_pages: int
    mode: str  # "domain_zoned" | "generic_fallback" | "error"
    profile_id: Optional[str] = None
    domain_name: Optional[str] = None
    zones: List[ZoneExtractionResult] = field(default_factory=list)
    fallback_text: str = ""
    error_code: str = ""
    error_message: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "file_name": self.file_name,
            "file_path": self.file_path,
            "file_sha256": self.file_sha256,
            "period_label": self.period_label,
            "total_pages": self.total_pages,
            "mode": self.mode,
            "profile_id": self.profile_id,
            "domain_name": self.domain_name,
            "zones": [z.to_dict() for z in self.zones],
            "fallback_text": self.fallback_text,
            "error_code": self.error_code,
            "error_message": self.error_message,
        }


@dataclass
class MultiPdfExtractionReport:
    """Aggregated cross-document aligned extraction output."""

    documents: List[DocumentExtractionResult]
    aligned_by_zone: Dict[str, List[ZoneExtractionResult]]
    duration_ms: float
    matched_profile_ids: List[str] = field(default_factory=list)

    @property
    def has_errors(self) -> bool:
        for d in self.documents:
            if d.mode == "error":
                return True
            if any(z.status == "error" for z in d.zones):
                return True
        return False

    @property
    def has_illegible(self) -> bool:
        return any(
            z.has_illegible or ILLEGIBLE_MARKER in (z.sanitized_text or "")
            for d in self.documents
            for z in d.zones
        ) or any(ILLEGIBLE_MARKER in (d.fallback_text or "") for d in self.documents)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "duration_ms": round(self.duration_ms, 2),
            "matched_profile_ids": self.matched_profile_ids,
            "has_errors": self.has_errors,
            "has_illegible": self.has_illegible,
            "documents": [d.to_dict() for d in self.documents],
            "aligned_by_zone": {
                zid: [z.to_dict() for z in items] for zid, items in self.aligned_by_zone.items()
            },
        }

    def render_text(self) -> str:
        lines: List[str] = ["【多 PDF 分区结构化提取与跨文档对齐证据】", ""]
        lines.append("### 1. 原件与模板匹配清单")
        for doc in self.documents:
            sha_short = doc.file_sha256[:12] if doc.file_sha256 else "N/A"
            if doc.mode == "domain_zoned":
                mode_desc = f"领域模板 `{doc.domain_name}` ({doc.profile_id})"
            elif doc.mode == "generic_fallback":
                mode_desc = "未命中领域模板，平滑回退通用视觉解析"
            else:
                mode_desc = f"读取失败 ({doc.error_code}: {doc.error_message})"
            lines.append(
                f"- 文件: `{doc.file_name}` | 期次: `{doc.period_label}` | 页数: {doc.total_pages} | 哈希: `{sha_short}` | 路径: {mode_desc}"
            )

        if self.aligned_by_zone:
            lines.append("")
            lines.append("### 2. 按分区跨文档对齐结果")
            for zid, items in self.aligned_by_zone.items():
                ztitle = items[0].zone_title if items else zid
                lines.append("")
                lines.append(f"#### 分区: {ztitle} (`{zid}`)")
                for item in items:
                    prov = (
                        f"[来源: {item.file_name} | 期次: {item.period_label} | 第 {item.page}/{item.total_pages} 页 | 分区: {item.zone_id} | 状态: {item.status}]"
                    )
                    lines.append(prov)
                    if item.status == "error":
                        lines.append(f"  - ⚠️ 提取失败 ({item.error_code}): {item.error_message}")
                    else:
                        lines.append(item.sanitized_text or item.raw_text)
                        if item.violations.get("has_violations"):
                            uv_cnt = len(item.violations.get("unit_violations") or [])
                            pv_cnt = len(item.violations.get("prior_imputation_violations") or [])
                            lines.append(
                                f"  - 🛡️ 反幻觉校验已拦截: 越界单位 {uv_cnt} 处, 先验脑补 {pv_cnt} 处"
                            )

        fallback_docs = [d for d in self.documents if d.mode == "generic_fallback"]
        if fallback_docs:
            lines.append("")
            lines.append("### 3. 通用视觉回退解析结果（陌生版式文档）")
            for d in fallback_docs:
                lines.append(f"[来源: {d.file_name} | 期次: {d.period_label} | 通用视觉回退]")
                lines.append(d.fallback_text)

        return "\n".join(lines).strip()


def _resolve_candidate_profiles(
    explicit_profile: Optional[Union[DomainVisionProfile, Dict[str, Any]]],
    explicit_profiles: Optional[Sequence[Union[DomainVisionProfile, Dict[str, Any]]]],
    workspace: Optional[str],
    skill_dirs: Optional[Sequence[Path]],
) -> List[DomainVisionProfile]:
    candidates: List[DomainVisionProfile] = []
    if explicit_profile is not None:
        candidates.append(
            explicit_profile
            if isinstance(explicit_profile, DomainVisionProfile)
            else parse_domain_vision_profile(explicit_profile)
        )
    if explicit_profiles:
        for p in explicit_profiles:
            candidates.append(p if isinstance(p, DomainVisionProfile) else parse_domain_vision_profile(p))
    if not candidates:
        candidates.extend(list_domain_vision_profiles(workspace=workspace, skill_dirs=skill_dirs))
    return candidates


def _inspect_pdf_metadata(pdf_path: Path) -> Tuple[int, str, Optional[Tuple[int, int]]]:
    import pypdf

    reader = pypdf.PdfReader(str(pdf_path))
    total_pages = len(reader.pages)
    probe_text = ""
    if total_pages > 0:
        try:
            probe_text = (reader.pages[0].extract_text() or "")[:1500]
        except Exception:
            probe_text = ""
    page_size: Optional[Tuple[int, int]] = None
    if total_pages > 0:
        try:
            mb = reader.pages[0].mediabox
            page_size = (max(1, int(round(float(mb.width)))), max(1, int(round(float(mb.height)))))
        except Exception:
            page_size = None
    return total_pages, probe_text, page_size


def _extract_single_zone(
    *,
    doc_path: Path,
    file_sha: str,
    period_label: str,
    total_pages: int,
    page_num: int,
    zone: ZoneRecipe,
    profile: DomainVisionProfile,
    user_prompt: str,
    deadline: Optional[float],
    model_name: Optional[str],
    telemetry: Optional[TelemetryStats],
    page_img_cache: Dict[Tuple[str, int], Any],
    page_img_lock: threading.Lock,
) -> ZoneExtractionResult:
    from .model_image_transport import request_image_completion

    t0 = time.monotonic()
    cache = get_vision_view_cache()
    cache_key = (file_sha, (page_num,), zone.crop_box, zone.header_box, zone.stub_box)
    cached_text = cache.get(cache_key)
    if cached_text is not None:
        return ZoneExtractionResult(
            file_name=doc_path.name,
            file_path=str(doc_path),
            file_sha256=file_sha,
            period_label=period_label,
            page=page_num,
            total_pages=total_pages,
            zone_id=zone.zone_id,
            zone_title=zone.title,
            crop_box=zone.crop_box,
            profile_id=profile.profile_id,
            status="cached",
            raw_text=cached_text,
            sanitized_text=cached_text,
            has_illegible=ILLEGIBLE_MARKER in cached_text,
            duration_ms=(time.monotonic() - t0) * 1000.0,
        )

    if deadline is not None and time.monotonic() >= deadline:
        return ZoneExtractionResult(
            file_name=doc_path.name,
            file_path=str(doc_path),
            file_sha256=file_sha,
            period_label=period_label,
            page=page_num,
            total_pages=total_pages,
            zone_id=zone.zone_id,
            zone_title=zone.title,
            crop_box=zone.crop_box,
            profile_id=profile.profile_id,
            status="error",
            error_code="vision_timeout_budget_exceeded",
            error_message="任务总超时预算耗尽，未启动该分区识别",
            duration_ms=(time.monotonic() - t0) * 1000.0,
        )

    try:
        with page_img_lock:
            page_img = page_img_cache.get((file_sha, page_num))
            if page_img is None:
                page_img = extract_pdf_page_image(doc_path, page_num, dpi=300, prefer_embedded_original=True)
                page_img_cache[(file_sha, page_num)] = page_img

        composed = crop_and_compose_region(
            page_img,
            zone.crop_box,
            header_box=zone.header_box,
            stub_box=zone.stub_box,
        )
        image_bytes, mime, vision_detail = encode_vision_image(composed, cropped=True)

        zone_instruction = zone.prompt_instruction or f"请逐行逐列提取分区【{zone.title}】的全部数据与标签。"
        if user_prompt and user_prompt.strip():
            zone_instruction = f"{zone_instruction}\n用户补充关注点：{user_prompt.strip()}"

        pdf_meta = (
            f"[来源文件: {doc_path.name} | 期次: {period_label} | 第 {page_num}/{total_pages} 页 | "
            f"分区: {zone.title} ({zone.zone_id})]"
        )
        analysis_prompt = build_neutral_vision_prompt(
            zone_instruction,
            pdf_page_meta=pdf_meta,
            cropped=True,
            domain_profile=profile,
            zone_recipe=zone,
        )

        to_vision = check_deadline(deadline, default_timeout=90.0)
        target_model = model_name or os.environ.get("DSH_MODEL") or "default"
        resp_data = request_image_completion(
            image_bytes,
            mime,
            analysis_prompt,
            target_model,
            max_tokens=RuntimePolicy.from_env().max_tokens,
            timeout=to_vision,
            telemetry=telemetry,
            purpose="pdf_zone_extract",
            api_endpoint=f"{DEFAULT_PROXY_URL.rstrip('/')}/chat/completions",
            api_key=VIRTUAL_API_KEY,
            detail=vision_detail,
        )
        response_model = str(resp_data.get("model") or target_model)
        choices = resp_data.get("choices") or []
        raw_content = choices[0].get("message", {}).get("content", "") if choices else ""
        if not raw_content or not raw_content.strip():
            cache.record_failure(cache_key)
            return ZoneExtractionResult(
                file_name=doc_path.name,
                file_path=str(doc_path),
                file_sha256=file_sha,
                period_label=period_label,
                page=page_num,
                total_pages=total_pages,
                zone_id=zone.zone_id,
                zone_title=zone.title,
                crop_box=zone.crop_box,
                profile_id=profile.profile_id,
                status="error",
                error_code="vision_empty_response",
                error_message=f"分区 {zone.zone_id} 返回空正文",
                model=response_model,
                duration_ms=(time.monotonic() - t0) * 1000.0,
            )

        sanitized_text, violations_meta = validate_zone_output_against_profile(raw_content, profile)
        cache.put_success(cache_key, sanitized_text)
        return ZoneExtractionResult(
            file_name=doc_path.name,
            file_path=str(doc_path),
            file_sha256=file_sha,
            period_label=period_label,
            page=page_num,
            total_pages=total_pages,
            zone_id=zone.zone_id,
            zone_title=zone.title,
            crop_box=zone.crop_box,
            profile_id=profile.profile_id,
            status="success",
            raw_text=raw_content,
            sanitized_text=sanitized_text,
            has_illegible=ILLEGIBLE_MARKER in sanitized_text,
            violations=violations_meta,
            model=response_model,
            duration_ms=(time.monotonic() - t0) * 1000.0,
        )
    except Exception as exc:
        cache.record_failure(cache_key)
        return ZoneExtractionResult(
            file_name=doc_path.name,
            file_path=str(doc_path),
            file_sha256=file_sha,
            period_label=period_label,
            page=page_num,
            total_pages=total_pages,
            zone_id=zone.zone_id,
            zone_title=zone.title,
            crop_box=zone.crop_box,
            profile_id=profile.profile_id,
            status="error",
            error_code="vision_zone_extract_failed",
            error_message=str(exc),
            duration_ms=(time.monotonic() - t0) * 1000.0,
        )


def extract_multi_pdf_zones(
    file_paths: Sequence[Union[str, Path]],
    *,
    profile: Optional[Union[DomainVisionProfile, Dict[str, Any]]] = None,
    profiles: Optional[Sequence[Union[DomainVisionProfile, Dict[str, Any]]]] = None,
    zone_ids: Optional[Sequence[str]] = None,
    prompt: str = "",
    deadline: Optional[float] = None,
    max_concurrency: Optional[int] = None,
    model_name: Optional[str] = None,
    telemetry: Optional[TelemetryStats] = None,
    workspace: Optional[str] = None,
    skill_dirs: Optional[Sequence[Path]] = None,
) -> MultiPdfExtractionReport:
    """Extracts multiple PDFs concurrently by domain zones, with provenance isolation and generic fallback."""
    from .file_tools import inspect_image, resolve_sandboxed_path

    start_ts = time.monotonic()
    effective_telemetry = telemetry if telemetry is not None else get_active_telemetry()
    candidate_profiles = _resolve_candidate_profiles(profile, profiles, workspace, skill_dirs)
    zone_filter = {str(z).strip() for z in zone_ids if str(z).strip()} if zone_ids else None

    doc_results: List[DocumentExtractionResult] = []
    zone_tasks: List[Tuple[DocumentExtractionResult, Path, int, ZoneRecipe, DomainVisionProfile]] = []
    fallback_tasks: List[Tuple[DocumentExtractionResult, Path]] = []

    for raw_fp in file_paths:
        p, err = resolve_sandboxed_path(str(raw_fp), for_write=False, for_outbound=False)
        if err or p is None or not p.exists() or not p.is_file():
            doc_results.append(
                DocumentExtractionResult(
                    file_name=Path(str(raw_fp)).name,
                    file_path=str(raw_fp),
                    file_sha256="",
                    period_label=Path(str(raw_fp)).stem,
                    total_pages=0,
                    mode="error",
                    error_code="file_not_found",
                    error_message=err or f"文件不存在: {raw_fp}",
                )
            )
            continue

        file_sha = _hash_file_sha256(p)
        try:
            total_pages, probe_text, page_size = _inspect_pdf_metadata(p)
        except Exception as exc:
            doc_results.append(
                DocumentExtractionResult(
                    file_name=p.name,
                    file_path=str(p),
                    file_sha256=file_sha,
                    period_label=p.stem,
                    total_pages=0,
                    mode="error",
                    error_code="pdf_metadata_failed",
                    error_message=str(exc),
                )
            )
            continue

        # Prefer lossless embedded pixel size for accurate aspect-ratio/width matching when available
        img_page_size = page_size
        if candidate_profiles and total_pages > 0:
            try:
                p1_img = extract_pdf_page_image(p, 1, dpi=150, prefer_embedded_original=True)
                img_page_size = p1_img.size
            except Exception:
                pass

        matched = (
            candidate_profiles[0]
            if (profile is not None and len(candidate_profiles) == 1)
            else match_pdf_to_profile(p, candidate_profiles, page_size=img_page_size, probe_text=probe_text)
        )
        period_label = extract_period_label(p.name, matched, header_text=probe_text)

        if matched is None:
            doc_res = DocumentExtractionResult(
                file_name=p.name,
                file_path=str(p),
                file_sha256=file_sha,
                period_label=period_label,
                total_pages=total_pages,
                mode="generic_fallback",
            )
            doc_results.append(doc_res)
            fallback_tasks.append((doc_res, p))
            continue

        doc_res = DocumentExtractionResult(
            file_name=p.name,
            file_path=str(p),
            file_sha256=file_sha,
            period_label=period_label,
            total_pages=total_pages,
            mode="domain_zoned",
            profile_id=matched.profile_id,
            domain_name=matched.domain_name,
        )
        doc_results.append(doc_res)

        for zone in matched.zones:
            if zone_filter is not None and zone.zone_id not in zone_filter:
                continue
            for page_num in zone.resolve_pages(total_pages):
                zone_tasks.append((doc_res, p, page_num, zone, matched))

    page_img_cache: Dict[Tuple[str, int], Any] = {}
    page_img_lock = threading.Lock()

    if zone_tasks:
        prof_limit = max(t[4].validation_rules.max_concurrency for t in zone_tasks)
        req_limit = max_concurrency if (max_concurrency and max_concurrency > 0) else prof_limit
        workers = max(1, min(req_limit, prof_limit, len(zone_tasks), 6))

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
            future_map = {
                executor.submit(
                    _extract_single_zone,
                    doc_path=doc_path,
                    file_sha=doc_res.file_sha256,
                    period_label=doc_res.period_label,
                    total_pages=doc_res.total_pages,
                    page_num=page_num,
                    zone=zone,
                    profile=prof,
                    user_prompt=prompt,
                    deadline=deadline,
                    model_name=model_name,
                    telemetry=effective_telemetry,
                    page_img_cache=page_img_cache,
                    page_img_lock=page_img_lock,
                ): doc_res
                for (doc_res, doc_path, page_num, zone, prof) in zone_tasks
            }
            for fut in concurrent.futures.as_completed(future_map):
                doc_res = future_map[fut]
                doc_res.zones.append(fut.result())

    for doc_res in doc_results:
        if doc_res.zones:
            zone_order = {
                z.zone_id: idx
                for idx, z in enumerate(
                    next((t[4].zones for t in zone_tasks if t[0] is doc_res), ())
                )
            }
            doc_res.zones.sort(key=lambda z: (zone_order.get(z.zone_id, 999), z.page))

    if fallback_tasks:
        for doc_res, p in fallback_tasks:
            fb_prompt = prompt or "请提取该文档页面的全部可见文字、表头与数值，如遇模糊无法辨认处请标明 [模糊不可辨认]。"
            fb_out = inspect_image(
                str(p),
                fb_prompt,
                page=1,
                deadline=deadline,
                model_name=model_name,
                telemetry=effective_telemetry,
            )
            doc_res.fallback_text = str(fb_out)

    aligned_by_zone: Dict[str, List[ZoneExtractionResult]] = {}
    for doc_res in doc_results:
        for zres in doc_res.zones:
            aligned_by_zone.setdefault(zres.zone_id, []).append(zres)

    matched_ids = list(dict.fromkeys(d.profile_id for d in doc_results if d.profile_id))
    return MultiPdfExtractionReport(
        documents=doc_results,
        aligned_by_zone=aligned_by_zone,
        duration_ms=(time.monotonic() - start_ts) * 1000.0,
        matched_profile_ids=matched_ids,
    )


def run_pdf_zone_extract_tool(
    file_paths: Union[str, Sequence[str]],
    *,
    profile_id: Optional[str] = None,
    zone_ids: Optional[Sequence[str]] = None,
    prompt: str = "",
    max_concurrency: Optional[int] = None,
    deadline: Optional[float] = None,
    model_name: Optional[str] = None,
    telemetry: Optional[TelemetryStats] = None,
) -> TextToolOutput:
    """Sandbox tool wrapper for multi-PDF domain-driven concurrent zone extraction."""
    from .domain_vision_profile import load_domain_vision_profile

    paths_list = [file_paths] if isinstance(file_paths, str) else [str(fp) for fp in (file_paths or []) if str(fp).strip()]
    if not paths_list:
        msg = "【参数错误】pdf_zone_extract 至少需要提供一个 PDF 文件路径 (file_paths)"
        return TextToolOutput(msg, ToolResult.error("invalid_parameters", msg, provenance={"tool": "pdf_zone_extract"}))

    explicit_prof = load_domain_vision_profile(profile_id) if profile_id else None
    report = extract_multi_pdf_zones(
        paths_list,
        profile=explicit_prof,
        zone_ids=zone_ids,
        prompt=prompt,
        deadline=deadline,
        max_concurrency=max_concurrency,
        model_name=model_name,
        telemetry=telemetry,
    )
    rendered = report.render_text()
    prov = {
        "tool": "pdf_zone_extract",
        "file_paths": paths_list,
        "profile_id": report.matched_profile_ids[0] if report.matched_profile_ids else None,
        "matched_profile_ids": report.matched_profile_ids,
    }
    if report.has_errors and all(
        (d.mode == "error" or (d.zones and all(z.status == "error" for z in d.zones)))
        for d in report.documents
    ):
        return TextToolOutput(rendered, ToolResult.error("pdf_zone_extract_failed", rendered, provenance=prov))
    return TextToolOutput(rendered, ToolResult.success(data=report.to_dict(), text=rendered, provenance=prov))

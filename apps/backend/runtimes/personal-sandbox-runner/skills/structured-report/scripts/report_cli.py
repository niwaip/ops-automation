#!/usr/bin/env python3
"""Zero-host-coupling CLI toolkit for the structured-report skill."""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.anchors import decompose_page_anchors, infer_header_and_stub_boundaries  # noqa: E402
from report_analyst.config import get_workspace_store_dir  # noqa: E402
from report_analyst.diff import compare_snapshots, export_diff_xlsx, export_snapshot_xlsx  # noqa: E402
from report_analyst.extract import (  # noqa: E402
    _get_logical_columns,
    dry_run_profile,
    extract_snapshot,
    extract_targeted_cells,
    resolve_slot_filter,
)
from report_analyst.grid import detect_grid, detect_table_regions  # noqa: E402
from report_analyst.header_ocr import render_column_annotations_multiband, render_multiband_tagged_header  # noqa: E402
from report_analyst.models import ReportProfile  # noqa: E402
from report_analyst.pdf_render import get_pdf_page_count, render_pdf_page, sha256_file  # noqa: E402
from report_analyst.preview import crop_norm_box, render_anchors_overlay  # noqa: E402
from report_analyst.reconcile import reconcile_snapshot  # noqa: E402
from report_analyst.summary_ocr import extract_summary_regions, render_summary_multiband  # noqa: E402
from report_analyst.store import (  # noqa: E402
    export_stripped_profile,
    find_ingested_by_sha,
    list_profiles,
    load_index,
    load_profile,
    load_snapshot,
    save_profile,
    save_snapshot,
)


def _emit(payload: Dict[str, Any], exit_code: int = 0, *, compact: Optional[bool] = None) -> int:
    try:
        use_compact = compact
        if use_compact is None:
            facts = payload.get("facts")
            use_compact = isinstance(facts, list) and len(facts) > 8
        if use_compact:
            text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        else:
            text = json.dumps(payload, ensure_ascii=False, indent=2)
        print(text, flush=True)
    except BrokenPipeError:
        try:
            sys.stdout.close()
        except Exception:
            pass
    return exit_code


def _norm_kw(text: str) -> str:
    return re.sub(r"\s+", "", str(text or "")).lower()


def _extract_native_probe_text(pdf_path: Path) -> str:
    try:
        import pypdf

        reader = pypdf.PdfReader(str(pdf_path))
        if reader.pages:
            return (reader.pages[0].extract_text() or "").strip()
    except Exception:
        pass
    return ""


def _probe_scanned_title_band(
    img1: Any,
    sha: str,
    *,
    workspace: Optional[str] = None,
    offline: bool = False,
) -> str:
    cache_dir = get_workspace_store_dir(workspace) / "_triage_cache"
    cache_file = cache_dir / f"{sha[:24]}.json"
    if cache_file.is_file():
        try:
            cached = json.loads(cache_file.read_text(encoding="utf-8"))
            if isinstance(cached, dict) and cached.get("probe_text"):
                return str(cached["probe_text"])
        except Exception:
            pass
    if offline:
        return ""
    try:
        from pydantic import BaseModel, Field as PydanticField
        from report_analyst.vlm_client import call_vlm_json

        class _TriageProbeOut(BaseModel):
            title: str = ""
            keywords: List[str] = PydanticField(default_factory=list)
            stub_top_labels: List[str] = PydanticField(default_factory=list)

        w, h = img1.size
        top_band = img1.crop((0, 0, w, max(1, int(h * 0.25))))
        prompt = (
            "请快速读取这张报表顶部区域（标题栏、图例框及最上方行名/列名），提取：\n"
            "1. title: 报表主标题原文；\n"
            "2. keywords: 图例或表头中的核心业务关键词（如 供需、订单会送信、生产、订单、销售、在库、剩余订单 等）；\n"
            "3. stub_top_labels: 左侧行头最上方 1-3 个汇总行名称（如 NVMC 合计）。\n"
            '严格返回 JSON：`{"title": "...", "keywords": [...], "stub_top_labels": [...]}`。'
        )
        out = call_vlm_json(top_band, prompt, _TriageProbeOut, max_tokens=256, timeout=20.0, max_retries=1)
        parts = [out.title.strip(), *out.keywords, *out.stub_top_labels]
        probe_text = " ".join(p.strip() for p in parts if p and p.strip())
        if probe_text:
            cache_dir.mkdir(parents=True, exist_ok=True)
            cache_file.write_text(
                json.dumps({"sha256": sha, "probe_text": probe_text}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        return probe_text
    except Exception:
        return ""


def cmd_triage(args: argparse.Namespace) -> int:
    pdf_path = Path(args.pdf).resolve()
    if not pdf_path.is_file():
        return _emit({"status": "error", "error": f"PDF not found: {pdf_path}"}, 1)
    sha = sha256_file(pdf_path)
    existing = find_ingested_by_sha(sha, workspace=args.workspace)
    page_count = get_pdf_page_count(pdf_path)
    img1 = render_pdf_page(pdf_path, 1, dpi=150)
    probe_text = _extract_native_probe_text(pdf_path)
    if len(probe_text) < 40:
        scanned_probe = _probe_scanned_title_band(
            img1, sha, workspace=args.workspace, offline=getattr(args, "offline", False)
        )
        if scanned_probe:
            probe_text = f"{probe_text}\n{scanned_probe}".strip()
    grid_summary: Dict[str, Any] = {}
    aux_regions_count = 0
    try:
        # Use 300 DPI for region separation so narrow gaps between auxiliary summary banners
        # and the main table do not merge under morphological dilation.
        img300 = render_pdf_page(pdf_path, 1, dpi=300)
        regions = detect_table_regions(img300, min_area_ratio=0.008)
        grid = detect_grid(img300, roi_bbox=regions[0] if regions else None, deskew=False)
        _, page_anchors = decompose_page_anchors(img300, page=1, main_grid=grid)
        aux_regions_count = sum(1 for a in page_anchors if a.kind == "summary")
        grid_summary = {
            "x_lines_count": len(grid.x_lines),
            "y_lines_count": len(grid.y_lines),
            "cells_count": len(grid.cells),
        }
    except Exception:
        pass
    profiles = list_profiles(workspace=args.workspace)
    matched, score = match_or_none(
        pdf_path, profiles, page_size=img1.size, probe_text=probe_text, grid_summary=grid_summary
    )
    has_discrepancies = bool(existing and existing.get("status") == "verified_with_discrepancies")
    if existing and not has_discrepancies:
        next_action = "answer_from_snapshot"
    elif existing and has_discrepancies:
        next_action = "extract_targeted"
    elif matched:
        next_action = "extract"
    else:
        next_action = "decompose_or_qa"

    payload: Dict[str, Any] = {
        "status": "ok",
        "pdf": str(pdf_path),
        "sha256": sha,
        "page_count": page_count,
        "page_size_150dpi": list(img1.size),
        "already_ingested": existing is not None,
        "existing_snapshot": existing,
        "matched_profile": matched.profile_id if matched else None,
        "match_score": score,
        "probe_text_preview": probe_text[:200],
        "next_action": next_action,
    }
    ws_arg = str(Path(args.workspace).resolve()) if args.workspace else "/workspace"
    cli_path = str(Path(__file__).resolve())
    if aux_regions_count > 0:
        payload["auxiliary_summary_regions_count"] = aux_regions_count
        payload["summary_command_template"] = (
            f'python3 {cli_path} --workspace {ws_arg} summary "{pdf_path}" --page 1'
        )
        payload["routing_note"] = (
            "页面主表外检测到独立辅助汇总栏/附表：若用户询问表头上方汇总栏或总览卡片，请优先直接执行 summary_command_template；"
            "若询问主表具体行与周期明细，请执行 recommended_command_template。"
        )
    if has_discrepancies or (matched and next_action in ("extract", "extract_targeted")):
        prof_id = (existing or {}).get("profile_id") or (matched.profile_id if matched else "<profile_id>")
        period_val = (existing or {}).get("period") or "<period>"
        rev_val = (existing or {}).get("revision") or "<revision>"
        payload["recommended_command_template"] = (
            f'python3 {cli_path} --workspace {ws_arg} extract "{pdf_path}" '
            f'--profile {prof_id} --period {period_val} --revision {rev_val} '
            '--row "<用户提问的目标行名>" --target-period "<用户提问的目标周期，支持逗号多选>" '
            '--slots "<可选：所需指标槽位，支持逗号多选>" --quiet'
        )
    if has_discrepancies:
        payload["snapshot_warning"] = (
            "已归档快照存在未平钩稽项 (status=verified_with_discrepancies)，"
            "请勿直接盲信快照作答；请直接套用 recommended_command_template，仅将 --row / --target-period / --slots "
            "替换为用户本轮实际询问的目标后执行 450 DPI 靶向提取（自动缓存且返回全表 available_row_paths 与 available_period_keys）。"
        )
    return _emit(payload)


def match_or_none(
    pdf_path: Path,
    profiles: List[ReportProfile],
    page_size,
    probe_text: str = "",
    grid_summary: Optional[Dict[str, Any]] = None,
):
    from report_analyst.store import match_profile

    return match_profile(
        pdf_path, profiles, page_size=page_size, probe_text=probe_text, grid_summary=grid_summary
    )


def cmd_decompose(args: argparse.Namespace) -> int:
    pdf_path = Path(args.pdf).resolve()
    if not pdf_path.is_file():
        return _emit({"status": "error", "error": f"PDF not found: {pdf_path}"}, 1)

    out_dir = get_workspace_store_dir(args.workspace) / "_decompose" / pdf_path.stem
    out_dir.mkdir(parents=True, exist_ok=True)

    img = render_pdf_page(pdf_path, args.page, dpi=300)
    img_hi = render_pdf_page(pdf_path, args.page, dpi=450)
    regions = detect_table_regions(img, min_area_ratio=0.008)
    grid = detect_grid(img, roi_bbox=regions[0] if regions else None, deskew=True)
    _, anchors = decompose_page_anchors(img, page=args.page, main_grid=grid)

    preview_path = render_anchors_overlay(img, anchors, out_dir / f"page_{args.page}_anchors_preview.png")
    slices: Dict[str, str] = {}
    summary_panels: Dict[str, int] = {}
    header_end_r, header_end_y, stub_end_c, _ = infer_header_and_stub_boundaries(grid)
    cols = _get_logical_columns(grid, header_end_r, stub_end_c) if grid.x_lines else []

    for reg in anchors:
        if reg.kind == "matrix":
            continue
        if reg.kind == "summary":
            raw_hi = crop_norm_box(img_hi, reg.bbox)
            slice_img, n_panels = render_summary_multiband(raw_hi)
            summary_panels[reg.region_id] = n_panels
        elif reg.kind == "header" and cols:
            slice_img = render_multiband_tagged_header(img, grid, header_end_r, header_end_y, cols)
        else:
            slice_img = crop_norm_box(img_hi, reg.bbox)
            if reg.kind == "legend" and slice_img.width < 600:
                from PIL import Image as _PILImage

                slice_img = slice_img.resize(
                    (int(slice_img.width * 1.5), int(slice_img.height * 1.5)),
                    _PILImage.Resampling.LANCZOS,
                )
        sp = out_dir / f"page_{args.page}_{reg.region_id}.png"
        slice_img.save(sp, format="PNG")
        slices[reg.region_id] = str(sp)

    if cols:
        ann_img = render_column_annotations_multiband(img, grid, header_end_r, cols)
        if ann_img is not None:
            ann_sp = out_dir / f"page_{args.page}_header_annotations.png"
            ann_img.save(ann_sp, format="PNG")
            slices["header_annotations"] = str(ann_sp)

    ambiguities: List[str] = []
    if not any(a.kind == "legend" for a in anchors):
        ambiguities.append("未检测到独立图例框，需通过 Grill-Me 确认单个网格内子数字的指标含义与符号规则。")
    else:
        ambiguities.append("已检测到左上角图例框，需结合图例切片确认单格内各方位数字的指标映射与基准差值含义。")
    ambiguities.append("需确认多期对比时的主要基准角色（年初计划 / 阶段基准 / 滚动期次）与强制钩稽公式。")

    return _emit(
        {
            "status": "ok",
            "pdf": str(pdf_path),
            "page": args.page,
            "page_size": list(img.size),
            "skew_deg": grid.skew_deg,
            "grid_summary": {
                "x_lines_count": len(grid.x_lines),
                "y_lines_count": len(grid.y_lines),
                "cells_count": len(grid.cells),
                "table_bbox": list(grid.table_bbox),
            },
            "anchors": [a.model_dump() for a in anchors],
            "preview_png": str(preview_path),
            "slice_images": slices,
            "summary_panel_counts": summary_panels,
            "ambiguities": ambiguities,
        }
    )


def cmd_summary(args: argparse.Namespace) -> int:
    pdf_path = Path(args.pdf).resolve()
    if not pdf_path.is_file():
        return _emit({"status": "error", "error": f"PDF not found: {pdf_path}"}, 1)
    out_dir = get_workspace_store_dir(args.workspace) / "_summary" / pdf_path.stem
    res = extract_summary_regions(
        pdf_path,
        page=args.page,
        out_dir=out_dir,
        use_cache=not bool(getattr(args, "no_cache", False)),
    )
    out_path = getattr(args, "output", None)
    if out_path:
        dest = Path(out_path).resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
        return _emit(
            {
                "status": "ok",
                "output_path": str(dest),
                "regions_count": res.get("regions_count", 0),
                "cache_hit": res.get("cache_hit", False),
            }
        )
    return _emit(res)


def cmd_dry_run(args: argparse.Namespace) -> int:
    pdf_path = Path(args.pdf).resolve()
    draft_path = Path(args.profile_draft).resolve()
    if not pdf_path.is_file() or not draft_path.is_file():
        return _emit({"status": "error", "error": "PDF or profile draft not found"}, 1)
    prof = ReportProfile.model_validate_json(draft_path.read_text(encoding="utf-8"))
    out_dir = get_workspace_store_dir(args.workspace) / "_dry_run" / prof.profile_id
    res = dry_run_profile(pdf_path, prof, out_dir, page=args.page, offline=args.offline)
    return _emit(res)


def cmd_save_profile(args: argparse.Namespace) -> int:
    if not args.confirmed:
        return _emit(
            {
                "status": "error",
                "error": "Dry-Run Spot Check must be confirmed by the user (--confirmed) before saving an active profile.",
            },
            2,
        )
    draft_path = Path(args.profile_draft).resolve()
    if not draft_path.is_file():
        return _emit({"status": "error", "error": f"Profile draft not found: {draft_path}"}, 1)
    prof = ReportProfile.model_validate_json(draft_path.read_text(encoding="utf-8"))
    prof.status = "active"
    prof.dry_run_verified = True
    dest = save_profile(prof, workspace=args.workspace, to_skill=args.to_skill)
    return _emit({"status": "ok", "profile_id": prof.profile_id, "saved_to": str(dest)})


def cmd_list(args: argparse.Namespace) -> int:
    profiles = list_profiles(workspace=args.workspace)
    items = []
    for p in profiles:
        if args.profile and p.profile_id != args.profile:
            continue
        idx = load_index(p.profile_id, workspace=args.workspace)
        items.append(
            {
                "profile_id": p.profile_id,
                "domain_name": p.domain_name,
                "status": p.status,
                "dry_run_verified": p.dry_run_verified,
                "snapshots": idx.get("snapshots") or [],
            }
        )
    return _emit({"status": "ok", "profiles": items})


def cmd_export_profile(args: argparse.Namespace) -> int:
    prof = load_profile(args.profile_id, workspace=args.workspace)
    if prof is None:
        return _emit({"status": "error", "error": f"Profile not found: {args.profile_id}"}, 1)
    out = Path(args.output)
    if args.strip_instances:
        export_stripped_profile(prof, out)
    else:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(prof.model_dump_json(indent=2), encoding="utf-8")
    return _emit({"status": "ok", "exported": str(out), "stripped_instances": args.strip_instances})


def cmd_extract(args: argparse.Namespace) -> int:
    pdf_path = Path(args.pdf).resolve()
    if not pdf_path.is_file():
        return _emit({"status": "error", "error": f"PDF not found: {pdf_path}"}, 1)
    prof = load_profile(args.profile, workspace=args.workspace)
    if prof is None:
        return _emit({"status": "error", "error": f"Profile not found: {args.profile}"}, 1)
    if getattr(args, "row", None) or getattr(args, "target_period", None):
        spot_dir = get_workspace_store_dir(args.workspace) / "_spot" / pdf_path.stem
        res = extract_targeted_cells(
            pdf_path,
            prof,
            row_filter=args.row,
            period_filter=args.target_period,
            slot_filter=getattr(args, "slots", None),
            out_dir=spot_dir,
            quiet=bool(getattr(args, "quiet", False)),
            use_cache=not bool(getattr(args, "no_cache", False)),
        )
        out_path = getattr(args, "output", None)
        if out_path:
            dest = Path(out_path).resolve()
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
            return _emit(
                {
                    "status": "ok",
                    "mode": "targeted",
                    "output_path": str(dest),
                    "matched_count": res["matched_count"],
                    "cache_hits": res.get("cache_hits"),
                    "available_row_paths": res.get("available_row_paths"),
                    "available_period_keys": res.get("available_period_keys"),
                    "column_annotations": res.get("column_annotations"),
                }
            )
        return _emit(res)
    snap = extract_snapshot(
        pdf_path,
        prof,
        role=args.role,
        period=args.period,
        revision=args.revision,
        workspace=args.workspace,
    )
    snap = reconcile_snapshot(snap, prof, pdf_path=pdf_path, auto_heal=not args.no_heal)
    snap_path = save_snapshot(snap, pdf_path, workspace=args.workspace)
    xlsx_path = None
    if args.export_xlsx:
        xlsx_path = str(export_snapshot_xlsx(snap, Path(args.export_xlsx).resolve(), profile=prof))
    failed_checks = [r for r in snap.reconciliation_results if not r.get("passed")]
    return _emit(
        {
            "status": "ok",
            "snapshot_id": snap.snapshot_id,
            "snapshot_status": snap.status,
            "snapshot_path": str(snap_path),
            "xlsx_path": xlsx_path,
            "facts_count": len(snap.facts),
            "pages_processed": snap.pages_processed,
            "pages_skipped": snap.pages_skipped,
            "reconciliation_total": len(snap.reconciliation_results),
            "reconciliation_failed": len(failed_checks),
        }
    )


def cmd_reconcile(args: argparse.Namespace) -> int:
    snap = load_snapshot(args.snapshot, profile_id=args.profile, workspace=args.workspace)
    prof = load_profile(snap.profile_id, workspace=args.workspace)
    if prof is None:
        return _emit({"status": "error", "error": f"Profile not found: {snap.profile_id}"}, 1)
    pdf_path = Path(args.pdf).resolve() if args.pdf else None
    snap = reconcile_snapshot(snap, prof, pdf_path=pdf_path, auto_heal=not args.no_heal)
    # Re-persist updated snapshot
    snap_dir = get_workspace_store_dir(args.workspace) / snap.profile_id / "snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    snap_file = Path(args.snapshot) if Path(args.snapshot).is_file() else (snap_dir / f"{snap.period}__{snap.revision}.json")
    if snap_file.is_file():
        snap_file.write_text(snap.model_dump_json(indent=2), encoding="utf-8")
    failed_checks = [r for r in snap.reconciliation_results if not r.get("passed")]
    return _emit(
        {
            "status": "ok",
            "snapshot_id": snap.snapshot_id,
            "snapshot_status": snap.status,
            "reconciliation_total": len(snap.reconciliation_results),
            "reconciliation_failed": len(failed_checks),
            "discrepancies": failed_checks[:20],
        }
    )


def cmd_diff(args: argparse.Namespace) -> int:
    base = load_snapshot(args.base, workspace=args.workspace)
    target = load_snapshot(args.target, workspace=args.workspace)
    prof = load_profile(target.profile_id or base.profile_id, workspace=args.workspace)
    res = compare_snapshots(base, target, profile=prof)
    xlsx_out = None
    if args.xlsx:
        xlsx_out = str(export_diff_xlsx(res, Path(args.xlsx).resolve(), base=base, target=target))
    if args.json_out:
        jp = Path(args.json_out).resolve()
        jp.parent.mkdir(parents=True, exist_ok=True)
        jp.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    return _emit(
        {
            "status": "ok",
            "profile_id": res["profile_id"],
            "base_snapshot_id": res["base_snapshot_id"],
            "target_snapshot_id": res["target_snapshot_id"],
            "summary": res["summary"],
            "xlsx_path": xlsx_out,
        }
    )


def cmd_query(args: argparse.Namespace) -> int:
    snap = load_snapshot(args.snapshot, profile_id=args.profile, workspace=args.workspace)
    prof = load_profile(snap.profile_id, workspace=args.workspace)
    label_map = {s.slot_id: s.label for s in (prof.cell_slots if prof else [])}
    slot_order = {s.slot_id: idx for idx, s in enumerate(prof.cell_slots if prof else [])}
    row_kws = [_norm_kw(tok) for tok in re.split(r"[,，、;；]+", args.row or "") if tok.strip()]
    period_kws = [_norm_kw(tok) for tok in re.split(r"[,，、;；]+", args.period or "") if tok.strip()]
    raw_slots = getattr(args, "slots", None)
    has_slot_filter = bool(raw_slots and raw_slots.strip())
    if prof is not None and prof.cell_slots:
        resolved_slot_ids, unknown_slots = resolve_slot_filter(raw_slots, prof.cell_slots)
        slot_kws = set()
    else:
        resolved_slot_ids, unknown_slots = set(), []
        slot_kws = {_norm_kw(tok) for tok in re.split(r"[,，、;；]+", raw_slots or "") if tok.strip()}

    available_rows: List[str] = []
    available_periods: List[str] = []
    seen_rows = set()
    seen_periods = set()
    matched_facts = []
    for f in snap.facts:
        if f.row_path not in seen_rows:
            seen_rows.add(f.row_path)
            available_rows.append(f.row_path)
        if f.period_key not in seen_periods:
            seen_periods.add(f.period_key)
            available_periods.append(f.period_key)
        if row_kws and not any(rkw in _norm_kw(f.row_path) for rkw in row_kws):
            continue
        if period_kws and not any(pkw in _norm_kw(f.period_key) for pkw in period_kws):
            continue
        if has_slot_filter:
            if prof is not None and prof.cell_slots:
                if f.slot_id not in resolved_slot_ids:
                    continue
            elif _norm_kw(f.slot_id) not in slot_kws and _norm_kw(label_map.get(f.slot_id, "")) not in slot_kws:
                continue
        matched_facts.append(
            {
                "row_path": f.row_path,
                "row_role": f.row_role,
                "period_key": f.period_key,
                "slot_id": f.slot_id,
                "label": label_map.get(f.slot_id, f.slot_id),
                "state": f.cell.state,
                "value": f.cell.value,
                "raw_text": f.cell.raw_text,
                "grid_ref": f.grid_ref,
                "unreconciled": f.unreconciled,
            }
        )
    row_order = {rp: idx for idx, rp in enumerate(available_rows)}
    matched_facts.sort(
        key=lambda item: (
            row_order.get(item["row_path"], 9999),
            item["period_key"],
            slot_order.get(item["slot_id"], 9999),
        )
    )
    truncated = len(matched_facts) > 200
    payload: Dict[str, Any] = {
        "status": "ok",
        "snapshot_id": snap.snapshot_id,
        "profile_id": snap.profile_id,
        "snapshot_status": snap.status,
        "matched_count": len(matched_facts),
        "facts": matched_facts[:200],
        "truncated": truncated,
    }
    if not matched_facts or truncated:
        payload["available_row_paths"] = available_rows
        payload["available_period_keys"] = sorted(available_periods)
    if unknown_slots and prof is not None:
        payload["unknown_slots"] = unknown_slots
        payload["valid_slot_ids"] = [s.slot_id for s in prof.cell_slots]
    return _emit(payload)


def build_parser() -> argparse.ArgumentParser:
    ws_parent = argparse.ArgumentParser(add_help=False)
    ws_parent.add_argument("--workspace", default=argparse.SUPPRESS, help="Workspace directory path")

    p = argparse.ArgumentParser(description="Structured Report Analyst CLI")
    p.add_argument("--workspace", default=None, help="Workspace directory path")
    sub = p.add_subparsers(dest="command", required=True)

    p_tri = sub.add_parser("triage", parents=[ws_parent])
    p_tri.add_argument("pdf")
    p_tri.add_argument("--offline", action="store_true")
    p_tri.set_defaults(func=cmd_triage)

    p_dec = sub.add_parser("decompose", parents=[ws_parent])
    p_dec.add_argument("pdf")
    p_dec.add_argument("--page", type=int, default=1)
    p_dec.set_defaults(func=cmd_decompose)

    p_sum = sub.add_parser("summary", parents=[ws_parent])
    p_sum.add_argument("pdf")
    p_sum.add_argument("--page", type=int, default=1)
    p_sum.add_argument("-o", "--output", default=None, help="Optional file path to write clean JSON output")
    p_sum.add_argument("--no-cache", action="store_true", help="Bypass disk cache for summary OCR")
    p_sum.set_defaults(func=cmd_summary)

    p_dry = sub.add_parser("dry-run", parents=[ws_parent])
    p_dry.add_argument("pdf")
    p_dry.add_argument("--profile-draft", required=True)
    p_dry.add_argument("--page", type=int, default=1)
    p_dry.add_argument("--offline", action="store_true")
    p_dry.set_defaults(func=cmd_dry_run)

    p_sav = sub.add_parser("save-profile", parents=[ws_parent])
    p_sav.add_argument("--profile-draft", required=True)
    p_sav.add_argument("--confirmed", action="store_true")
    p_sav.add_argument("--to-skill", action="store_true")
    p_sav.set_defaults(func=cmd_save_profile)

    p_lst = sub.add_parser("list", parents=[ws_parent])
    p_lst.add_argument("--profile", default=None)
    p_lst.set_defaults(func=cmd_list)

    p_exp = sub.add_parser("export-profile", parents=[ws_parent])
    p_exp.add_argument("profile_id")
    p_exp.add_argument("--output", required=True)
    p_exp.add_argument("--strip-instances", action="store_true")
    p_exp.set_defaults(func=cmd_export_profile)

    p_ext = sub.add_parser("extract", parents=[ws_parent])
    p_ext.add_argument("pdf")
    p_ext.add_argument("--profile", required=True)
    p_ext.add_argument("--period", required=True)
    p_ext.add_argument("--revision", required=True)
    p_ext.add_argument("--role", default="rolling_period", choices=["annual_plan", "interim_baseline", "rolling_period"])
    p_ext.add_argument("--row", default=None, help="Optional targeted row_path substring(s), comma-separated (e.g. '2.5L 24/6/3 L/O,2.0L 24/3/8 L/O')")
    p_ext.add_argument("--target-period", default=None, help="Optional targeted period_key substring(s), comma-separated")
    p_ext.add_argument("--slots", default=None, help="Optional comma-separated slot_ids/labels to filter returned facts (e.g. 'production,sales')")
    p_ext.add_argument("-o", "--output", default=None, help="Optional file path to write clean targeted JSON output")
    p_ext.add_argument("-q", "--quiet", action="store_true", help="Suppress stderr progress messages")
    p_ext.add_argument("--no-cache", action="store_true", help="Bypass disk cache for targeted OCR")
    p_ext.add_argument("--no-heal", action="store_true")
    p_ext.add_argument("--export-xlsx", default=None)
    p_ext.set_defaults(func=cmd_extract)

    p_qry = sub.add_parser("query", parents=[ws_parent])
    p_qry.add_argument("snapshot")
    p_qry.add_argument("--profile", default=None)
    p_qry.add_argument("--row", default=None, help="Filter by row_path substring(s) ignoring spaces, comma-separated (e.g. '2.5L 24/6/3 L/O,2.0L 24/3/8 L/O')")
    p_qry.add_argument("--period", default=None, help="Filter by period_key substring(s), comma-separated (e.g. '2024-01,2024-02,2024-H1')")
    p_qry.add_argument("--slots", default=None, help="Optional comma-separated slot_ids (e.g. 'production,sales')")
    p_qry.set_defaults(func=cmd_query)

    p_rec = sub.add_parser("reconcile", parents=[ws_parent])
    p_rec.add_argument("snapshot")
    p_rec.add_argument("--profile", default=None)
    p_rec.add_argument("--pdf", default=None)
    p_rec.add_argument("--no-heal", action="store_true")
    p_rec.set_defaults(func=cmd_reconcile)

    p_dif = sub.add_parser("diff", parents=[ws_parent])
    p_dif.add_argument("--base", required=True)
    p_dif.add_argument("--target", required=True)
    p_dif.add_argument("--xlsx", default=None)
    p_dif.add_argument("--json-out", default=None)
    p_dif.set_defaults(func=cmd_diff)

    return p


def main(argv: List[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())

"""Mathematical reconciliation and high-zoom VLM auto-heal for PeriodSnapshots."""
from __future__ import annotations

from collections import defaultdict
from pathlib import Path
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image

from .anchors import infer_header_and_stub_boundaries
from .extract import _ChunkExtractOut, _build_slots_prompt, _get_logical_columns, _get_logical_rows, parse_cell_value
from .grid import detect_grid, detect_table_regions
from .models import Grid, PeriodSnapshot, ReconciliationAssertion, ReportProfile, SnapshotFact
from .pdf_render import render_pdf_page
from .sub_box_montage import (
    build_exploded_slots_prompt,
    compose_exploded_sub_box_image,
    has_sub_box_layout,
    make_slots_completeness_validator,
)
from .vlm_client import call_vlm_json, run_concurrent_tasks

DEFAULT_MAX_AUTO_HEAL_CELLS = 32


def _row_key(fact: SnapshotFact) -> str:
    if fact.grid_ref and ":" in fact.grid_ref:
        return fact.grid_ref.split(":", 1)[0]
    return fact.row_path


def _index_facts(
    facts: Sequence[SnapshotFact],
) -> Tuple[
    Dict[Tuple[int, str, str, str], SnapshotFact],
    List[Tuple[int, str, str]],
]:
    """Indexes facts by (page, row_key, period_key, slot_id) and collects ordered rows."""
    by_key: Dict[Tuple[int, str, str, str], SnapshotFact] = {}
    seen_rows: Dict[Tuple[int, str], Tuple[str, str]] = {}
    for f in facts:
        rk = _row_key(f)
        by_key[(f.page, rk, f.period_key, f.slot_id)] = f
        seen_rows.setdefault((f.page, rk), (f.row_path, f.row_role))
    ordered_rows = [(pg, rk, role) for (pg, rk), (_, role) in seen_rows.items()]
    return by_key, ordered_rows


def _eval_horizontal_sum(
    assertion: ReconciliationAssertion,
    by_key: Dict[Tuple[int, str, str, str], SnapshotFact],
    ordered_rows: Sequence[Tuple[int, str, str]],
) -> List[Dict[str, Any]]:
    """Checks target_period == sum(parts) for each (page, row_path, slot_id)."""
    results: List[Dict[str, Any]] = []
    if not assertion.target_period or not assertion.parts:
        return results

    for pg, row_path, _ in ordered_rows:
        for slot_id in assertion.slots:
            target_fact = by_key.get((pg, row_path, assertion.target_period, slot_id))
            if target_fact is None:
                continue
            part_facts = [
                by_key.get((pg, row_path, p, slot_id))
                for p in assertion.parts
            ]
            if all(pf is None or pf.cell.state == "blank" for pf in part_facts) and target_fact.cell.state == "blank":
                continue

            involved = [target_fact, *[pf for pf in part_facts if pf is not None]]
            if target_fact.cell.state != "numeric" or any(
                pf is None or pf.cell.state != "numeric" for pf in part_facts
            ):
                # Flag if target or any part is illegible, OR if target is blank while parts contain numeric values
                has_numeric_parts = any(pf is not None and pf.cell.state == "numeric" for pf in part_facts)
                is_missing_target = target_fact.cell.state == "blank" and has_numeric_parts
                is_illegible = target_fact.cell.state == "illegible" or any(
                    pf is not None and pf.cell.state == "illegible" for pf in part_facts
                )
                if is_illegible or is_missing_target:
                    results.append(
                        {
                            "assertion_id": assertion.id,
                            "kind": assertion.kind,
                            "page": pg,
                            "row_path": row_path,
                            "period_key": assertion.target_period,
                            "slot_id": slot_id,
                            "expected": (
                                round(sum(float(pf.cell.value or 0.0) for pf in part_facts if pf is not None and pf.cell.state == "numeric"), 4)
                                if is_missing_target else None
                            ),
                            "actual": target_fact.cell.value,
                            "diff": None,
                            "tolerance": assertion.tolerance,
                            "passed": False,
                            "reason": "target_blank_while_parts_numeric" if is_missing_target else "illegible_or_missing_numeric",
                            "involved_facts": involved,
                        }
                    )
                continue

            expected = sum(float(pf.cell.value or 0.0) for pf in part_facts if pf is not None)
            actual = float(target_fact.cell.value or 0.0)
            diff = actual - expected
            passed = abs(diff) <= assertion.tolerance
            results.append(
                {
                    "assertion_id": assertion.id,
                    "kind": assertion.kind,
                    "page": pg,
                    "row_path": row_path,
                    "period_key": assertion.target_period,
                    "slot_id": slot_id,
                    "expected": round(expected, 4),
                    "actual": round(actual, 4),
                    "diff": round(diff, 4),
                    "tolerance": assertion.tolerance,
                    "passed": passed,
                    "reason": "ok" if passed else "sum_mismatch",
                    "involved_facts": involved,
                }
            )
    return results


def _eval_vertical_sum(
    assertion: ReconciliationAssertion,
    by_key: Dict[Tuple[int, str, str, str], SnapshotFact],
    ordered_rows: Sequence[Tuple[int, str, str]],
) -> List[Dict[str, Any]]:
    """Checks parent_row_role == sum(non-parent rows) per (page, period_key, slot_id)."""
    results: List[Dict[str, Any]] = []
    parent_role = assertion.parent_row_role or "total"
    child_role = "subtotal" if parent_role == "total" else "leaf"

    by_page_rows: Dict[int, List[Tuple[str, str]]] = defaultdict(list)
    for pg, rp, role in ordered_rows:
        by_page_rows[pg].append((rp, role))

    periods_by_page: Dict[int, List[str]] = defaultdict(list)
    for (pg, _, pk, _) in by_key:
        if pk not in periods_by_page[pg]:
            periods_by_page[pg].append(pk)

    for pg, row_list in by_page_rows.items():
        parents = [rp for rp, role in row_list if role == parent_role]
        children = [rp for rp, role in row_list if role == child_role]
        if not parents or not children:
            continue
        parent_rp = parents[0]
        for pk in periods_by_page.get(pg, []):
            for slot_id in assertion.slots:
                p_fact = by_key.get((pg, parent_rp, pk, slot_id))
                c_facts = [by_key.get((pg, crp, pk, slot_id)) for crp in children]
                if p_fact is None or p_fact.cell.state != "numeric":
                    continue
                if any(cf is None or cf.cell.state != "numeric" for cf in c_facts):
                    continue
                expected = sum(float(cf.cell.value or 0.0) for cf in c_facts if cf is not None)
                actual = float(p_fact.cell.value or 0.0)
                diff = actual - expected
                passed = abs(diff) <= assertion.tolerance
                results.append(
                    {
                        "assertion_id": assertion.id,
                        "kind": assertion.kind,
                        "page": pg,
                        "row_path": parent_rp,
                        "period_key": pk,
                        "slot_id": slot_id,
                        "expected": round(expected, 4),
                        "actual": round(actual, 4),
                        "diff": round(diff, 4),
                        "tolerance": assertion.tolerance,
                        "passed": passed,
                        "reason": "ok" if passed else "vertical_mismatch",
                        "involved_facts": [p_fact, *[cf for cf in c_facts if cf is not None]],
                    }
                )
    return results


def _evaluate_assertions(
    snapshot: PeriodSnapshot,
    profile: ReportProfile,
) -> List[Dict[str, Any]]:
    by_key, ordered_rows = _index_facts(snapshot.facts)
    all_res: List[Dict[str, Any]] = []
    for assertion in profile.assertions:
        if assertion.kind == "horizontal_sum":
            all_res.extend(_eval_horizontal_sum(assertion, by_key, ordered_rows))
        elif assertion.kind == "vertical_sum":
            all_res.extend(_eval_vertical_sum(assertion, by_key, ordered_rows))
    return all_res


def _re_ocr_cell(
    page_img: Image.Image,
    norm_bbox: Tuple[float, float, float, float],
    profile: ReportProfile,
    row_tag: str,
    col_tag: str,
    *,
    grid_ctx: Optional[Tuple[Grid, List[Tuple[int, int, int, int]], List[Tuple[int, int, int, int]]]] = None,
) -> Dict[str, str]:
    slot_ids = [s.slot_id for s in profile.cell_slots]
    validator = make_slots_completeness_validator([(row_tag, col_tag)], slot_ids) if slot_ids else None

    if grid_ctx is not None:
        grid, rows, cols = grid_ctx
        try:
            ri = int(row_tag.lstrip("Rr")) - 1
            ci = int(col_tag.lstrip("Cc")) - 1
            if 0 <= ri < len(rows) and 0 <= ci < len(cols) and has_sub_box_layout(profile, grid, rows[ri], cols[ci]):
                montage = compose_exploded_sub_box_image(page_img, grid, rows[ri], cols[ci], profile, zoom=2.0)
                prompt = (
                    build_exploded_slots_prompt(profile.cell_slots, row_tag, col_tag)
                    + "\n注意：该单元格处于数学钩稽复核模式，请格外仔细核对每一位数字与 ▲ 负号。"
                )
                out = call_vlm_json(montage, prompt, _ChunkExtractOut, post_validator=validator)
                return out.cells[0].slots if out.cells else {}
        except Exception:
            pass

    w, h = page_img.size
    x0 = max(0, int(norm_bbox[0] * w) - 6)
    y0 = max(0, int(norm_bbox[1] * h) - 6)
    x1 = min(w, int(norm_bbox[2] * w) + 6)
    y1 = min(h, int(norm_bbox[3] * h) + 6)
    crop = page_img.crop((x0, y0, x1, y1)).convert("RGB")
    zoomed = crop.resize((max(1, crop.width * 2), max(1, crop.height * 2)), Image.Resampling.LANCZOS)
    prompt = (
        _build_slots_prompt(profile.cell_slots, [row_tag], [col_tag])
        + "\n注意：该单元格处于数学钩稽复核模式，请格外仔细核对每一位数字与 ▲ 负号。"
    )
    out = call_vlm_json(zoomed, prompt, _ChunkExtractOut, post_validator=validator)
    return out.cells[0].slots if out.cells else {}


def _auto_heal_discrepancies(
    snapshot: PeriodSnapshot,
    profile: ReportProfile,
    failures: Sequence[Dict[str, Any]],
    pdf_path: Path,
    *,
    max_heal_cells: int = DEFAULT_MAX_AUTO_HEAL_CELLS,
) -> int:
    """Concurrently re-reads cells involved in failed assertions at 450 DPI + 2x zoom."""
    # Map every (page, grid_ref) to ALL facts in that cell so a single re-OCR heals every slot (not just failing ones)
    all_facts_by_cell: Dict[Tuple[int, str], List[SnapshotFact]] = defaultdict(list)
    for f in snapshot.facts:
        if f.grid_ref:
            all_facts_by_cell[(f.page, f.grid_ref)].append(f)

    cell_targets: Dict[Tuple[int, str], Tuple[Tuple[float, float, float, float], List[SnapshotFact]]] = {}
    hit_counts: Dict[Tuple[int, str], int] = defaultdict(int)
    for fail in failures:
        for fact in fail.get("involved_facts") or []:
            if not fact.norm_bbox or not fact.grid_ref:
                continue
            key = (fact.page, fact.grid_ref)
            hit_counts[key] += 1
            if key not in cell_targets:
                cell_targets[key] = (fact.norm_bbox, list(all_facts_by_cell.get(key) or []))
            if fact not in cell_targets[key][1]:
                cell_targets[key][1].append(fact)

    if not cell_targets:
        return 0

    ordered_items = sorted(
        cell_targets.items(),
        key=lambda kv: hit_counts.get(kv[0], 0),
        reverse=True,
    )
    if max_heal_cells > 0 and len(ordered_items) > max_heal_cells:
        ordered_items = ordered_items[:max_heal_cells]

    page_cache: Dict[int, Image.Image] = {}
    grid_cache: Dict[int, Optional[Tuple[Grid, List[Tuple[int, int, int, int]], List[Tuple[int, int, int, int]]]]] = {}
    wants_sub_box = any(s.sub_box and s.sub_grid_span for s in profile.cell_slots)
    for (pg, _), _ in ordered_items:
        if pg not in page_cache:
            page_cache[pg] = render_pdf_page(pdf_path, pg, dpi=450)
            if wants_sub_box:
                try:
                    img_hi = page_cache[pg]
                    regs = detect_table_regions(img_hi, min_area_ratio=0.008)
                    if regs:
                        g = detect_grid(img_hi, roi_bbox=regs[0], deskew=True)
                        hdr_r, _, stb_c, _ = infer_header_and_stub_boundaries(g)
                        g_cols = _get_logical_columns(g, hdr_r, stb_c)
                        g_rows = _get_logical_rows(g, hdr_r, stb_c)
                        if g_cols and g_rows:
                            grid_cache[pg] = (g, g_rows, g_cols)
                except Exception:
                    grid_cache[pg] = None

    def _heal_worker(item: Tuple[Tuple[int, str], Tuple[Tuple[float, float, float, float], List[SnapshotFact]]]) -> Dict[str, str]:
        (pg, grid_ref), (nb, _) = item
        parts = grid_ref.split(":", 1)
        r_tag = parts[0] if parts else "R1"
        c_tag = parts[1] if len(parts) > 1 else "C1"
        return _re_ocr_cell(page_cache[pg], nb, profile, r_tag, c_tag, grid_ctx=grid_cache.get(pg))

    def _report_progress(done: int, total: int) -> None:
        if done == 1 or done == total or done % 4 == 0:
            print(f"⏳ [structured-report] 钩稽自愈进度: {done}/{total}", file=sys.stderr, flush=True)

    results = run_concurrent_tasks(
        ordered_items,
        _heal_worker,
        max_concurrency=max(1, profile.max_concurrency),
        on_progress=_report_progress,
    )

    slot_by_id = {s.slot_id: s for s in profile.cell_slots}
    healed_cells = 0
    for (_, (_, facts_in_cell)), raw_slots, err in results:
        if err is not None or not raw_slots:
            continue
        healed_cells += 1
        for fact in facts_in_cell:
            sl = slot_by_id.get(fact.slot_id)
            if sl is None:
                continue
            fact.cell = parse_cell_value(raw_slots.get(sl.slot_id, ""), sign_rule=sl.sign_rule)
    return healed_cells


def reconcile_snapshot(
    snapshot: PeriodSnapshot,
    profile: ReportProfile,
    *,
    pdf_path: Optional[Path] = None,
    auto_heal: bool = True,
) -> PeriodSnapshot:
    """Evaluates mathematical assertions on a snapshot, with optional high-zoom VLM auto-heal."""
    for f in snapshot.facts:
        f.unreconciled = False
        f.reconcile_note = ""

    results = _evaluate_assertions(snapshot, profile)
    failures = [r for r in results if not r["passed"]]
    healed_count = 0

    if failures and auto_heal and pdf_path is not None and pdf_path.is_file():
        healed_count = _auto_heal_discrepancies(snapshot, profile, failures, pdf_path)
        if healed_count > 0:
            results = _evaluate_assertions(snapshot, profile)
            failures = [r for r in results if not r["passed"]]

    for fail in failures:
        note = (
            f"[{fail['assertion_id']}] expected={fail['expected']} "
            f"actual={fail['actual']} diff={fail['diff']}"
        )
        for fact in fail.get("involved_facts") or []:
            fact.unreconciled = True
            fact.reconcile_note = note

    clean_results: List[Dict[str, Any]] = []
    for r in results:
        item = {k: v for k, v in r.items() if k != "involved_facts"}
        item["auto_healed_attempts"] = healed_count
        clean_results.append(item)

    snapshot.reconciliation_results = clean_results
    snapshot.status = "verified_with_discrepancies" if failures else "verified"
    return snapshot

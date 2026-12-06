"""Cross-period snapshot diff engine and styled Excel (.xlsx) report exporter."""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from .models import PeriodSnapshot, ReportProfile, SnapshotFact


def _slot_label_map(profile: Optional[ReportProfile]) -> Dict[str, str]:
    if profile is None:
        return {}
    return {s.slot_id: s.label for s in profile.cell_slots}


def compare_snapshots(
    base: PeriodSnapshot,
    target: PeriodSnapshot,
    *,
    profile: Optional[ReportProfile] = None,
) -> Dict[str, Any]:
    """Aligns facts by (row_path, period_key, slot_id) and computes deltas."""
    slot_labels = _slot_label_map(profile)
    base_map: Dict[Tuple[str, str, str], SnapshotFact] = {}
    target_map: Dict[Tuple[str, str, str], SnapshotFact] = {}
    ordered_keys: List[Tuple[str, str, str]] = []
    seen = set()

    for f in base.facts:
        k = (f.row_path, f.period_key, f.slot_id)
        base_map[k] = f
        if k not in seen:
            seen.add(k)
            ordered_keys.append(k)

    for f in target.facts:
        k = (f.row_path, f.period_key, f.slot_id)
        target_map[k] = f
        if k not in seen:
            seen.add(k)
            ordered_keys.append(k)

    items: List[Dict[str, Any]] = []
    counts = {"unchanged": 0, "changed": 0, "added": 0, "removed": 0, "state_changed": 0}

    for k in ordered_keys:
        row_path, period_key, slot_id = k
        bf = base_map.get(k)
        tf = target_map.get(k)

        b_state = bf.cell.state if bf else "missing"
        t_state = tf.cell.state if tf else "missing"
        b_val = bf.cell.value if bf and bf.cell.state == "numeric" else None
        t_val = tf.cell.value if tf and tf.cell.state == "numeric" else None

        delta: Optional[float] = None
        pct_change: Optional[float] = None

        if bf is None:
            status = "added"
        elif tf is None:
            status = "removed"
        elif b_state == "numeric" and t_state == "numeric" and b_val is not None and t_val is not None:
            delta = round(t_val - b_val, 4)
            if abs(b_val) > 1e-9:
                pct_change = round(delta / abs(b_val), 6)
            status = "unchanged" if abs(delta) < 1e-9 else "changed"
        elif b_state == t_state:
            status = "unchanged"
        else:
            status = "state_changed"

        counts[status] += 1
        row_role = (tf.row_role if tf else None) or (bf.row_role if bf else "leaf")
        unrec = bool((bf and bf.unreconciled) or (tf and tf.unreconciled))

        items.append(
            {
                "row_path": row_path,
                "row_role": row_role,
                "period_key": period_key,
                "slot_id": slot_id,
                "slot_label": slot_labels.get(slot_id, slot_id),
                "base_value": b_val,
                "base_state": b_state,
                "base_raw": bf.cell.raw_text if bf else "",
                "target_value": t_val,
                "target_state": t_state,
                "target_raw": tf.cell.raw_text if tf else "",
                "delta": delta,
                "pct_change": pct_change,
                "status": status,
                "unreconciled": unrec,
            }
        )

    return {
        "profile_id": target.profile_id or base.profile_id,
        "base_snapshot_id": base.snapshot_id,
        "base_period": base.period,
        "base_revision": base.revision,
        "target_snapshot_id": target.snapshot_id,
        "target_period": target.period,
        "target_revision": target.revision,
        "summary": {"total_items": len(items), **counts},
        "items": items,
    }


def _style_header_row(ws, row_idx: int, col_count: int) -> None:
    fill = PatternFill("solid", fgColor="1F4E78")
    font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for col in range(1, col_count + 1):
        cell = ws.cell(row=row_idx, column=col)
        cell.fill = fill
        cell.font = font
        cell.alignment = align


def _auto_fit_columns(ws, max_width: int = 42) -> None:
    for col_cells in ws.columns:
        col_letter = get_column_letter(col_cells[0].column)
        length = 0
        for c in col_cells:
            val = str(c.value or "")
            # Approximate CJK character width as 1.8
            w = sum(1.8 if ord(ch) > 127 else 1.0 for ch in val)
            if w > length:
                length = w
        ws.column_dimensions[col_letter].width = min(max_width, max(10, int(length) + 4))


def export_diff_xlsx(
    diff_result: Dict[str, Any],
    out_path: Path,
    *,
    base: Optional[PeriodSnapshot] = None,
    target: Optional[PeriodSnapshot] = None,
) -> Path:
    """Exports cross-period diff and reconciliation audit into a styled .xlsx workbook."""
    wb = openpyxl.Workbook()
    thin = Side(style="thin", color="D9D9D9")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    # 1. Summary Sheet
    ws_sum = wb.active
    ws_sum.title = "对比摘要"
    ws_sum.append(["报告配置 (Profile)", diff_result.get("profile_id", "")])
    ws_sum.append(["基期快照", f"{diff_result.get('base_snapshot_id', '')} ({diff_result.get('base_period', '')} / {diff_result.get('base_revision', '')})"])
    ws_sum.append(["目标期快照", f"{diff_result.get('target_snapshot_id', '')} ({diff_result.get('target_period', '')} / {diff_result.get('target_revision', '')})"])
    summary = diff_result.get("summary") or {}
    ws_sum.append(["对齐指标总数", summary.get("total_items", 0)])
    ws_sum.append(["数值变动数 (changed)", summary.get("changed", 0)])
    ws_sum.append(["未变动数 (unchanged)", summary.get("unchanged", 0)])
    ws_sum.append(["新增指标数 (added)", summary.get("added", 0)])
    ws_sum.append(["移除指标数 (removed)", summary.get("removed", 0)])
    ws_sum.append(["状态变化数 (state_changed)", summary.get("state_changed", 0)])
    for r in range(1, ws_sum.max_row + 1):
        ws_sum.cell(row=r, column=1).font = Font(bold=True)
    _auto_fit_columns(ws_sum, max_width=60)

    # 2. Detail Diff Sheet
    ws_det = wb.create_sheet("跨期明细对比")
    headers = [
        "行项目",
        "行层级",
        "周期",
        "指标ID",
        "指标名称",
        "基期值",
        "基期状态",
        "目标期值",
        "目标期状态",
        "绝对变化 (Delta)",
        "变化率",
        "变动类型",
        "钩稽告警",
    ]
    ws_det.append(headers)
    _style_header_row(ws_det, 1, len(headers))
    ws_det.freeze_panes = "A2"
    ws_det.auto_filter.ref = f"A1:{get_column_letter(len(headers))}1"

    pos_font = Font(color="006100")
    neg_font = Font(color="9C0006")
    warn_fill = PatternFill("solid", fgColor="FFF2CC")

    for idx, item in enumerate(diff_result.get("items") or [], start=2):
        row_vals = [
            item["row_path"],
            item["row_role"],
            item["period_key"],
            item["slot_id"],
            item["slot_label"],
            item["base_value"] if item["base_value"] is not None else item["base_raw"],
            item["base_state"],
            item["target_value"] if item["target_value"] is not None else item["target_raw"],
            item["target_state"],
            item["delta"],
            item["pct_change"],
            item["status"],
            "UNRECONCILED" if item["unreconciled"] else "OK",
        ]
        ws_det.append(row_vals)
        for c in range(1, len(headers) + 1):
            cell = ws_det.cell(row=idx, column=c)
            cell.border = border
            if item["unreconciled"]:
                cell.fill = warn_fill
        for num_col in (6, 8, 10):
            c = ws_det.cell(row=idx, column=num_col)
            if isinstance(c.value, (int, float)):
                c.number_format = "#,##0.##"
        delta_cell = ws_det.cell(row=idx, column=10)
        if isinstance(delta_cell.value, (int, float)):
            if delta_cell.value > 0:
                delta_cell.font = pos_font
            elif delta_cell.value < 0:
                delta_cell.font = neg_font
        pct_cell = ws_det.cell(row=idx, column=11)
        if isinstance(pct_cell.value, (int, float)):
            pct_cell.number_format = "0.0%"

    _auto_fit_columns(ws_det)

    # 3. Reconciliation Audit Sheet
    ws_rec = wb.create_sheet("钩稽审计")
    rec_headers = ["快照", "断言ID", "规则类型", "页码", "行项目", "周期", "指标ID", "期望值", "实际值", "差值", "容差", "结果"]
    ws_rec.append(rec_headers)
    _style_header_row(ws_rec, 1, len(rec_headers))
    ws_rec.freeze_panes = "A2"
    for label, snap in (("基期", base), ("目标期", target)):
        if snap is None:
            continue
        for rr in snap.reconciliation_results:
            ws_rec.append(
                [
                    label,
                    rr.get("assertion_id"),
                    rr.get("kind"),
                    rr.get("page"),
                    rr.get("row_path"),
                    rr.get("period_key"),
                    rr.get("slot_id"),
                    rr.get("expected"),
                    rr.get("actual"),
                    rr.get("diff"),
                    rr.get("tolerance"),
                    "PASS" if rr.get("passed") else "FAIL",
                ]
            )
    _auto_fit_columns(ws_rec)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)
    return out_path


def export_snapshot_xlsx(
    snapshot: PeriodSnapshot,
    out_path: Path,
    *,
    profile: Optional[ReportProfile] = None,
) -> Path:
    """Exports a single PeriodSnapshot into a clean multi-sheet .xlsx workbook."""
    slot_labels = _slot_label_map(profile)
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "全表数据"
    headers = ["页码", "网格坐标", "行项目", "行层级", "周期", "指标ID", "指标名称", "数值", "状态", "原文", "钩稽告警"]
    ws.append(headers)
    _style_header_row(ws, 1, len(headers))
    ws.freeze_panes = "A2"

    for idx, f in enumerate(snapshot.facts, start=2):
        ws.append(
            [
                f.page,
                f.grid_ref,
                f.row_path,
                f.row_role,
                f.period_key,
                f.slot_id,
                slot_labels.get(f.slot_id, f.slot_id),
                f.cell.value if f.cell.state == "numeric" else None,
                f.cell.state,
                f.cell.raw_text,
                f.reconcile_note if f.unreconciled else "OK",
            ]
        )
        num_c = ws.cell(row=idx, column=8)
        if isinstance(num_c.value, (int, float)):
            num_c.number_format = "#,##0.##"
    _auto_fit_columns(ws)

    ws_rec = wb.create_sheet("钩稽审计")
    rec_headers = ["断言ID", "规则类型", "页码", "行项目", "周期", "指标ID", "期望值", "实际值", "差值", "容差", "结果"]
    ws_rec.append(rec_headers)
    _style_header_row(ws_rec, 1, len(rec_headers))
    for rr in snapshot.reconciliation_results:
        ws_rec.append(
            [
                rr.get("assertion_id"),
                rr.get("kind"),
                rr.get("page"),
                rr.get("row_path"),
                rr.get("period_key"),
                rr.get("slot_id"),
                rr.get("expected"),
                rr.get("actual"),
                rr.get("diff"),
                rr.get("tolerance"),
                "PASS" if rr.get("passed") else "FAIL",
            ]
        )
    _auto_fit_columns(ws_rec)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)
    return out_path

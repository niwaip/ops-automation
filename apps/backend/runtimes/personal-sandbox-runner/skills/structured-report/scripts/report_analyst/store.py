"""Workspace snapshot store and profile registry (strictly isolated from skill dir)."""
from __future__ import annotations

import json
import os
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .config import get_skill_profiles_dir, get_workspace_store_dir
from .models import PeriodSnapshot, ReportProfile


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ws_profiles_dir(workspace: Optional[str] = None) -> Path:
    return get_workspace_store_dir(workspace) / "_profiles"


def list_profiles(workspace: Optional[str] = None) -> List[ReportProfile]:
    """Loads profiles from workspace first, then bundled skill profiles/."""
    found: Dict[str, ReportProfile] = {}
    for pdir in (get_skill_profiles_dir(), _ws_profiles_dir(workspace)):
        if not pdir.is_dir():
            continue
        for fp in sorted(pdir.glob("*.json")):
            try:
                prof = ReportProfile.model_validate_json(fp.read_text(encoding="utf-8"))
                found[prof.profile_id] = prof
            except Exception:
                continue
    return list(found.values())


def load_profile(profile_id: str, workspace: Optional[str] = None) -> Optional[ReportProfile]:
    for pdir in (_ws_profiles_dir(workspace), get_skill_profiles_dir()):
        cand = pdir / f"{profile_id}.json"
        if cand.is_file():
            return ReportProfile.model_validate_json(cand.read_text(encoding="utf-8"))
    return None


def save_profile(
    profile: ReportProfile,
    *,
    workspace: Optional[str] = None,
    to_skill: bool = False,
) -> Path:
    profile.updated_at = now_iso()
    dest_dir = get_skill_profiles_dir() if to_skill else _ws_profiles_dir(workspace)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"{profile.profile_id}.json"
    dest.write_text(profile.model_dump_json(indent=2), encoding="utf-8")
    return dest


def export_stripped_profile(profile: ReportProfile, out_path: Path) -> Path:
    """Exports a clean profile stripped of concrete row instance names for portable sharing."""
    clean = profile.model_copy(deep=True)
    clean.reference_rows = []
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(clean.model_dump_json(indent=2), encoding="utf-8")
    return out_path


def match_profile(
    pdf_path: Path,
    profiles: List[ReportProfile],
    *,
    page_size: Optional[Tuple[int, int]] = None,
    probe_text: str = "",
    grid_summary: Optional[Dict[str, Any]] = None,
) -> Tuple[Optional[ReportProfile], float]:
    fname = pdf_path.name.lower()
    text_low = f"{fname}\n{probe_text}".lower()
    best_prof: Optional[ReportProfile] = None
    best_score = 0.0

    for prof in profiles:
        if prof.status != "active":
            continue
        rules = prof.match_rules or {}
        if page_size is not None and page_size[1] > 0:
            ratio = page_size[0] / float(page_size[1])
            ar = rules.get("page_aspect_ratio") or {}
            if ar.get("min") and ratio < float(ar["min"]):
                continue
            if ar.get("max") and ratio > float(ar["max"]):
                continue

        score = 0.0
        for pat in rules.get("filename_patterns") or []:
            if re.search(pat, fname, re.I):
                score += 10.0
        for kw in rules.get("keyword_hints") or []:
            if str(kw).lower() in text_low:
                score += 4.0
        if grid_summary and rules.get("min_x_lines") and rules.get("min_y_lines"):
            if (
                int(grid_summary.get("x_lines_count") or 0) >= int(rules["min_x_lines"])
                and int(grid_summary.get("y_lines_count") or 0) >= int(rules["min_y_lines"])
            ):
                score += 3.0
        if score > best_score:
            best_score = score
            best_prof = prof

    return best_prof, best_score


def get_profile_store_dir(profile_id: str, workspace: Optional[str] = None) -> Path:
    return get_workspace_store_dir(workspace) / profile_id


def load_index(profile_id: str, workspace: Optional[str] = None) -> Dict[str, Any]:
    idx_path = get_profile_store_dir(profile_id, workspace) / "index.json"
    if idx_path.is_file():
        return json.loads(idx_path.read_text(encoding="utf-8"))
    return {"schema_version": "2.0", "profile_id": profile_id, "snapshots": []}


def find_ingested_by_sha(sha256: str, workspace: Optional[str] = None) -> Optional[Dict[str, Any]]:
    ws_dir = get_workspace_store_dir(workspace)
    if not ws_dir.is_dir():
        return None
    for sub in sorted(ws_dir.iterdir()):
        if not sub.is_dir() or sub.name.startswith("_"):
            continue
        idx_path = sub / "index.json"
        if not idx_path.is_file():
            continue
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        for snap in idx.get("snapshots") or []:
            if snap.get("sha256") == sha256:
                return snap
    return None


def save_snapshot(
    snapshot: PeriodSnapshot,
    source_pdf: Path,
    *,
    workspace: Optional[str] = None,
) -> Path:
    pdir = get_profile_store_dir(snapshot.profile_id, workspace)
    orig_dir = pdir / "originals" / snapshot.sha256[:16]
    orig_dir.mkdir(parents=True, exist_ok=True)
    archived_pdf = orig_dir / source_pdf.name
    if not archived_pdf.exists():
        shutil.copy2(source_pdf, archived_pdf)
        try:
            os.chmod(archived_pdf, 0o444)
        except Exception:
            pass

    snap_dir = pdir / "snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    safe_period = re.sub(r"[^a-zA-Z0-9._-]+", "_", snapshot.period)
    safe_rev = re.sub(r"[^a-zA-Z0-9._-]+", "_", snapshot.revision)
    snap_file = snap_dir / f"{safe_period}__{safe_rev}.json"
    snapshot.created_at = snapshot.created_at or now_iso()
    snap_file.write_text(snapshot.model_dump_json(indent=2), encoding="utf-8")

    idx = load_index(snapshot.profile_id, workspace)
    entries = [e for e in (idx.get("snapshots") or []) if e.get("snapshot_id") != snapshot.snapshot_id]
    entries.append(
        {
            "snapshot_id": snapshot.snapshot_id,
            "profile_id": snapshot.profile_id,
            "period": snapshot.period,
            "revision": snapshot.revision,
            "role": snapshot.role,
            "source_file": snapshot.source_file,
            "sha256": snapshot.sha256,
            "status": snapshot.status,
            "snapshot_path": str(snap_file),
            "created_at": snapshot.created_at,
        }
    )
    idx["snapshots"] = entries
    (pdir / "index.json").write_text(json.dumps(idx, ensure_ascii=False, indent=2), encoding="utf-8")
    return snap_file


def load_snapshot(snapshot_path_or_id: str, *, profile_id: Optional[str] = None, workspace: Optional[str] = None) -> PeriodSnapshot:
    p = Path(snapshot_path_or_id)
    if p.is_file():
        return PeriodSnapshot.model_validate_json(p.read_text(encoding="utf-8"))
    ws_dir = get_workspace_store_dir(workspace)
    dirs = [ws_dir / profile_id] if profile_id else [d for d in ws_dir.iterdir() if d.is_dir() and not d.name.startswith("_")]
    for d in dirs:
        idx_path = d / "index.json"
        if not idx_path.is_file():
            continue
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        for e in idx.get("snapshots") or []:
            if e.get("snapshot_id") == snapshot_path_or_id:
                return PeriodSnapshot.model_validate_json(Path(e["snapshot_path"]).read_text(encoding="utf-8"))
    raise FileNotFoundError(f"Snapshot not found: {snapshot_path_or_id}")

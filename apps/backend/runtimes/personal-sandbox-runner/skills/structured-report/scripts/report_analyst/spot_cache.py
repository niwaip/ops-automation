"""Disk cache for targeted 450 DPI single-cell and page-header/stub OCR results.

Keyed by (pdf_sha256, profile_id, slot_layout_signature) so repeated targeted
extract calls on the same PDF avoid redundant VLM calls while automatically
invalidating whenever the PDF or profile slot layout changes.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .models import ReportProfile

CACHE_VERSION = 5
_LOCK = threading.Lock()


def profile_slot_signature(profile: ReportProfile) -> str:
    payload = [
        (
            s.slot_id,
            s.sub_box,
            s.sub_grid_span,
            s.format_hint,
            s.sign_rule,
        )
        for s in profile.cell_slots
    ]
    raw = json.dumps(
        {
            "profile_id": profile.profile_id,
            "fiscal_year_start_month": profile.fiscal_year_start_month,
            "slots": payload,
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


class SpotExtractionCache:
    """Thread-safe JSON file cache for targeted extraction metadata and cells."""

    def __init__(self, cache_path: Path, *, pdf_sha256: str, profile: ReportProfile) -> None:
        self.cache_path = cache_path
        self.pdf_sha256 = pdf_sha256
        self.profile_id = profile.profile_id
        self.signature = profile_slot_signature(profile)
        self._data: Dict[str, Any] = self._load()
        self._dirty = False

    @classmethod
    def for_pdf(cls, out_dir: Path, *, pdf_sha256: str, profile: ReportProfile) -> "SpotExtractionCache":
        fname = f"spot_cache_{pdf_sha256[:12]}_{profile.profile_id}.json"
        return cls(out_dir / fname, pdf_sha256=pdf_sha256, profile=profile)

    def _empty(self) -> Dict[str, Any]:
        return {
            "version": CACHE_VERSION,
            "pdf_sha256": self.pdf_sha256,
            "profile_id": self.profile_id,
            "signature": self.signature,
            "pages": {},
        }

    def _load(self) -> Dict[str, Any]:
        if not self.cache_path.is_file():
            return self._empty()
        try:
            raw = json.loads(self.cache_path.read_text(encoding="utf-8"))
        except Exception:
            return self._empty()
        if (
            not isinstance(raw, dict)
            or raw.get("version") != CACHE_VERSION
            or raw.get("pdf_sha256") != self.pdf_sha256
            or raw.get("profile_id") != self.profile_id
            or raw.get("signature") != self.signature
        ):
            return self._empty()
        if not isinstance(raw.get("pages"), dict):
            raw["pages"] = {}
        return raw

    def _page_entry(self, page: int) -> Dict[str, Any]:
        key = str(page)
        pages = self._data.setdefault("pages", {})
        entry = pages.get(key)
        if not isinstance(entry, dict):
            entry = {}
            pages[key] = entry
        return entry

    def get_page_meta(
        self, page: int, *, expected_cols: int, expected_rows: int
    ) -> Tuple[Optional[List[str]], Optional[List[Tuple[str, str]]]]:
        with _LOCK:
            entry = self._page_entry(page)
            pkeys = entry.get("period_keys")
            srows = entry.get("stub_rows")
            valid_pkeys = pkeys if isinstance(pkeys, list) and len(pkeys) == expected_cols else None
            valid_srows: Optional[List[Tuple[str, str]]] = None
            if isinstance(srows, list) and len(srows) == expected_rows:
                parsed: List[Tuple[str, str]] = []
                for item in srows:
                    if isinstance(item, list) and len(item) == 2:
                        parsed.append((str(item[0]), str(item[1])))
                if len(parsed) == expected_rows:
                    valid_srows = parsed
            return valid_pkeys, valid_srows

    def set_page_meta(
        self,
        page: int,
        *,
        period_keys: Optional[List[str]] = None,
        stub_rows: Optional[List[Tuple[str, str]]] = None,
        column_annotations: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        with _LOCK:
            entry = self._page_entry(page)
            if period_keys is not None:
                entry["period_keys"] = list(period_keys)
                self._dirty = True
            if stub_rows is not None:
                entry["stub_rows"] = [[lbl, role] for lbl, role in stub_rows]
                self._dirty = True
            if column_annotations is not None:
                entry["column_annotations"] = list(column_annotations)
                self._dirty = True

    def get_column_annotations(self, page: int) -> Optional[List[Dict[str, Any]]]:
        with _LOCK:
            entry = self._page_entry(page)
            ann = entry.get("column_annotations")
            return list(ann) if isinstance(ann, list) else None

    def get_cell(self, page: int, row_tag: str, col_tag: str) -> Optional[Dict[str, str]]:
        cell_key = f"{row_tag.upper()}:{col_tag.upper()}"
        with _LOCK:
            cells = self._page_entry(page).get("cells")
            if isinstance(cells, dict) and isinstance(cells.get(cell_key), dict):
                return {str(k): str(v) for k, v in cells[cell_key].items()}
            return None

    def set_cell(self, page: int, row_tag: str, col_tag: str, slots: Dict[str, str]) -> None:
        cell_key = f"{row_tag.upper()}:{col_tag.upper()}"
        with _LOCK:
            entry = self._page_entry(page)
            cells = entry.setdefault("cells", {})
            cells[cell_key] = {str(k): str(v) for k, v in slots.items()}
            self._dirty = True

    def flush(self) -> None:
        with _LOCK:
            if not self._dirty:
                return
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.cache_path.with_suffix(".json.tmp")
            tmp_path.write_text(json.dumps(self._data, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp_path, self.cache_path)
            self._dirty = False

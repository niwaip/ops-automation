"""Pydantic v2 domain models for structured report profiles, grids, snapshots, and diffs."""
from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, Field

CellState = Literal["numeric", "blank", "formula_na", "illegible"]
BaselineRole = Literal["annual_plan", "interim_baseline", "rolling_period"]
AnchorKind = Literal["title", "legend", "summary", "header", "stub", "matrix", "notes"]


class CellValue(BaseModel):
    """Four-state cell representation preventing blank/formula-NA confusion."""

    state: CellState
    value: Optional[float] = None
    raw_text: str = ""


class GridCell(BaseModel):
    """Single physical grid cell with logical span coordinates."""

    r0: int
    r1: int
    c0: int
    c1: int
    bbox: Tuple[int, int, int, int]
    norm_bbox: Tuple[float, float, float, float]


class Grid(BaseModel):
    """Detected wired-table topology for a page or table region."""

    width: int
    height: int
    x_lines: List[int]
    y_lines: List[int]
    cells: List[GridCell]
    skew_deg: float = 0.0
    table_bbox: Tuple[int, int, int, int] = (0, 0, 0, 0)


class AnchorRegion(BaseModel):
    """Semantic functional region decomposed from a report page."""

    region_id: str
    kind: AnchorKind
    page: int = 1
    bbox: Tuple[float, float, float, float]
    title: str = ""


class CellSlot(BaseModel):
    """Maps a sub-position inside a dense cell to a business metric."""

    slot_id: str
    label: str
    position_hint: str
    unit: str = ""
    sign_rule: Literal["normal", "triangle_negative", "percent"] = "normal"
    baseline_role_ref: Optional[str] = None
    sub_box: Optional[str] = None
    sub_grid_span: Optional[Tuple[int, int, int, int]] = None  # (sub_c0, sub_c1, sub_r0, sub_r1)
    format_hint: str = ""


class ReconciliationAssertion(BaseModel):
    """Declarative mathematical reconciliation rule."""

    id: str
    kind: Literal["horizontal_sum", "vertical_sum", "cross_region_eq"]
    target_period: Optional[str] = None
    parts: List[str] = Field(default_factory=list)
    parent_row_role: Optional[str] = None
    slots: List[str] = Field(default_factory=list)
    tolerance: float = 0.0


class ReportProfile(BaseModel):
    """Persistent declarative contract for a family of business reports."""

    schema_version: str = "2.0"
    profile_id: str
    domain_name: str
    description: str = ""
    status: Literal["draft", "active"] = "draft"
    dry_run_verified: bool = False
    match_rules: Dict[str, Any] = Field(default_factory=dict)
    fiscal_year_start_month: int = 4
    cell_slots: List[CellSlot] = Field(default_factory=list)
    assertions: List[ReconciliationAssertion] = Field(default_factory=list)
    reference_rows: List[str] = Field(default_factory=list)
    domain_notes: List[str] = Field(default_factory=list)
    ocr_chunk_rows: int = 4
    ocr_chunk_cols: int = 4
    max_concurrency: int = 4
    updated_at: str = ""


class SnapshotFact(BaseModel):
    """Atomic normalized fact extracted from a cell slot."""

    row_path: str
    row_role: str = "leaf"
    period_key: str
    slot_id: str
    cell: CellValue
    page: int = 1
    grid_ref: str = ""
    norm_bbox: Optional[Tuple[float, float, float, float]] = None
    unreconciled: bool = False
    reconcile_note: str = ""


class PeriodSnapshot(BaseModel):
    """Immutable verified fact collection for one (period, revision) PDF."""

    schema_version: str = "2.0"
    snapshot_id: str
    profile_id: str
    period: str
    revision: str
    role: BaselineRole
    source_file: str
    sha256: str
    status: Literal["verified", "verified_with_discrepancies"] = "verified"
    pages_processed: List[int] = Field(default_factory=list)
    pages_skipped: List[int] = Field(default_factory=list)
    facts: List[SnapshotFact] = Field(default_factory=list)
    reconciliation_results: List[Dict[str, Any]] = Field(default_factory=list)
    created_at: str = ""

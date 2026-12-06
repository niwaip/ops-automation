"""Declarative per-skill tool invocation constraints, independent of skill names."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from .tool_result import ToolResult


def resolve_skill_policy(
    skill_id: Optional[str],
    available_skills: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Looks up declarative tool policy metadata for the active skill."""
    if not skill_id:
        return {}
    if available_skills is None:
        try:
            from .skills import get_available_skills
            available_skills = get_available_skills()
        except Exception:
            available_skills = []
    target = str(skill_id).strip().lower()
    for skill in available_skills or []:
        sid = str(skill.get("id") or "").strip().lower()
        sname = str(skill.get("name") or "").strip().lower()
        if target in (sid, sname):
            skill_path = str(skill.get("path") or "").strip()
            cli_script = ""
            if skill_path:
                scripts_dir = Path(skill_path) / "scripts"
                if scripts_dir.is_dir():
                    py_files = sorted(p for p in scripts_dir.glob("*.py") if p.is_file() and not p.name.startswith("_"))
                    if py_files:
                        cli_script = str(py_files[0])
            return {
                "id": skill.get("id"),
                "path": skill_path,
                "cli_script": cli_script,
                "pdf_vision_policy": str(skill.get("pdf_vision_policy") or "").strip().lower(),
                "input_formats": list(skill.get("input_formats") or []),
                "execution_mode": str(skill.get("execution_mode") or "").strip().lower(),
            }
    return {}


def _crop_area_ratio(crop_box: Any) -> Optional[float]:
    if not crop_box:
        return None
    try:
        from .pdf_vision_crop import normalize_box
        norm = normalize_box(crop_box)
        if norm is not None:
            return (norm[2] - norm[0]) * (norm[3] - norm[1])
    except Exception:
        return None
    return None


def _is_fullpage_raster_image(file_path: str) -> bool:
    p = Path(file_path)
    norm_str = file_path.replace("\\", "/")
    if "/.report-analyst/" in norm_str:
        return False
    stem = p.stem.lower()
    if re.match(r'^page[_-]?\d+(?:[_-]full)?$', stem):
        return True
    try:
        if p.is_file():
            from PIL import Image
            with Image.open(p) as im:
                if max(im.size) >= 2200:
                    return True
    except Exception:
        pass
    return False


def validate_skill_tool_call(
    canonical_name: str,
    params: Dict[str, Any],
    skill_policy: Optional[Dict[str, Any]],
) -> Optional[ToolResult]:
    """Enforces declarative skill tool restrictions before execution.

    Returns a ToolResult error when blocked, or None when allowed.
    """
    if not skill_policy:
        return None
    if skill_policy.get("pdf_vision_policy") == "sliced_only" and canonical_name == "vision_inspect":
        file_path = str(params.get("file_path") or params.get("path") or "").strip()
        crop_box = params.get("crop_box")
        has_crop = bool(crop_box)
        crop_area = _crop_area_ratio(crop_box)
        suffix = Path(file_path).suffix.lower() if file_path else ""
        is_pdf_violation = suffix == ".pdf" and (not has_crop or (crop_area is not None and crop_area > 0.30))
        is_raster_bypass = (
            suffix in (".png", ".jpg", ".jpeg", ".webp")
            and _is_fullpage_raster_image(file_path)
            and (not has_crop or (crop_area is not None and crop_area > 0.30))
        )
        if file_path and (is_pdf_violation or is_raster_bypass):
            cli_script = str(skill_policy.get("cli_script") or "").strip()
            cli_hint = (
                f"`python3 {cli_script} --workspace /workspace triage \"{file_path}\"`（以及 extract / query / decompose）"
                if cli_script
                else "已激活技能自带的 CLI 工具（如 report_cli.py triage / extract / decompose）"
            )
            return ToolResult.error(
                "skill_vision_policy_violation",
                f"当前激活技能策略 (pdf_vision_policy=sliced_only) 禁止对整页 PDF 或大面积整页渲染图 ({Path(file_path).name}) "
                "直接调用 vision_inspect（整页缩放会导致高密表格漏行/错列，严禁自写 pdf2image 脚本整页截图）。"
                f"请严格通过 bash 运行 {cli_hint} 完成领域配置匹配与网格级高精度切片提取。",
                provenance={"tool": canonical_name, "policy": "sliced_only"},
            )
    return None

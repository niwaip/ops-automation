"""Generic Skill Slash Dispatch runtime hook (zero business hardcoding).

When a skill is resolved via a declarative slash command and ships a
`scripts/slash_dispatch.py` handler with `handle_slash_command(ctx)`, this
module executes it deterministically within the turn budget, runs visual
honesty auditing, updates session history, and emits standard DSH protocol events.
"""
from __future__ import annotations

import importlib.util
import json
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import config as dsh_config
from .telemetry import TelemetryStats, format_dsh_marker
from .tool_result import ToolResult
from .vision_honesty import audit_visual_honesty


def _resolve_skill_dir(skill_id: str) -> Optional[Path]:
    if not skill_id or not re.fullmatch(r"[a-zA-Z0-9._-]+", skill_id):
        return None
    for base in (dsh_config.CUSTOM_SKILL_DIR, dsh_config.SKILL_DIR):
        if not base:
            continue
        cand = Path(base) / skill_id
        if cand.is_dir():
            return cand
    return None


def _extract_current_turn_files(prompt: str, session_files: List[str]) -> List[str]:
    m = re.search(r"【当前轮次用户上传附件】:\s*(.+?)(?:（这是用户本轮|\n|$)", prompt or "")
    if m:
        parsed = [f.strip() for f in m.group(1).split(",") if f.strip()]
        if parsed:
            return parsed
    return list(session_files or [])


def _load_slash_module(dispatch_file: Path, skill_id: str):
    mod_name = f"dsh_skill_slash_{re.sub(r'[^a-zA-Z0-9_]', '_', skill_id)}"
    spec = importlib.util.spec_from_file_location(mod_name, str(dispatch_file))
    if spec is None or spec.loader is None:
        raise ImportError(f"无法加载技能 Slash 处理器: {dispatch_file}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def try_run_skill_slash_dispatch(
    skill_res: Any,
    files: Optional[List[str]],
    prompt: str,
    history_file: Optional[Path],
    existing_history: Optional[List[Dict[str, Any]]],
    start_time: float,
    deadline: Optional[float],
    *,
    model: Optional[str] = None,
    policy: Any = None,
    telemetry: Optional[TelemetryStats] = None,
    workspace: Optional[str] = None,
    emit: bool = True,
) -> bool:
    """Executes a skill-bundled slash_dispatch.py handler when present."""
    slash_cmd = getattr(skill_res, "slash_command", None)
    skill_id = getattr(skill_res, "skill_id", None)
    if not slash_cmd or not skill_id:
        return False

    skill_dir = _resolve_skill_dir(str(skill_id))
    if skill_dir is None:
        return False

    dispatch_file = skill_dir / "scripts" / "slash_dispatch.py"
    if not dispatch_file.is_file():
        return False

    mod = _load_slash_module(dispatch_file, str(skill_id))
    handler = getattr(mod, "handle_slash_command", None)
    if not callable(handler):
        return False

    ws_dir = workspace or getattr(dsh_config, "WORKSPACE_DIR", None) or "/workspace"
    session_files = list(files or [])
    user_request = prompt.split("用户指令：")[-1].strip() if "用户指令：" in (prompt or "") else (prompt or "").strip()
    tel = telemetry if telemetry is not None else TelemetryStats()

    ctx: Dict[str, Any] = {
        "slash_command": slash_cmd,
        "slash_command_meta": dict(getattr(skill_res, "slash_command_meta", None) or {}),
        "skill_id": skill_id,
        "skill_dir": str(skill_dir),
        "prompt": prompt,
        "user_request": user_request,
        "files": session_files,
        "current_turn_files": _extract_current_turn_files(prompt, session_files),
        "workspace": ws_dir,
        "history": list(existing_history or []),
        "deadline": deadline,
        "model": model,
        "policy": policy,
        "telemetry": tel,
    }

    result = handler(ctx)
    if result is None:
        return False
    if isinstance(result, str):
        payload: Dict[str, Any] = {"handled": True, "answer": result}
    elif isinstance(result, dict):
        payload = result
    else:
        return False

    if not payload.get("handled", True):
        return False

    answer = str(payload.get("answer") or "")
    evidence: List[Any] = list(payload.get("evidence") or [])
    domain_profile = payload.get("domain_profile")

    for tc in payload.get("tool_calls") or []:
        if isinstance(tc, dict):
            tel.record_tool_call(
                tool_name=str(tc.get("name") or "skill_slash"),
                params=tc.get("params") or {},
                status=str(tc.get("status") or "success"),
            )
    for ev in evidence:
        if isinstance(ev, ToolResult):
            tel.record_execution_result(ev)

    audited_answer, honesty_meta = audit_visual_honesty(
        answer,
        evidence,
        domain_profile=domain_profile,
        workspace=ws_dir,
    )
    if honesty_meta.get("modified"):
        tel.record_guard("visual_honesty_gate", "enforced", honesty_meta)

    tel.set_terminal_finish_reason(str(payload.get("finish_reason") or "stop"))
    tel.set_wall_clock_duration((time.time() - start_time) * 1000.0)

    if history_file is not None:
        try:
            hist = list(existing_history or [])
            hist.append({"role": "user", "content": prompt})
            hist.append({"role": "assistant", "content": audited_answer})
            max_save = getattr(policy, "recent_history_save_count", 24) if policy else 24
            history_file.parent.mkdir(parents=True, exist_ok=True)
            history_file.write_text(
                json.dumps(hist[-max_save:], ensure_ascii=False, indent=2, default=str),
                encoding="utf-8",
            )
        except Exception:
            pass

    if emit:
        if audited_answer:
            print(format_dsh_marker("DELTA", json.dumps(audited_answer, ensure_ascii=False)), flush=True)
        tel.emit_metrics_event()
        TelemetryStats.emit_final_output(audited_answer)

    return True

"""Declarative Slash Command Registry for Personal Mode Skills.

Allows any certified or custom skill package to declaratively register custom
slash commands (primary command, aliases, title, description, placeholder_hint,
owning skill_id, and intent/generative flags) via SKILL.md frontmatter or
manifest.json without hardcoding business regexes in generic routing layers.
"""
from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Backward-compatible default slash metadata for legacy built-in skills that do
# not yet declare a `slash_commands` block in SKILL.md.
BUILTIN_SKILL_SLASH_DEFAULTS: Dict[str, List[Dict[str, Any]]] = {
    "guizang-ppt": [
        {
            "command": "/ppt",
            "aliases": ["/slides", "/deck"],
            "title": "演示文稿与交互报告",
            "description": "生成高品质商业汇报 PPT、幻灯片或自包含交互式 HTML 演示报告",
            "placeholder_hint": "输入主题或大纲，如 /ppt 2026年Q3业务增长复盘",
            "badge": "生产力",
            "generative": True,
            "intent": "generate",
        }
    ],
    "research": [
        {
            "command": "/research",
            "aliases": ["/last30days", "/调研"],
            "title": "深度多源技术调研",
            "description": "全网多源（Web + GitHub + HackerNews）时效动态采集与真实口碑深度调研",
            "placeholder_hint": "输入调研主题，如 /research Qwen 3.8 27B 最近30天动态与社区评价",
            "badge": "深度调研",
            "generative": True,
            "intent": "research",
        }
    ],
    "xlsx": [
        {
            "command": "/excel",
            "aliases": ["/xlsx", "/table", "/表格"],
            "title": "Excel 电子表格与数据计算",
            "description": "创建专业 xlsx 表格、整理数据、编写动态公式并执行无头重算校验",
            "placeholder_hint": "输入表格需求，如 /excel 制作销售提成核算表并加入计算公式",
            "badge": "生产力",
            "generative": True,
            "intent": "generate",
        }
    ],
    "docx": [
        {
            "command": "/word",
            "aliases": ["/docx", "/word文档"],
            "title": "Word 文档起草与合同审阅",
            "description": "起草 docx 专业文档、审查合同合规风险、注入原生批注与修订留痕",
            "placeholder_hint": "输入文档或合同需求，如 /word 审查保密协议并标注风险条款",
            "badge": "生产力",
            "generative": True,
            "intent": "generate",
        }
    ],
    "pdf": [
        {
            "command": "/pdf",
            "aliases": ["/form"],
            "title": "PDF 文档设计与表单",
            "description": "生成讲义、报告、阅读长文或手机 PDF；仅输入 /pdf 查看排版建议与提示词示例",
            "placeholder_hint": "直接发送 /pdf 查看帮助，或输入 /pdf 制作2页暖色讲义，A4打印版",
            "badge": "生产力",
            "generative": True,
            "intent": "generate",
        }
    ],
    "image-gen": [
        {
            "command": "/image",
            "aliases": ["/draw", "/生图"],
            "title": "AI 图像创作与海报设计",
            "description": "对话式文生图、以图生图、设计海报插画与 Logo 资产",
            "placeholder_hint": "输入生图画面描述，如 /image 科技感赛博朋克风插画",
            "badge": "创意生图",
            "generative": True,
            "intent": "generate",
        }
    ],
    "frontend-design": [
        {
            "command": "/design",
            "aliases": ["/ui", "/prototype"],
            "title": "前端页面与交互原型",
            "description": "设计单页面 Web 原型、数据大屏看板或交互小游戏（自包含单文件）",
            "placeholder_hint": "输入原型构想，如 /design 制作一个暗黑风数据监控大屏",
            "badge": "原型设计",
            "generative": True,
            "intent": "generate",
        }
    ],
}


def normalize_slash_token(raw: str) -> str:
    """Strips leading slash variants and lowercases the command token."""
    return str(raw or "").strip().lstrip("/／").lower()


def format_slash_command(raw: str) -> str:
    """Normalizes a command string to have a single leading '/'."""
    tok = normalize_slash_token(raw)
    return f"/{tok}" if tok else ""


def _parse_inline_list(val: str) -> List[str]:
    v = val.strip()
    if v.startswith("[") and v.endswith("]"):
        v = v[1:-1]
    return [item.strip().strip("\"'") for item in v.split(",") if item.strip().strip("\"'")]


def _coerce_bool(val: Any, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        low = val.strip().lower()
        if low in ("true", "1", "yes"):
            return True
        if low in ("false", "0", "no"):
            return False
    return default


def parse_slash_commands_from_frontmatter(lines: Sequence[str], start_idx: int) -> Tuple[List[Dict[str, Any]], int]:
    """Parses a `slash_commands:` YAML block (list of command dicts or inline JSON) from frontmatter lines."""
    entries: List[Dict[str, Any]] = []
    first_line = lines[start_idx]
    _, _, rest = first_line.partition(":")
    rest_s = rest.strip()

    if rest_s.startswith("["):
        try:
            parsed = json.loads(rest_s)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)], start_idx + 1
        except Exception:
            pass

    i = start_idx + 1
    current: Optional[Dict[str, Any]] = None
    active_list_key: Optional[str] = None

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue

        # Stop when reaching a top-level (unindented) YAML key
        if not line.startswith((" ", "\t")):
            break

        if re.match(r"^-\s+", stripped):
            item_rest = stripped[1:].strip()
            if current is not None:
                entries.append(current)
            current = {}
            active_list_key = None
            if ":" in item_rest:
                k, v = item_rest.split(":", 1)
                k = k.strip()
                v = v.strip().strip("\"'")
                if k in ("aliases", "deliverables") and v.startswith("["):
                    current[k] = _parse_inline_list(v)
                else:
                    current[k] = v
            elif item_rest:
                current["command"] = item_rest.strip("\"'")
            i += 1
            continue

        if current is not None:
            if stripped.startswith("-") and active_list_key in ("aliases", "deliverables"):
                item_val = stripped.lstrip("-").strip().strip("\"'")
                if item_val:
                    current.setdefault(active_list_key, []).append(item_val)
                i += 1
                continue

            if ":" in stripped:
                k, v = stripped.split(":", 1)
                k = k.strip()
                v = v.strip()
                if k in ("aliases", "deliverables"):
                    if v.startswith("["):
                        current[k] = _parse_inline_list(v)
                        active_list_key = None
                    elif v:
                        current[k] = _parse_inline_list(v)
                        active_list_key = None
                    else:
                        current[k] = []
                        active_list_key = k
                else:
                    active_list_key = None
                    current[k] = v.strip("\"'")
        i += 1

    if current is not None:
        entries.append(current)
    return entries, i


def normalize_slash_command_entries(
    raw_entries: Any,
    skill_id: str,
    skill_meta: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Normalizes raw slash_commands declarations into canonical UI & Fast-Path metadata."""
    if not isinstance(raw_entries, list):
        return []
    meta = skill_meta or {}
    normalized: List[Dict[str, Any]] = []

    for raw in raw_entries:
        if isinstance(raw, str):
            raw = {"command": raw}
        if not isinstance(raw, dict):
            continue
        cmd = format_slash_command(str(raw.get("command") or raw.get("cmd") or ""))
        if not cmd:
            continue

        raw_aliases = raw.get("aliases") or []
        if isinstance(raw_aliases, str):
            raw_aliases = _parse_inline_list(raw_aliases)
        aliases: List[str] = []
        for a in raw_aliases:
            fa = format_slash_command(str(a))
            if fa and fa != cmd and fa not in aliases:
                aliases.append(fa)

        title = str(raw.get("title") or meta.get("name") or skill_id).strip()
        description = str(raw.get("description") or meta.get("description") or "").strip()
        placeholder_hint = str(
            raw.get("placeholder_hint")
            or raw.get("placeholderHint")
            or raw.get("argument_hint")
            or raw.get("argumentHint")
            or f"输入 {cmd}"
        ).strip()
        badge = str(raw.get("badge") or "专项技能").strip()
        intent = str(raw.get("intent") or "").strip().lower()
        generative = _coerce_bool(raw.get("generative"), default=(intent == "generate"))
        raw_delivs = raw.get("deliverables")
        deliverables = (
            [str(d).strip().lower() for d in raw_delivs if str(d).strip()]
            if isinstance(raw_delivs, list)
            else list(meta.get("deliverables") or [])
        )

        normalized.append(
            {
                "command": cmd,
                "aliases": aliases,
                "title": title,
                "description": description,
                "placeholder_hint": placeholder_hint,
                "placeholderHint": placeholder_hint,
                "skill_id": skill_id,
                "skillId": skill_id,
                "badge": badge,
                "generative": generative,
                "intent": intent,
                "deliverables": deliverables,
                "scope": "personal",
            }
        )
    return normalized


def _build_builtin_index() -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    by_cmd: Dict[str, Dict[str, Any]] = {}
    by_token: Dict[str, Dict[str, Any]] = {}
    for sid, default_entries in BUILTIN_SKILL_SLASH_DEFAULTS.items():
        for raw in default_entries:
            cmd = format_slash_command(str(raw.get("command") or ""))
            aliases = [format_slash_command(str(a)) for a in (raw.get("aliases") or []) if format_slash_command(str(a))]
            ph = str(raw.get("placeholder_hint") or f"输入 {cmd}")
            entry = {
                "command": cmd,
                "aliases": aliases,
                "title": str(raw.get("title") or sid),
                "description": str(raw.get("description") or ""),
                "placeholder_hint": ph,
                "placeholderHint": ph,
                "skill_id": sid,
                "skillId": sid,
                "badge": str(raw.get("badge") or "专项技能"),
                "generative": bool(raw.get("generative", False)),
                "intent": str(raw.get("intent") or ""),
                "deliverables": list(raw.get("deliverables") or []),
                "scope": "personal",
            }
            cmd_tok = normalize_slash_token(cmd)
            by_cmd[cmd_tok] = entry
            by_token[cmd_tok] = entry
            for a in aliases:
                by_token[normalize_slash_token(a)] = entry
    return by_cmd, by_token


_BUILTIN_BY_CMD, _BUILTIN_BY_TOKEN = _build_builtin_index()


def collect_declared_slash_commands(
    available_skills: Optional[List[Dict[str, Any]]] = None,
    *,
    include_builtin_fallbacks: bool = True,
) -> List[Dict[str, Any]]:
    """Collects all personal-mode slash commands declared by skills (plus legacy defaults)."""
    from .skills import get_available_skills

    skills = available_skills if available_skills is not None else get_available_skills()
    registry: Dict[str, Dict[str, Any]] = {}
    covered_skills = set()

    for skill in skills:
        sid = str(skill.get("id") or "").strip()
        if not sid:
            continue
        declared = skill.get("slash_commands") or skill.get("slashCommands") or []
        if declared:
            covered_skills.add(sid)
            for entry in normalize_slash_command_entries(declared, sid, skill):
                key = normalize_slash_token(entry["command"])
                registry[key] = entry

    if include_builtin_fallbacks:
        skill_ids_present = {str(s.get("id") or "").strip() for s in skills}
        for cmd_tok, entry in _BUILTIN_BY_CMD.items():
            sid = entry["skill_id"]
            if sid in covered_skills:
                continue
            if available_skills is not None and sid not in skill_ids_present:
                continue
            if cmd_tok not in registry:
                registry[cmd_tok] = entry

    return list(registry.values())


def resolve_slash_command(
    query: str,
    available_skills: Optional[List[Dict[str, Any]]] = None,
) -> Optional[Dict[str, Any]]:
    """Resolves a user prompt's leading slash command against declared skill slash metadata in O(1)."""
    q = (query or "").strip()
    if not q.startswith(("/", "／")):
        return None
    parts = q.lstrip("/／").split()
    if not parts:
        return None
    token = parts[0].lower()

    if available_skills:
        for skill in available_skills:
            declared = skill.get("slash_commands") or skill.get("slashCommands") or []
            if not declared:
                continue
            for entry in declared:
                cmd_tok = normalize_slash_token(entry.get("command", ""))
                if token == cmd_tok:
                    return entry
                for a in entry.get("aliases") or ():
                    if token == normalize_slash_token(a):
                        return entry

    builtin = _BUILTIN_BY_TOKEN.get(token)
    if builtin is not None:
        if available_skills is None:
            return builtin
        sids = {str(s.get("id") or "").strip() for s in available_skills}
        if builtin["skill_id"] in sids:
            return builtin
    return None

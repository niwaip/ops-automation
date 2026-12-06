"""
Skills scanning, discovery and template retrieval for DeepSeek Harness.
"""

from pathlib import Path
from typing import Optional
from . import config as dsh_config
from .config import print_banner


def get_available_skills() -> list:
    """Returns list of available skills with metadata from both custom skills and system certified skills"""
    skills = []
    seen_ids = set()

    skill_search_dirs = [
        (Path(dsh_config.CUSTOM_SKILL_DIR), "custom"),
        (Path(dsh_config.SKILL_DIR), "certified")
    ]

    for s_dir, skill_type in skill_search_dirs:
        if not s_dir.exists():
            continue
        for item in sorted(s_dir.iterdir()):
            if not item.is_dir() or item.name.startswith(".") or item.name in seen_ids:
                continue
            skill_file = item / "SKILL.md" if (item / "SKILL.md").exists() else item / "README.md"
            manifest_file = item / "manifest.json"
            triggers = []
            tags = []
            slash_commands = []
            mode = ""
            category = ""
            if manifest_file.exists():
                try:
                    import json
                    with open(manifest_file, "r", encoding="utf-8") as mf:
                        m_data = json.load(mf)
                        raw_trig = m_data.get("triggers") or m_data.get("keywords") or []
                        if isinstance(raw_trig, list):
                            triggers.extend([str(t).strip().lower() for t in raw_trig if t])
                        raw_tags = m_data.get("tags") or []
                        if isinstance(raw_tags, list):
                            tags.extend([str(t).strip().lower() for t in raw_tags if t])
                        raw_slash = m_data.get("slash_commands") or m_data.get("slashCommands") or []
                        if isinstance(raw_slash, list):
                            slash_commands.extend(raw_slash)
                        if m_data.get("mode"):
                            mode = str(m_data["mode"]).strip().lower()
                        if m_data.get("category"):
                            category = str(m_data["category"]).strip().lower()
                except Exception:
                    pass

            # 内置标准技能契约缺省值
            default_deliv = []
            default_exec = False
            default_rounds = 3
            if item.name == "pdf":
                default_deliv = [".pdf"]
                default_exec = True
                default_rounds = 5
            elif item.name == "docx":
                default_deliv = [".docx"]
                default_exec = True
                default_rounds = 5
            elif item.name == "xlsx":
                default_deliv = [".xlsx"]
                default_exec = True
                default_rounds = 5
            elif item.name in ("guizang-ppt", "ppt"):
                default_deliv = [".html"]
                default_exec = True
                default_rounds = 4
            elif item.name == "pptx":
                default_deliv = [".pptx"]
                default_exec = True
                default_rounds = 5

            meta = {
                "id": item.name,
                "name": item.name,
                "description": "",
                "type": skill_type,
                "path": str(item),
                "triggers": triggers,
                "aliases": [item.name.lower()],
                "deliverables": default_deliv,
                "input_formats": [],
                "requires_execution": default_exec,
                "inspect_requires_execution": False,
                "pdf_vision_policy": "",
                "default_rounds": default_rounds,
                "tags": tags,
                "mode": mode,
                "category": category,
                "slash_commands": slash_commands,
            }
            if skill_file.exists():
                try:
                    with open(skill_file, "r", encoding="utf-8") as f:
                        content = f.read()
                        if content.startswith("---"):
                            parts = content.split("---", 2)
                            if len(parts) >= 3:
                                lines = parts[1].splitlines()
                                i = 0
                                current_block_key = None
                                block_lines = []

                                def flush_block():
                                    nonlocal current_block_key, block_lines
                                    if current_block_key in ("zh_description", "description") and block_lines:
                                        val = " ".join(l.strip() for l in block_lines if l.strip())
                                        if not meta["description"] or current_block_key == "zh_description":
                                            meta["description"] = val
                                    block_lines = []
                                    current_block_key = None

                                while i < len(lines):
                                    line = lines[i]
                                    stripped = line.strip()
                                    if not stripped or stripped.startswith("#"):
                                        i += 1
                                        continue

                                    if stripped.startswith("-") and current_block_key == "triggers":
                                        trig_item = stripped.lstrip("-").strip().strip("\"'").lower()
                                        if trig_item:
                                            meta["triggers"].append(trig_item)
                                        i += 1
                                        continue

                                    if stripped.startswith("-") and current_block_key == "deliverables":
                                        deliv_item = stripped.lstrip("-").strip().strip("\"'").lower()
                                        if deliv_item:
                                            meta["deliverables"].append(deliv_item)
                                        i += 1
                                        continue

                                    if stripped.startswith("-") and current_block_key == "input_formats":
                                        fmt_item = stripped.lstrip("-").strip().strip("\"'").lower()
                                        if fmt_item:
                                            meta["input_formats"].append(fmt_item)
                                        i += 1
                                        continue

                                    if stripped.startswith("-") and current_block_key == "tags":
                                        tag_item = stripped.lstrip("-").strip().strip("\"'").lower()
                                        if tag_item:
                                            meta["tags"].append(tag_item)
                                        i += 1
                                        continue

                                    if stripped.startswith("-") and current_block_key == "aliases":
                                        alias_item = stripped.lstrip("-").strip().strip("\"'").lower()
                                        if alias_item:
                                            meta["aliases"].append(alias_item)
                                        i += 1
                                        continue

                                    if (line.startswith("  ") or line.startswith("\t")) and current_block_key == "od":
                                        if ":" in stripped:
                                            sub_k, sub_v = stripped.split(":", 1)
                                            sub_k = sub_k.strip().lower()
                                            sub_v = sub_v.strip().strip("\"'").lower()
                                            if sub_k == "mode" and sub_v:
                                                meta["mode"] = sub_v
                                            elif sub_k == "category" and sub_v:
                                                meta["category"] = sub_v
                                        i += 1
                                        continue

                                    if (line.startswith("  ") or line.startswith("\t")) and current_block_key in ("description", "zh_description"):
                                        block_lines.append(stripped)
                                        i += 1
                                        continue

                                    flush_block()
                                    if ":" in line:
                                        k, v = line.split(":", 1)
                                        k = k.strip()
                                        v = v.strip().strip("\"'")
                                        if k == "name":
                                            if v:
                                                meta["aliases"].append(v.lower())
                                            if meta["name"] == item.name and v:
                                                meta["name"] = v
                                        elif k == "zh_name" and v:
                                            meta["name"] = v
                                        elif k in ("description", "zh_description"):
                                            if v in ("|", ">"):
                                                current_block_key = k
                                            elif v:
                                                if not meta["description"] or k == "zh_description":
                                                    meta["description"] = v
                                        elif k in ("triggers", "keywords"):
                                            if v.startswith("[") and v.endswith("]"):
                                                parts_trig = [t.strip().strip("\"'").lower() for t in v[1:-1].split(",") if t.strip()]
                                                meta["triggers"].extend(parts_trig)
                                            else:
                                                current_block_key = "triggers"
                                        elif k == "tags":
                                            if v.startswith("[") and v.endswith("]"):
                                                parts_tags = [t.strip().strip("\"'").lower() for t in v[1:-1].split(",") if t.strip()]
                                                meta["tags"].extend(parts_tags)
                                            else:
                                                current_block_key = "tags"
                                        elif k in ("aliases", "alias"):
                                            if v.startswith("[") and v.endswith("]"):
                                                parts_a = [t.strip().strip("\"'").lower() for t in v[1:-1].split(",") if t.strip()]
                                                meta["aliases"].extend(parts_a)
                                            else:
                                                current_block_key = "aliases"
                                        elif k == "deliverables":
                                            if v.startswith("[") and v.endswith("]"):
                                                parts_d = [t.strip().strip("\"'").lower() for t in v[1:-1].split(",") if t.strip()]
                                                meta["deliverables"] = parts_d
                                            else:
                                                meta["deliverables"] = []
                                                current_block_key = "deliverables"
                                        elif k == "input_formats":
                                            if v.startswith("[") and v.endswith("]"):
                                                parts_if = [t.strip().strip("\"'").lower() for t in v[1:-1].split(",") if t.strip()]
                                                meta["input_formats"] = parts_if
                                            else:
                                                meta["input_formats"] = []
                                                current_block_key = "input_formats"
                                        elif k == "mode":
                                            if v:
                                                meta["mode"] = v.lower()
                                        elif k == "category":
                                            if v:
                                                meta["category"] = v.lower()
                                        elif k == "od":
                                            current_block_key = "od"
                                        elif k == "requires_execution":
                                            meta["requires_execution"] = v.lower() in ("true", "1", "yes")
                                        elif k == "inspect_requires_execution":
                                            meta["inspect_requires_execution"] = v.lower() in ("true", "1", "yes")
                                        elif k == "pdf_vision_policy":
                                            if v:
                                                meta["pdf_vision_policy"] = v.lower()
                                        elif k == "forbid_fullpage_pdf_vision":
                                            if v.lower() in ("true", "1", "yes") and not meta["pdf_vision_policy"]:
                                                meta["pdf_vision_policy"] = "sliced_only"
                                        elif k == "execution_mode":
                                            meta["execution_mode"] = v.strip().strip("\"'").lower()
                                        elif k in ("slash_commands", "slashCommands"):
                                            from .skill_slash_registry import parse_slash_commands_from_frontmatter
                                            parsed_cmds, next_i = parse_slash_commands_from_frontmatter(lines, i)
                                            if parsed_cmds:
                                                meta["slash_commands"].extend(parsed_cmds)
                                            i = next_i
                                            continue
                                        elif k == "default_rounds":
                                            try:
                                                meta["default_rounds"] = int(v)
                                            except ValueError:
                                                pass
                                    i += 1
                                flush_block()
                                meta["tags"] = list(dict.fromkeys(meta["tags"]))

                        if not meta["description"] or meta["description"] in ["|", ">"]:
                            body = parts[2] if len(parts) >= 3 else content
                            for line in body.splitlines():
                                line_t = line.strip()
                                if not line_t.startswith("#") and not line_t.startswith("---") and not line_t.startswith(">") and line_t:
                                    meta["description"] = line_t[:120]
                                    break
                except Exception:
                    pass
            meta["triggers"] = list(dict.fromkeys(meta["triggers"]))
            meta["aliases"] = list(dict.fromkeys(meta["aliases"]))
            if meta["slash_commands"]:
                from .skill_slash_registry import normalize_slash_command_entries
                meta["slash_commands"] = normalize_slash_command_entries(meta["slash_commands"], item.name, meta)
            skills.append(meta)
            seen_ids.add(item.name)
    from .mcp_skill_catalog import available_mcp_skills
    skills.extend(s for s in available_mcp_skills() if s["id"] not in seen_ids)
    return skills


def cmd_skills(args):
    print_banner()
    skills = get_available_skills()
    if not skills:
        print(f"No skills installed in {dsh_config.SKILL_DIR} or {dsh_config.CUSTOM_SKILL_DIR}.")
        return

    custom_skills = [s for s in skills if s.get("type") == "custom"]
    certified_skills = [s for s in skills if s.get("type") == "certified"]

    if custom_skills:
        print(f"📂 User Custom Skills in {dsh_config.CUSTOM_SKILL_DIR} ({len(custom_skills)} installed):")
        for s in custom_skills:
            desc = f" - {s['description']}" if s['description'] else ""
            print(f" • {s['id']:<16} [{s['name']}]{desc}")
        print()

    print(f"🛡️ Certified Design & Productivity Skills in {dsh_config.SKILL_DIR} ({len(certified_skills)} installed):")
    for s in certified_skills:
        desc = f" - {s['description']}" if s['description'] else ""
        print(f" • {s['id']:<16} [{s['name']}]{desc}")


def read_skill(
    skill_name: str,
    prompt: Optional[str] = None,
    section: Optional[str] = None,
    max_chars: Optional[int] = None,
) -> str:
    """Reads skill documentation, style guide, and templates from CUSTOM_SKILL_DIR or SKILL_DIR with hierarchical progressive loading."""
    from .mcp_skill_catalog import read_mcp_skill
    from .skill_disclosure import build_layered_skill_body

    remote = read_mcp_skill(skill_name)
    if remote is not None:
        if max_chars or section:
            return build_layered_skill_body(
                skill_name, remote, prompt=prompt, section=section, max_chars=max_chars
            )["text"]
        return remote
    clean_name = skill_name.strip().lower()
    target_dir = None

    search_dirs = [Path(dsh_config.CUSTOM_SKILL_DIR), Path(dsh_config.SKILL_DIR)]
    for s_dir in search_dirs:
        if not s_dir.exists():
            continue
        for item in s_dir.iterdir():
            if item.is_dir() and (item.name.lower() == clean_name or clean_name in item.name.lower() or item.name.lower() in clean_name):
                target_dir = item
                break
        if target_dir:
            break

    if not target_dir:
        for s in get_available_skills():
            s_name = s.get("name", "").lower()
            s_id = s.get("id", "").lower()
            s_aliases = [str(a).lower() for a in s.get("aliases", [])]
            s_triggers = [str(t).lower() for t in s.get("triggers", [])]
            if clean_name in [s_name, s_id] or clean_name in s_aliases or clean_name in s_triggers:
                for s_dir in search_dirs:
                    cand = s_dir / s["id"]
                    if cand.exists() and cand.is_dir():
                        target_dir = cand
                        break
                if target_dir:
                    break

    if not target_dir:
        available = [s["id"] for s in get_available_skills()]
        return f"未找到技能 '{skill_name}'。可用技能列表: {', '.join(available)}"

    skill_file = target_dir / "SKILL.md" if (target_dir / "SKILL.md").exists() else target_dir / "README.md"
    if not skill_file.exists():
        return f"技能 '{target_dir.name}' 中未找到说明文档。"

    try:
        with open(skill_file, "r", encoding="utf-8") as f:
            content = f.read()

        body = content
        if content.startswith("---"):
            parts = content.split("---", 2)
            if len(parts) >= 3:
                body = parts[2].strip()

        resolved_dir = str(target_dir)
        for placeholder in ("{{SKILL_DIR}}", "${SKILL_DIR}", "{SKILL_DIR}"):
            if placeholder in body:
                body = body.replace(placeholder, resolved_dir)
        legacy_dir = f"{dsh_config.SKILL_DIR.rstrip('/')}/{target_dir.name}"
        if legacy_dir != resolved_dir and legacy_dir in body:
            body = body.replace(legacy_dir, resolved_dir)

        # 分层载入：统一经 skill_disclosure 按需加载 references 与章节切片
        layered = build_layered_skill_body(
            target_dir.name or clean_name,
            body,
            target_dir=target_dir,
            prompt=prompt,
            section=section,
            max_chars=max_chars,
        )

        sub_files = []
        _ignored_parts = {"__pycache__", ".pytest_cache", "tests", "node_modules", ".git"}
        for p in sorted(target_dir.rglob("*")):
            if not p.is_file() or p == skill_file or p.suffix.lower() in (".pyc", ".pyo"):
                continue
            rel = p.relative_to(target_dir)
            if any(part.startswith(".") or part in _ignored_parts for part in rel.parts):
                continue
            if "references" in rel.parts:
                continue
            if len(str(rel)) < 80:
                sub_files.append(str(rel))
        sub_files.sort(key=lambda s: (0 if s.startswith(("scripts/", "profiles/")) else 1, s))

        addon = ""
        if sub_files:
            addon = f"\n\n【技能附带资源与可用模版 (位于 {target_dir})】:\n" + "\n".join(f"- {f}" for f in sub_files[:15])

        return layered["text"] + addon
    except Exception as e:
        return f"读取技能失败: {e}"

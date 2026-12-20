"""
Built-in execution tools and dispatcher for DeepSeek Harness (dsh).
Coordinates web retrieval, office parsing, workspace file manipulation, and shell execution.
"""

import os
import sys
import re
import json
import time
import subprocess
import copy
from typing import Optional, Dict, Any
from pathlib import Path

from .config import WORKSPACE_DIR, PLUGIN_DIR
from .skills import read_skill

# Re-export submodules for 100% backward compatibility
from .web_tools import (
    CITY_PINYIN,
    check_deadline,
    assert_not_timed_out,
    fetch_weather,
    fetch_page,
    extract_query_freshness,
    normalize_search_query,
    decompose_search_queries,
    perform_web_search,
    perform_multi_web_search,
)

from .office_tools import (
    extract_docx_text,
    extract_xlsx_text,
    extract_pdf_text,
    extract_pptx_text,
)

from .file_tools import (
    scan_personal_knowledge,
    get_last_scanned_knowledge_files,
    inspect_image,
    read_workspace_file,
    patch_workspace_file,
    send_workspace_file,
)

from .reminder_tools import (
    create_personal_reminders,
    delete_personal_reminders,
    update_personal_reminder,
)
from .deliverable_contract import write_markdown_artifact, write_json_artifact
from .comparison_tool_schema import COMPARISON_TOOL
from .spreadsheet_analysis_schema import ANALYSIS_TOOL, ADVANCED_ANALYSIS_TOOL, ANALYSIS_CAPABILITIES, ANALYSIS_TOOL_NAMES
from .spreadsheet_context import STRUCTURE_TOOL, STRUCTURE_TOOL_NAME
from .spreadsheet_update.tools import SPREADSHEET_UPDATE_TOOL_DEFINITIONS
from .pdf_render_tool import PDF_RENDER_TOOL
from .pdf_preview_tool import PDF_PREVIEW_TOOL
from .docx_render_tool import DOCX_RENDER_TOOL
from .mcp_tools import MCP_TOOLS, MCP_TOOL_NAMES, execute_mcp_tool

SANDBOX_TOOLS = [
    *MCP_TOOLS,
    DOCX_RENDER_TOOL,
    PDF_RENDER_TOOL,
    PDF_PREVIEW_TOOL,
    STRUCTURE_TOOL,
    COMPARISON_TOOL,
    ADVANCED_ANALYSIS_TOOL,
    *ANALYSIS_CAPABILITIES,
    *SPREADSHEET_UPDATE_TOOL_DEFINITIONS,
    {
        "type": "function",
        "function": {
            "name": "weather",
            "description": "查询指定城市或地区的实时气象、气温、风力及多日天气预报",
            "parameters": {
                "type": "object",
                "properties": {
                    "city": {
                        "type": "string",
                        "description": "城市中文名称或拼音，例如 '北京', '上海', '深圳', 'Guangzhou'"
                    }
                },
                "required": ["city"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "使用联网搜索引擎检索实时新闻、事实数据、最新热点及技术文档",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "搜索关键词或短语"
                    },
                    "freshness": {
                        "type": "string",
                        "enum": ["day", "week", "month", "year"],
                        "description": "可选时间窗口硬过滤：day(近1天), week(近1周), month(近30天/1月), year(近1年)"
                    }
                },
                "required": ["query"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "fetch_page",
            "description": "读取并提取公开网页或 URL 的正文内容（Markdown 格式）",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "网页 URL 地址，例如 'https://example.com'"
                    }
                },
                "required": ["url"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "读取工作区文件或检索结果中的 personal-knowledge:// 个人资料原件。支持行号续读；本地PDF可按页或bbox复核，页码/区域与行号不可混用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "文件路径或文件名，例如 'report.md' 或 'src/index.ts'"
                    },
                    "start_line": {
                        "type": "integer",
                        "description": "起始行号（可选，从1开始计数，用于分片读取长文件）"
                    },
                    "end_line": {
                        "type": "integer",
                        "description": "结束行号（可选，包含该行，用于分片读取长文件）"
                    },
                    "start_page": {
                        "type": "integer", "minimum": 1,
                        "description": "PDF起始页，从1开始。仅给此值时读取该单页。"
                    },
                    "end_page": {
                        "type": "integer", "minimum": 1,
                        "description": "PDF结束页，包含该页；与start_page指定连续范围。"
                    },
                    "bbox": {
                        "type": "array", "items": {"type": "number"},
                        "minItems": 4, "maxItems": 4,
                        "description": "PDF单页区域[x0,top,x1,bottom]，单位为PDF点，左上为原点。必须指定单个start_page；可使用正文区域标注的坐标。"
                    },
                    "sheet": {
                        "type": "string",
                        "description": "工作表名称（可选，用于直接定位 Excel 工作表，如 '交易明细'）"
                    },
                    "range": {
                        "type": "string",
                        "description": "单元格区域（可选，用于直接切片读取 Excel 区域，如 'A4:K50' 或 '交易明细!A4:K50'）"
                    }
                },
                "required": ["file_path"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "patch_file",
            "description": "对沙箱工作区中的文本或代码文件进行精准局部替换修改（无需全量重写文件，杜绝大文件截断与写坏）",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "待修改的文件路径或文件名"
                    },
                    "target_text": {
                        "type": "string",
                        "description": "待替换的目标原文本（需精确匹配原文内容，包含换行与缩进）"
                    },
                    "replacement_text": {
                        "type": "string",
                        "description": "替换后的新文本内容"
                    }
                },
                "required": ["file_path", "target_text", "replacement_text"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "write_markdown",
            "description": "将最终 Markdown 正文安全写入沙箱工作区的 .md 文件，并返回可下载的文件产物",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "工作区内的 Markdown 文件名，例如 latest_ai_news.md"
                    },
                    "content": {
                        "type": "string",
                        "description": "需要写入文件的完整 Markdown 正文"
                    }
                },
                "required": ["file_path", "content"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "write_json",
            "description": "将结构化数据或 JSON 文本安全校验并格式化写入沙箱工作区的 .json 文件。写入前会自动进行完整的 JSON 语法校验（检查引号转义、括号闭合与多余逗号），确保生成的 JSON 文件 100% 合法可用",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "工作区内的 JSON 文件名或路径，例如 translation_output.json"
                    },
                    "content": {
                        "type": ["string", "object", "array"],
                        "description": "要写入的 JSON 内容（支持 JSON 格式字符串，或直接传递对象/数组）"
                    },
                    "indent": {
                        "type": "integer",
                        "description": "格式化缩进空格数，默认为 2"
                    }
                },
                "required": ["file_path", "content"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "bash",
            "description": "在沙箱隔离 Linux 环境执行 Shell 命令行指令（如 python3, curl, jq, git, cat 等）",
            "parameters": {
                "type": "object",
                "properties": {
                    "cmd": {
                        "type": "string",
                        "description": "要执行的 Shell 命令行指令"
                    }
                },
                "required": ["cmd"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "scan_knowledge",
            "description": "检索个人空间统一管理的资料原件和标签，返回来源链接及可供 read_file 继续读取的资料标识。",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string", "description": "要检索的主题；省略时浏览个人资料"}}
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "read_skill",
            "description": "读取系统专业技能指南或 PPT 设计规范模板",
            "parameters": {
                "type": "object",
                "properties": {
                    "skill_name": {
                        "type": "string",
                        "description": "技能名称，例如 'guizang-ppt'"
                    },
                    "section": {
                        "type": "string",
                        "description": "可选：按需展开的细则模块或章节标题（例如 xlsx 的 'translation'、'audit'、'generation'、'inspection'）"
                    }
                },
                "required": ["skill_name"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "send_file",
            "description": "将沙箱生成的文件直接推送/发送到用户的即时通讯（微信/网页）客户端",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "要发送的文件路径或文件名"
                    },
                    "comment": {
                        "type": "string",
                        "description": "发送给用户的留言或说明"
                    }
                },
                "required": ["file_path"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "vision_inspect",
            "description": "识别图片、扫描件/OCR或图片占比高的PDF，以及用户明确要求的图表/版式。普通文本PDF须优先用read_file分段阅读，不能因为文本截断改用视觉。每次PDF最多4页，按实际返回页码继续读取。",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "待分析的图片或 PDF 文件名或路径，例如 'screenshot.png' 或 'doc.pdf'"
                    },
                    "page": {
                        "type": ["integer", "string"],
                        "description": "可选。PDF页码或连续范围，例如1、'1-4'、'5-8'；每次最多4页，超过会拒绝。all仅请求开头最多4页，并不代表全文。"
                    },
                    "prompt": {
                        "type": "string",
                        "description": "针对该图片或页面的具体分析指令或问题"
                    },
                    "crop_box": {
                        "type": "array",
                        "items": {"type": "number"},
                        "minItems": 4,
                        "maxItems": 4,
                        "description": "可选。归一化局部裁剪区域 [x0, y0, x1, y1]，范围 0~1，用于放大识别密集表格的局部区块"
                    },
                    "header_box": {
                        "type": "array",
                        "items": {"type": "number"},
                        "minItems": 4,
                        "maxItems": 4,
                        "description": "可选。归一化顶部列头参考带 [x0, y0, x1, y1]，与 crop_box 联合拼接以保留列对齐"
                    },
                    "stub_box": {
                        "type": "array",
                        "items": {"type": "number"},
                        "minItems": 4,
                        "maxItems": 4,
                        "description": "可选。归一化左侧行名参考带 [x0, y0, x1, y1]，与 crop_box 联合拼接以保留行对齐"
                    }
                },
                "required": ["file_path"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "pdf_zone_extract",
            "description": "按通用文档视觉领域知识配置对单份或多份扫描版 PDF 执行受控并发分区高清提取、反幻觉契约校验与跨文档来源溯源对齐；未命中任何领域配置的陌生 PDF 会平滑回退通用视觉解析路径。",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_paths": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "待提取的一份或多份 PDF 文件名或工作区相对路径列表"
                    },
                    "profile_id": {
                        "type": "string",
                        "description": "可选。显式指定已注册的领域视觉知识配置 ID；留空时自动按文件名与版面指纹匹配"
                    },
                    "zone_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "可选。仅提取指定的分区 ID 列表，默认提取全部配置分区"
                    },
                    "prompt": {
                        "type": "string",
                        "description": "可选。补充聚焦的提取关注点"
                    },
                    "max_concurrency": {
                        "type": "integer",
                        "description": "可选。最大受控并发提取工作线程数（默认按领域配置或 <= 4）"
                    }
                },
                "required": ["file_paths"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "image_gen",
            "description": "使用生图插件/生图模型生成或编辑图片文件",
            "parameters": {
                "type": "object",
                "properties": {
                    "prompt": {
                        "type": "string",
                        "description": "详细的生图或修图英文/中文提示词"
                    },
                    "aspect_ratio": {
                        "type": "string",
                        "description": "生成图片的宽高比，如 '16:9', '1:1', '4:3', '9:16' 等"
                    },
                    "output_filename": {
                        "type": "string",
                        "description": "期望保存的图片文件名，例如 'hero_banner.png'"
                    }
                },
                "required": ["prompt"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "create_reminders",
            "description": "为用户创建单次或多个定时/定期日程与提醒事项（如观看赛事、会议开会、运维点检、待办等）。根据上下文给出的具体日期、时间和项目，自动提取并计算准确的未来时间（ISO 8601格式，默认 Asia/Shanghai 时区）并创建提醒。已连接微信时默认同步微信推送。",
            "parameters": {
                "type": "object",
                "properties": {
                    "reminders": {
                        "type": "array",
                        "description": "待创建的提醒事项列表",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {
                                    "type": "string",
                                    "description": "提醒标题，简要概括事项，例如 'WSBK WorldSSP300 排位赛'"
                                },
                                "message": {
                                    "type": "string",
                                    "description": "提醒详细内容与说明，例如 'WSBK WorldSSP300 排位赛（决定发车位）即将开始，比赛时间 19:10 - 19:35'"
                                },
                                "run_at": {
                                    "type": "string",
                                    "description": "一次性提醒的未来时间（ISO 8601 格式，例如 '2026-09-25T19:10:00+08:00' 或提前5分钟 '2026-09-25T19:05:00+08:00'）"
                                },
                                "cron_expression": {
                                    "type": "string",
                                    "description": "循环提醒的五段式 Cron 表达式（可选，如 '0 9 * * 1-5'，与 run_at 二选一）"
                                },
                                "send_wechat": {
                                    "type": "boolean",
                                    "description": "是否同步发送至微信。已配置微信时默认为 true"
                                }
                            },
                            "required": ["title", "message"]
                        }
                    }
                },
                "required": ["reminders"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "update_reminder",
            "description": "修改或调整已有日程/提醒事项的时间、周期、内容或状态（如“把周报提醒改到5点”）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "reminder_id": {
                        "type": "string",
                        "description": "待修改的提醒事项 ID（若已知）"
                    },
                    "title": {
                        "type": "string",
                        "description": "待修改的提醒标题或事项名称（用于匹配，例如 '周报提醒'）"
                    },
                    "run_at": {
                        "type": "string",
                        "description": "调整后的新提醒时间（ISO 8601 格式，必须是将来的时间，例如 '2026-09-26T17:00:00+08:00'）"
                    },
                    "cron_expression": {
                        "type": "string",
                        "description": "调整后的新重复周期（Cron 表达式，与 run_at 二选一）"
                    },
                    "message": {
                        "type": "string",
                        "description": "修改后的提醒详情内容（可选）"
                    },
                    "send_wechat": {
                        "type": "boolean",
                        "description": "是否同步发送至微信推送（可选）"
                    },
                    "is_active": {
                        "type": "boolean",
                        "description": "提醒是否启用（true 为启用，false 为暂停）"
                    }
                }
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "delete_reminder",
            "description": "删除、取消或移除用户已设置的定时/定期日程提醒（如“删除开会提醒”、“取消周报待办”）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "reminder_id": {
                        "type": "string",
                        "description": "待删除的提醒 ID（若已知）"
                    },
                    "title": {
                        "type": "string",
                        "description": "待删除的提醒标题或关键词（例如 '开会'、'周报提醒'）"
                    }
                }
            }
        }
    }
]


def get_sandbox_tools(available_skills: Optional[list] = None, allowed_names: Optional[set] = None) -> list:
    """Returns dynamically enriched sandbox tools, optionally reduced to an intent-specific allowlist."""
    tools = copy.deepcopy(SANDBOX_TOOLS)
    if allowed_names:
        tools = [
            tool for tool in tools
            if tool.get("function", {}).get("name") in allowed_names
        ]
    for tool in tools:
        fn = tool.get('function', {})
        if fn.get('name') == 'render_pdf':
            fn['parameters']['properties']['output_path']['description'] = (
                f'目标 PDF 路径，必须在工作区 {WORKSPACE_DIR} 内；可使用相对文件名 handout.pdf')
    try:
        if available_skills is None:
            from .skills import get_available_skills
            available_skills = get_available_skills()
        skill_ids = [s["id"] for s in available_skills if isinstance(s, dict) and "id" in s]
        if skill_ids:
            for t in tools:
                fn = t.get("function", {})
                if fn.get("name") == "read_skill":
                    props = fn.get("parameters", {}).get("properties", {}).get("skill_name", {})
                    props["enum"] = skill_ids
                    props["description"] = f"待读取的技能标识，系统当前已注册: {', '.join(skill_ids)}"
                    break
    except Exception:
        pass
    return tools


def execute_tool(tool_name: str, params: dict, deadline: Optional[float] = None) -> str:
    """Executes the requested tool inside sandbox or network scraper, bound by task deadline"""
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Task total execution deadline exceeded before tool invocation")
    else:
        remaining = None

    name_clean = re.sub(r'^[a-zA-Z0-9_\-]+[:.]', '', tool_name.strip()).lower()
    if name_clean in MCP_TOOL_NAMES:
        return execute_mcp_tool(name_clean, params, deadline)
    if name_clean == "search_web":
        name_clean = "web_search"
    res = ""

    if name_clean == 'render_docx':
        from .docx_render_tool import render_docx
        from .config import SKILL_DIR
        return render_docx(params, WORKSPACE_DIR, SKILL_DIR, deadline,
                           user_prompt=os.environ.get('DSH_LAST_USER_PROMPT', ''))

    elif name_clean == 'render_pdf':
        from .pdf_render_tool import render_pdf
        from .config import SKILL_DIR
        return render_pdf(params, WORKSPACE_DIR, SKILL_DIR, deadline,
                          user_prompt=os.environ.get('DSH_LAST_USER_PROMPT', ''))

    elif name_clean == 'inspect_pdf_page':
        from .pdf_preview_tool import inspect_pdf_page
        return inspect_pdf_page(params, WORKSPACE_DIR, deadline)

    elif name_clean in {'plan_spreadsheet_update', 'execute_spreadsheet_update', 'get_spreadsheet_update_status'}:
        from .spreadsheet_update.tools import dispatch_update_tool
        return dispatch_update_tool(name_clean, params)

    elif name_clean in ["weather", "get_weather", "query_weather"]:
        city = (
            params.get("city") or
            params.get("location") or
            params.get("query") or
            (str(list(params.values())[0]) if params else "上海")
        )
        res = fetch_weather(str(city), deadline=deadline)

    elif name_clean in ["web_search", "search_web", "search", "google_search", "bing_search", "modsearch"]:
        query = (
            params.get("__search_query") or
            params.get("query") or
            params.get("q") or
            params.get("search_query") or
            params.get("keyword") or
            ""
        )
        if not query and params:
            query = str(list(params.values())[0])
        freshness = params.get("freshness") or params.get("time_range") or params.get("time_window")
        res = perform_web_search(query, freshness=freshness, deadline=deadline, structured=True)

    elif name_clean in ["write_markdown", "write_md", "save_markdown"]:
        file_path = params.get("file_path") or params.get("path") or params.get("filename") or "result.md"
        content = params.get("content") or params.get("markdown") or params.get("text") or ""
        # 智能重定向：若模型误用 write_markdown 写入 json 文件，自动转由 write_json 校验并写入
        if str(file_path).lower().endswith(".json"):
            try:
                res = write_json_artifact(WORKSPACE_DIR, str(file_path), content)
            except Exception as e:
                from .tool_result import ToolResult, TextToolOutput
                error = ToolResult.error('json_validation_failed', f"写入 JSON 文件失败: {e}",
                                         provenance={'tool': name_clean})
                res = TextToolOutput(error.render_text(), error)
        else:
            try:
                res = write_markdown_artifact(WORKSPACE_DIR, str(file_path), str(content))
            except Exception as e:
                from .tool_result import ToolResult, TextToolOutput
                error = ToolResult.error('artifact_write_failed', f"写入 Markdown 文件失败: {e}",
                                         provenance={'tool': name_clean})
                res = TextToolOutput(error.render_text(), error)

    elif name_clean in ["write_json", "save_json", "create_json"]:
        file_path = params.get("file_path") or params.get("path") or params.get("filename") or "data.json"
        content = params.get("content") if "content" in params else (params.get("json") or params.get("data") or "")
        indent = int(params.get("indent") or 2)
        try:
            res = write_json_artifact(WORKSPACE_DIR, str(file_path), content, indent=indent)
        except Exception as e:
            from .tool_result import ToolResult, TextToolOutput
            error = ToolResult.error('json_validation_failed', f"写入 JSON 文件失败: {e}",
                                     provenance={'tool': name_clean})
            res = TextToolOutput(error.render_text(), error)

    elif name_clean in ["fetch_page", "read_url", "web_fetch", "curl_page", "browse", "get_page", "page_fetch"]:
        url = (
            params.get("url") or
            params.get("link") or
            params.get("href") or
            (str(list(params.values())[0]) if params else "")
        )
        res = fetch_page(str(url), deadline=deadline)

    elif name_clean == "compare_spreadsheet_columns":
        from .table_comparison import execute_column_comparison
        res = execute_column_comparison(params, deadline=deadline)

    elif name_clean == STRUCTURE_TOOL_NAME:
        from .spreadsheet_context import execute_spreadsheet_structure
        res = execute_spreadsheet_structure(params, deadline=deadline)

    elif name_clean == "report_informational_spreadsheet":
        from .spreadsheet_informational import execute_informational_spreadsheet
        res = execute_informational_spreadsheet(params, deadline=deadline)

    elif name_clean == "analyze_spreadsheet" or name_clean in ANALYSIS_TOOL_NAMES:
        from .spreadsheet_analysis import execute_spreadsheet_analysis
        if name_clean == "validate_spreadsheet_rows":
            params = {**params,"profile_tables":True}
        if name_clean=='aggregate_spreadsheet' and 'value_field' in params:
            from .spreadsheet_update.aggregation_api import execute_aggregation
            res=execute_aggregation(params,deadline=deadline)
        else:
            res = execute_spreadsheet_analysis(params, deadline=deadline)

    elif name_clean in ["read_file", "cat", "view_file", "read_doc", "parse_file", "open_file", "read"]:
        fpath = (
            params.get("file_path") or
            params.get("file") or
            params.get("path") or
            params.get("filename") or
            params.get("name") or
            (str(list(params.values())[0]) if params else "")
        )
        fpath_str = str(fpath).strip()
        if fpath_str.lower().startswith(('http://', 'https://')):
            # 模型误将网络 URL 当作本地文件传入 read_file，智能重定向至 fetch_page 网页抓取
            return fetch_page(fpath_str, deadline=deadline)
        s_line = params.get("start_line") or params.get("start") or params.get("offset")
        e_line = params.get("end_line") or params.get("end") or params.get("limit")
        try:
            s_val = int(s_line) if s_line is not None else None
        except (ValueError, TypeError):
            s_val = None
        try:
            e_val = int(e_line) if e_line is not None else None
        except (ValueError, TypeError):
            e_val = None
        prompt_val = params.get("prompt") or params.get("query") or params.get("instruction") or None
        if Path(str(fpath)).suffix.lower() == '.pdf':
            # Do not turn an invalid explicit PDF selection into an implicit full read.
            s_val = params.get('start_line', s_val)
            e_val = params.get('end_line', e_val)
        sheet_val = params.get("sheet") or params.get("sheet_name") or None
        range_val = params.get("range") or params.get("cell_range") or None
        current_model = os.environ.get("DSH_MODEL") or None
        from .document_reading_budget import read_budget
        res = read_workspace_file(
            str(fpath),
            max_chars=read_budget(),
            start_line=s_val,
            end_line=e_val,
            deadline=deadline,
            model_name=current_model,
            prompt=prompt_val,
            sheet_name=sheet_val,
            cell_range=range_val,
            start_page=params.get('start_page'),
            end_page=params.get('end_page'),
            bbox=params.get('bbox'),
        )

    elif name_clean in ["patch_file", "replace_content", "patch", "edit_file", "replace_in_file"]:
        fpath = (
            params.get("file_path") or
            params.get("file") or
            params.get("path") or
            params.get("filename") or
            ""
        )
        target_text = (
            params.get("target_text") or
            params.get("target") or
            params.get("old_text") or
            params.get("match") or
            ""
        )
        replacement_text = (
            params.get("replacement_text")
            if "replacement_text" in params
            else params.get("replacement", params.get("new_text", ""))
        )
        res = patch_workspace_file(str(fpath), str(target_text), str(replacement_text))

    elif name_clean in ["vision_inspect", "inspect_image", "image_inspect", "read_image", "ocr", "view_image", "analyze_image"]:
        fpath = (
            params.get("file_path") or
            params.get("image_path") or
            params.get("path") or
            params.get("file") or
            params.get("filename") or
            (str(list(params.values())[0]) if params else "")
        )
        prompt = params.get("prompt") or params.get("instruction") or params.get("query") or ""
        page = params.get("page") or params.get("page_number") or params.get("page_no") or params.get("pages")
        current_model = os.environ.get("DSH_MODEL") or None
        from .telemetry import get_active_telemetry
        res = inspect_image(
            str(fpath),
            prompt,
            page=page,
            deadline=deadline,
            model_name=current_model,
            telemetry=get_active_telemetry(),
            crop_box=params.get("crop_box"),
            header_box=params.get("header_box"),
            stub_box=params.get("stub_box"),
        )

    elif name_clean in ["pdf_zone_extract", "extract_pdf_zones"]:
        from .multi_pdf_zone_engine import run_pdf_zone_extract_tool
        from .telemetry import get_active_telemetry
        raw_paths = params.get("file_paths") or params.get("files") or params.get("file_path") or []
        if isinstance(raw_paths, str):
            raw_paths = [p.strip() for p in raw_paths.split(",") if p.strip()]
        res = run_pdf_zone_extract_tool(
            raw_paths,
            profile_id=params.get("profile_id"),
            zone_ids=params.get("zone_ids"),
            prompt=params.get("prompt") or params.get("query") or "",
            max_concurrency=params.get("max_concurrency"),
            deadline=deadline,
            model_name=os.environ.get("DSH_MODEL") or None,
            telemetry=get_active_telemetry(),
        )

    elif name_clean in ["bash", "cmd", "terminal", "sh", "exec"]:
        cmd = params.get("cmd") or params.get("command") or ""
        if not cmd and params:
            cmd = str(list(params.values())[0])
        from .shell_tools import execute_shell
        res = execute_shell(cmd, WORKSPACE_DIR, deadline)

    elif name_clean in ["knowledge_search", "scan_knowledge"]:
        if os.environ.get("DSH_KNOWLEDGE_ENABLED") == "0":
            return "【提示】当前个人会话未开启知识库检索选项。如需检索个人知识库，请在输入框工具栏开启【知识】开关。"
        q = (params.get("query") or params.get("prompt") or params.get("keyword")) if params else None
        res = scan_personal_knowledge(prompt=q)

    elif name_clean in ["read_skill", "get_skill", "load_skill", "use_skill", "skill"]:
        skill_name = (
            params.get("skill_name") or
            params.get("name") or
            params.get("skill") or
            (str(list(params.values())[0]) if params else "")
        )
        section = params.get("section") or params.get("chapter") or None
        prompt_hint = params.get("prompt") or None
        res = read_skill(skill_name, prompt=prompt_hint, section=section)

    elif name_clean in ["send_file", "send_workspace_file", "send_to_user", "send_to_wechat", "send_document", "deliver_file", "push_file"]:
        fpath = (
            params.get("file_path") or
            params.get("file") or
            params.get("path") or
            params.get("filename") or
            params.get("name") or
            (str(list(params.values())[0]) if params else "")
        )
        comment = params.get("comment") or params.get("desc") or params.get("message") or ""
        res = send_workspace_file(str(fpath), str(comment))

    elif name_clean in ["image_gen", "generate_image", "text_to_image", "draw_image", "paint"]:
        plugin_file = Path(PLUGIN_DIR) / "image_gen.py"
        if plugin_file.exists():
            gen_to = max(1.0, min(35.0, remaining)) if remaining is not None else 35.0
            try:
                proc = subprocess.run(
                    [sys.executable, str(plugin_file), json.dumps(params)],
                    text=True,
                    capture_output=True,
                    timeout=gen_to
                )
                res = proc.stdout.strip() or proc.stderr.strip()
            except subprocess.TimeoutExpired:
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError("Task total execution deadline exceeded during image generation")
                res = f"生图执行超时 ({gen_to:.1f}s)"
            except Exception as e:
                res = f"生图插件执行异常: {e}"
        else:
            res = "【系统提示】当前对话模型具备多模态视觉理解能力（支持识图分析），但不支持原生图像生成/绘图（Text-to-Image）。如需生成图片文件，需在平台接入生图模型（如 Imagen / DALL-E / Flux / ComfyUI）。"

    elif name_clean in [
        "create_reminders", "create_reminder", "set_reminder", "set_reminders",
        "add_reminder", "add_reminders", "remind", "reminder"
    ]:
        res = create_personal_reminders(**params)

    elif name_clean in [
        "delete_reminder", "delete_reminders", "remove_reminder", "remove_reminders",
        "cancel_reminder", "cancel_reminders", "clear_reminder"
    ]:
        res = delete_personal_reminders(**params)

    elif name_clean in [
        "update_reminder", "update_reminders", "modify_reminder", "edit_reminder", "change_reminder"
    ]:
        res = update_personal_reminder(**params)

    else:
        raw_tool_name = str(tool_name or "").strip()
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", raw_tool_name):
            res = f"非法工具名称: {tool_name}"
        else:
            plugin_dir_resolved = Path(PLUGIN_DIR).resolve()
            plugin_file = (plugin_dir_resolved / f"{raw_tool_name}.py").resolve()
            if not plugin_file.is_relative_to(plugin_dir_resolved) or not plugin_file.is_file():
                res = f"未识别工具名称: {tool_name}"
            else:
                plug_to = max(0.5, min(20.0, remaining)) if remaining is not None else 20.0
                try:
                    proc = subprocess.run(
                        [sys.executable, str(plugin_file), json.dumps(params)],
                        text=True,
                        capture_output=True,
                        timeout=plug_to
                    )
                    res = proc.stdout.strip() or proc.stderr.strip()
                except subprocess.TimeoutExpired:
                    if deadline is not None and time.monotonic() >= deadline:
                        raise TimeoutError(f"Task total execution deadline exceeded during plugin {tool_name}")
                    res = f"插件执行超时 ({plug_to:.1f}s): {tool_name}"
                except Exception as e:
                    res = f"插件执行异常: {e}"

    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError(f"Task total execution deadline exceeded after tool {tool_name}")

    return res

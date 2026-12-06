"""Runtime Tool Layering and Progressive JIT Pruning for DeepSeek Harness (dsh).

Implements Layer 2 Intent & Domain Tool Pruning:
Filters down from the full 28-tool sandbox surface to a minimal, high-signal
capability set (typically 4-7 tools) tailored specifically to the admitted domain
and task intent. Eliminates prompt token bloat, reduces prefill TTFT latency by ~80%,
and prevents cognitive noise or hallucinated tool calls.
"""

import os
import re
from pathlib import Path
from typing import Any, Optional, Set

from .analysis_request_text import has_attachment_envelope, user_instruction
from .spreadsheet_context import STRUCTURE_TOOL_NAME
from .tools import get_sandbox_tools
from .skill_router import is_network_search_forbidden, is_term_negated, is_text_only_request
from .pdf_workflow import is_retrieval_pdf_task, is_template_pdf_task
from .docx_workflow import is_retrieval_docx_task, is_template_docx_task
from .intent_contract import is_modify_intent_requested
from .deliverable_contract import requests_markdown_artifact
from .spreadsheet_analysis_evidence import has_spreadsheet_analysis_input


WEATHER_RE = re.compile(
    r'(?:天气|气象|天气预报|查天气|实时天气|降雨|降水|下雨|暴雨|大雨|阵雨|下雪|暴雪|气温|多云|晴天|阴天|'
    r'降温天气|大幅降温|寒潮降温|'
    r'\bweather\b|\bforecast\b|\bweather\s+forecast\b|\brain(?:ing|y)?\b|\bsnow(?:ing|y)?\b)',
    re.IGNORECASE,
)
REMINDER_RE = re.compile(r'(提醒|闹钟|待办|日程|remind\s+me|reminder|alarm)', re.I)


def is_weather_inquiry(prompt: str, skill_res: Any = None) -> bool:
    """Accurately distinguishes genuine weather inquiry intents from document formatting fields (e.g. '时间天气记录卡')."""
    if not prompt or not isinstance(prompt, str):
        return False
    lower = prompt.lower()
    if is_network_search_forbidden(lower):
        return False
    # 消除文档模板、排版表头中的假阳性（如“时间天气、地点、有趣发现四项记录卡”、“表格列：天气状况”）
    if re.search(r'(?:字段|表头|列名|记录卡|栏目|项目)[：:\s]*.*(?:时间)?天气', prompt) or '时间天气' in prompt:
        return False
    # 如果是文档/代码/文件生成任务，且用户未显式要求查询或插入实时天气数据
    is_gen = getattr(skill_res, 'is_generate_intent', False) or getattr(skill_res, 'skill_id', None) in {'pdf', 'docx', 'xlsx', 'pptx'}
    has_explicit_weather_query = bool(re.search(
        r'(?:查|查看|查询|获取|搜|看下|告诉我).*(?:天气|气温|气象|预报)|(?:今天|明天|后天|实时|当前|近期).*(?:天气|气温)|(?:天气|气温|预报).*(?:怎么样|如何)',
        lower
    ))
    if is_gen and not has_explicit_weather_query:
        return False
    # 真实的天气查询句式匹配
    weather_query_patterns = [
        r'(?:查|查看|查询|告诉我|看下|搜下|了解|关注).*(?:天气|气温|预报|下雨|降水|降雪)',
        r'(?:今天|明天|后天|本周|当前|实时|近期|周末).*(?:天气|气温|下雨|下雪|晴天|阴天|气象)',
        r'(?:天气|气温|气象预报|天气预报).*(?:怎么样|如何|好不好|多少度|冷不冷|热不热|预测)',
        r'(?:会|会否|是否|有没有).*(?:下雨|下雪|降温|降水)',
        r'\bweather\b.*\b(?:in|at|for|today|tomorrow)\b',
    ]
    return any(re.search(pat, prompt, re.I) for pat in weather_query_patterns) or bool(WEATHER_RE.search(prompt) and not is_gen)


def is_document_translation_task(prompt: str, skill_res: Any = None) -> bool:
    """Checks whether the task is an existing document/presentation multi-language translation task.

    Requires an actual target document/file deliverable or uploaded attachment.
    In these tasks, the execution pattern is deterministic:
    extract strings -> read JSON -> translate & write JSON -> rebuild target document.
    Exposing tools outside {bash, read_file, write_json} creates cognitive noise,
    wastes schema tokens (~1,500 chars / ~370+ tokens), and induces hallucinated tool calls (e.g. write_markdown).
    """
    if not prompt or not isinstance(prompt, str):
        return False

    # 0. 优先遵从 LLM as a Judge 产出的意图契约：纯对话输出模式绝不作为文档翻译处理
    admission = getattr(skill_res, "admission", None) or {}
    request = user_instruction(prompt)
    if admission.get("output_mode") == "conversation" and not admission.get("artifact_types"):
        return False
    if is_text_only_request(request, intent=admission):
        return False

    lower = request.lower()
    is_trans = bool(re.search(
        r'翻译|日文版|日语版|英文版|法文版|德文版|俄文版|韩文版|西文版|本地化|多语言|\btranslat(?:e|ion)\b|\blocaliz(?:e|ation)\b',
        lower
    ))
    if not is_trans:
        return False

    # 纯咨询/探讨/教程/建议类问题，排除在落地生成流水线外
    if re.search(r'(?:介绍|讲解|有哪些|注意事项|建议|攻略|指南|教程|怎么做|如何做)', lower) and not re.search(r'(?:帮我|给我|生成|输出|制作|落地|执行|导出)', lower):
        return False

    delivs = [str(d).lower() for d in (getattr(skill_res, "deliverables", None) or [])]
    has_doc_deliverable = any(d.endswith(('.pptx', '.ppt', '.docx', '.doc', '.xlsx', '.xls', '.pdf')) for d in delivs)
    skill_id = getattr(skill_res, "skill_id", "") or ""

    has_attachment = has_attachment_envelope(prompt) or bool(getattr(skill_res, "source_formats", None))
    has_explicit_file_target = bool(re.search(
        r'(?:导出|生成|保存为|另存为|制作|落地)\s*(?:文件|文档|表格|ppt|pptx|word|docx|excel|xlsx|pdf)',
        lower
    )) or bool(re.search(r'\.(?:xlsx?|docx?|pptx?|pdf)\b', lower))

    # 必须存在真实的实体附件，或者明确的落地文件交付物，绝不能仅凭 prompt 中出现“文档/文件”等引用词就下发 bash
    return bool(has_doc_deliverable or (has_attachment and (skill_id in ('pptx', 'docx', 'xlsx', 'presentation') or has_explicit_file_target or has_doc_deliverable)))


def _select_native_tools(
    prompt: str,
    skill_res,
    is_search_intent: bool,
    has_web_search_permission: bool,
    existing_history=None,
) -> list:
    """Selects a small stable tool surface plus intent-scoped capabilities.

    Read-only web tools remain visible whenever web access is enabled. Intent
    detection may eagerly fetch obvious live information, but it must never be
    the capability gate: new sites and unfamiliar wording should still work.
    """
    from .action_protocol import has_explicit_reminder_intent

    request = user_instruction(prompt)
    has_reminder_context = bool(
        REMINDER_RE.search(request)
        or has_explicit_reminder_intent(request, history=existing_history)
    )
    if is_network_search_forbidden(request):
        has_web_search_permission = False

    # A selected remote skill uses its controlled gateway, not generic local execution.
    if (getattr(skill_res, 'disclosure_steps', 0) and not skill_res.is_generate_intent
            and not skill_res.requires_execution):
        allowed = {'read_skill'}
        if getattr(skill_res, 'source_formats', []):
            allowed.add('read_file')
        return get_sandbox_tools(allowed_names=allowed)

    # 1. 纯 PDF 模版/查阅流水线
    if is_retrieval_pdf_task(skill_res):
        allowed = {'render_pdf', 'read_file', 'inspect_pdf_page'}
        if has_web_search_permission:
            allowed.update({'web_search', 'fetch_page'})
        if getattr(skill_res, 'is_send_intent', False):
            allowed.add('send_file')
        return get_sandbox_tools(allowed_names=allowed)
    if is_template_pdf_task(request, skill_res):
        allowed = {'render_pdf', 'read_file', 'inspect_pdf_page'}
        if getattr(skill_res, 'is_send_intent', False):
            allowed.add('send_file')
        return get_sandbox_tools(allowed_names=allowed)

    # 2. 纯 Word (docx) 模版/查阅流水线
    if is_retrieval_docx_task(skill_res):
        allowed = {'render_docx', 'read_file'}
        if has_web_search_permission:
            allowed.update({'web_search', 'fetch_page'})
        if getattr(skill_res, 'is_send_intent', False):
            allowed.add('send_file')
        return get_sandbox_tools(allowed_names=allowed)
    if is_template_docx_task(request, skill_res):
        allowed = {'render_docx', 'read_file'}
        if getattr(skill_res, 'is_send_intent', False):
            allowed.add('send_file')
        return get_sandbox_tools(allowed_names=allowed)

    # 2.5 已有文档/演示文稿多语言翻译与本地化专用流水线
    # 严格将工具面裁减收敛至极限核心三工具 {"bash", "read_file", "write_json"}：
    # 仅允许执行 OOXML 提取与重构脚本、读取提取的待译文本、校验并落盘翻译字典。
    # 彻底剥离 write_markdown、patch_file、web_search、fetch_page 等无关工具，降低 30%~40% TTFT 并根除误调。
    if is_document_translation_task(prompt, skill_res):
        allowed = {"bash", "read_file", "write_json"}
        if getattr(skill_res, "skill_id", None) and not (getattr(skill_res, "skill_context", "") or "").strip():
            allowed.add("read_skill")
        if is_search_intent and has_web_search_permission:
            allowed.update({"web_search", "fetch_page"})
        if getattr(skill_res, "is_send_intent", False):
            allowed.add("send_file")
        return get_sandbox_tools(allowed_names=allowed)

    is_modify = getattr(skill_res, "is_modify_intent", False) or is_modify_intent_requested(request)

    # 3. 表格更新任务契约与权限路由：
    # 严格遵循否定指令与只读优先原则：若属于咨询、方法指导或存在明确否定执行词汇，严禁暴露写执行工具
    is_guide = getattr(skill_res, "is_guide_intent", False)
    has_negative_execution = (
        is_term_negated(request, "执行")
        or is_term_negated(request, "修改")
        or is_term_negated(request, "更新")
        or is_term_negated(request, "落盘")
        or is_term_negated(request, "覆盖")
        or is_term_negated(request, "写入")
    )
    from .analysis_contract import build_analysis_contract, supports_column_comparison
    contract = build_analysis_contract(request)
    is_advisory = contract.is_advisory_intent or contract.is_browse_or_summary

    from .spreadsheet_update.routing import is_workbook_update, is_custom_workbook_or_row_edit
    admission = getattr(skill_res, 'admission', None) or {}
    is_custom_edit = is_custom_workbook_or_row_edit(request)
    is_update_task = is_workbook_update(request, admission) and not is_custom_edit
    if admission.get('task_mode') == 'consult':
        is_guide = True
    update_enabled = os.environ.get("DSH_SPREADSHEET_UPDATE_ENABLED", "true").lower() in ("1", "true", "yes")

    if (is_update_task or (is_modify and not is_custom_edit)) and has_spreadsheet_analysis_input(skill_res) and update_enabled:
        from .spreadsheet_analysis_schema import ANALYSIS_TOOL_NAMES
        if is_guide or has_negative_execution or (is_advisory and admission.get('task_mode') != 'execute' and not is_update_task):
            # 咨询/指导或否定执行模式：只允许无副作用的只读分析或规划预览，严禁开放 execute_spreadsheet_update
            update_read_allowed = {
                "read_file",
                "read_skill",
                "compare_spreadsheet_columns",
                STRUCTURE_TOOL_NAME,
                *ANALYSIS_TOOL_NAMES,
                "plan_spreadsheet_update",
                "get_spreadsheet_update_status",
            }
            if has_web_search_permission:
                update_read_allowed.update({"web_search", "fetch_page"})
            return get_sandbox_tools(allowed_names=update_read_allowed)
        else:
            # 明确授权的完整更新任务：执行宽松原则，开放受限更新工具面与受控 bash 环境，由后置校验严格保障公式与数据完整性
            update_exec_allowed = {
                "bash",
                "read_file",
                "read_skill",
                "compare_spreadsheet_columns",
                STRUCTURE_TOOL_NAME,
                *ANALYSIS_TOOL_NAMES,
                "plan_spreadsheet_update",
                "execute_spreadsheet_update",
                "get_spreadsheet_update_status",
            }
            if has_web_search_permission:
                update_exec_allowed.update({"web_search", "fetch_page"})
            if skill_res.is_send_intent:
                update_exec_allowed.add("send_file")
            return get_sandbox_tools(allowed_names=update_exec_allowed)

    # 4. 只读表格数据分析与字段比对
    if not is_modify and (has_spreadsheet_analysis_input(skill_res) and not skill_res.is_generate_intent
            and not skill_res.requires_execution and not getattr(skill_res, "is_guide_intent", False)):
        from .spreadsheet_analysis_schema import ANALYSIS_TOOL_NAMES
        allowed = {"read_file", "compare_spreadsheet_columns", STRUCTURE_TOOL_NAME, *ANALYSIS_TOOL_NAMES}
        if supports_column_comparison(contract):
            allowed = {'read_file', 'compare_spreadsheet_columns', STRUCTURE_TOOL_NAME}
        elif contract.is_catalog_only:
            allowed = {'read_file'}
        elif contract.is_advisory_intent and not contract.is_explicit_calc:
            allowed = {'read_file'}
        elif contract.is_browse_or_summary:
            allowed = {'read_file', STRUCTURE_TOOL_NAME}
        if has_web_search_permission:
            allowed.update({"web_search", "fetch_page"})
        if skill_res.is_send_intent:
            allowed.add("send_file")
        return get_sandbox_tools(allowed_names=allowed)

    # 5. 纯 Markdown 文档生成
    if not is_modify and skill_res.is_generate_intent and requests_markdown_artifact(request) and not skill_res.skill_id:
        allowed = {"write_markdown"}
        needs_read = (
            skill_res.is_knowledge_intent
            or skill_res.is_inspect_intent
            or any(k in request.lower() for k in ["读取", "查看", "参考", "基于", "分析文件", "read", "数据源", "根据上传", "基于原"])
        )
        if needs_read:
            allowed.add("read_file")
        needs_exec = (
            getattr(skill_res, "requires_execution", False)
            or any(k in request.lower() for k in ["python", "bash", "脚本", "运行", "执行", "统计", "计算", "代码", "分析", "核算", "测试", "查重", "对照", "核对"])
        )
        if needs_exec:
            allowed.add("bash")
        if has_web_search_permission:
            allowed.update({"web_search", "fetch_page"})
        if skill_res.is_knowledge_intent:
            allowed.add("scan_knowledge")
        if getattr(skill_res, "is_send_intent", False):
            allowed.add("send_file")
        return get_sandbox_tools(allowed_names=allowed)

    admission = getattr(skill_res, "admission", None) or {}
    is_conv_mode = (admission.get("output_mode") == "conversation" and not admission.get("artifact_types")) or is_text_only_request(request, intent=admission)
    is_search = is_search_intent or getattr(skill_res, "is_research_intent", False)

    # 6. 纯查看/审阅/归纳/数据分析意图：限制在只读分析工具面，阻断 patch_file、write_markdown、create_reminders 等副作用写盘工具
    if not is_modify and not has_reminder_context and skill_res.is_inspect_intent and not (skill_res.is_generate_intent or skill_res.requires_execution):
        allowed = {"read_file", "scan_knowledge", "vision_inspect", "pdf_zone_extract"}
        is_table_or_calc_context = (
            skill_res.skill_id in {"xlsx", "python"}
            or (skill_res.skill_id not in {"docx", "pdf"} and any(k in request.lower() for k in [
                "excel", "xlsx", "csv", "表格", "工作表", "工作簿", "sheet", "单元格",
                "凭证", "明细", "财务", "核算", "勾稽", "试算", "查重", "对账", "报表"
            ]))
        )
        if is_table_or_calc_context:
            allowed.update({"bash", "compare_spreadsheet_columns"})
        if has_web_search_permission and not is_network_search_forbidden(request):
            allowed.update({"web_search", "fetch_page"})
        if skill_res.is_send_intent:
            allowed.add("send_file")
        tools = get_sandbox_tools(allowed_names=allowed)

    # 7. 纯查阅/审阅/只读归纳任务：严格遵循最小特权原则，仅开放只读工具，严禁授予 bash
    elif not is_modify and skill_res.is_inspect_intent and not (skill_res.is_generate_intent or skill_res.requires_execution):
        allowed = {"web_search", "fetch_page"} if has_web_search_permission and not is_network_search_forbidden(request) else set()
        if is_weather_inquiry(request, skill_res):
            allowed.add("weather")
        if has_reminder_context:
            allowed.update({"create_reminders", "update_reminder", "delete_reminder"})
        if skill_res.is_knowledge_intent:
            allowed.update({"scan_knowledge", "read_file"})
        allowed.update({"read_file", "scan_knowledge", "vision_inspect", "pdf_zone_extract"})
        if skill_res.is_send_intent:
            allowed.add("send_file")
        tools = get_sandbox_tools(allowed_names=allowed)

    # 8. 复杂生成、组合任务或明确需要物理落盘产物的技能：采用智能分层按需剪枝，杜绝无脑注入全部28个工具
    elif not is_text_only_request(request) and (skill_res.requires_execution or not is_text_only_request(request, intent=getattr(skill_res, "admission", None))) and not (not skill_res.requires_execution and (getattr(skill_res, "admission", None) or {}).get("output_mode") == "conversation" and not (getattr(skill_res, "admission", None) or {}).get("artifact_types")) and (is_modify or is_custom_edit or skill_res.is_generate_intent or skill_res.requires_execution or (skill_res.skill_id and not skill_res.is_inspect_intent)):
        allowed = {"bash", "read_file"}
        if getattr(skill_res, "has_unloaded_sections", False):
            allowed.add("read_skill")
        if has_web_search_permission:
            allowed.update({"web_search", "fetch_page"})
        if getattr(skill_res, "is_send_intent", False):
            allowed.add("send_file")
        if getattr(skill_res, "is_knowledge_intent", False):
            allowed.add("scan_knowledge")
        if is_weather_inquiry(request, skill_res):
            allowed.add("weather")
        if has_reminder_context:
            allowed.update({"create_reminders", "update_reminder", "delete_reminder"})

        # 领域与交付物分层授权
        p_lower = request.lower()
        delivs = [str(d).lower() for d in (getattr(skill_res, "deliverables", None) or [])]

        # Word (.docx)
        if skill_res.skill_id in ("docx", "doc-coauthoring") or any(d.endswith(".docx") for d in delivs) or any(k in p_lower for k in ["word", ".docx", "docx文档", "word文档"]):
            allowed.add("render_docx")

        # PDF (.pdf)
        if skill_res.skill_id == "pdf" or any(d.endswith(".pdf") for d in delivs) or any(k in p_lower for k in ["pdf", ".pdf", "pdf文件", "pdf报告"]):
            allowed.update({"render_pdf", "inspect_pdf_page"})

        # Markdown / 文本修改
        if (
            requests_markdown_artifact(request)
            or any(d.endswith(".md") for d in delivs)
            or any(k in p_lower for k in ["markdown", ".md"])
        ):
            allowed.add("write_markdown")
        if is_modify or is_custom_edit:
            allowed.add("patch_file")

        # JSON 结构化数据或多语言翻译字典落盘
        if (
            any(d.endswith(".json") for d in delivs)
            or any(k in p_lower for k in ["json", ".json", "翻译", "日语版", "日文版", "英文版", "本地化", "多语言"])
        ):
            allowed.add("write_json")

        # 表格数据核算与分析 (Spreadsheet / Tabular Analysis)
        if has_spreadsheet_analysis_input(skill_res) or any(k in p_lower for k in ["excel", "xlsx", "csv", "表格", "工作表", "sheet", "工数", "工时", "核算", "统计", "明细", "财务"]):
            from .spreadsheet_analysis_schema import ANALYSIS_TOOL_NAMES
            allowed.update({STRUCTURE_TOOL_NAME, "compare_spreadsheet_columns", *ANALYSIS_TOOL_NAMES})

        # 视觉图片分析（含 requires_execution 技能查看脚本产出的局部切片 PNG）
        if getattr(skill_res, "requires_execution", False) or any(k in p_lower for k in ["图片", "截图", "ocr", "看图", "图里", "照片", "vision"]):
            allowed.add("vision_inspect")

        # 生图
        if skill_res.skill_id == "image-gen" or any(k in p_lower for k in ["生图", "画一张", "生成图片", "绘制插图", "海报图片", "壁纸"]):
            allowed.add("image_gen")

        # 通用兜底：若未命中特定文档/表格领域，保留通用写盘工具以支持脚本与配置输出
        if not (allowed & {"render_docx", "render_pdf", STRUCTURE_TOOL_NAME}):
            allowed.update({"write_markdown", "write_json", "patch_file"})

        tools = get_sandbox_tools(allowed_names=allowed)
    else:
        admission = getattr(skill_res, "admission", None) or {}
        is_conv_mode = (admission.get("output_mode") == "conversation" and not admission.get("artifact_types")) or is_text_only_request(request, intent=admission)
        is_search = is_search_intent or getattr(skill_res, "is_research_intent", False)

        allowed = set()
        if has_web_search_permission and not is_network_search_forbidden(request):
            allowed.update({"web_search", "fetch_page"})
        if is_weather_inquiry(request, skill_res):
            allowed.add("weather")
        if has_reminder_context:
            allowed.update({"create_reminders", "update_reminder", "delete_reminder"})
        if (not is_conv_mode or skill_res.is_generate_intent) and requests_markdown_artifact(request):
            allowed.add("write_markdown")
        if skill_res.is_knowledge_intent:
            allowed.update({"scan_knowledge", "read_file"})
        if skill_res.is_inspect_intent:
            allowed.update({"read_file", "scan_knowledge", "vision_inspect", "pdf_zone_extract"})
        if skill_res.is_send_intent:
            allowed.add("send_file")
        tools = get_sandbox_tools(allowed_names=allowed) if allowed else []

    if not has_web_search_permission:
        tools = [
            tool for tool in tools
            if tool.get("function", {}).get("name") not in {"web_search", "fetch_page"}
        ]

    # 附件或本地文件专属保护：若本轮处于本地附件问答且无外网搜索/调研意图，剔除网络搜索工具，彻底阻断历史话题幻觉外逸
    has_attachment_context = has_attachment_envelope(prompt) or any(k in request.lower() for k in ["附件是什么", "这是什么", "上传的是什么", "附件内容", "这是啥"])
    if has_attachment_context and not is_search_intent and not getattr(skill_res, "is_research_intent", False):
        tools = [
            tool for tool in tools
            if tool.get("function", {}).get("name") not in {"web_search", "fetch_page"}
        ]
        # 确保只读文件工具必定存在（若技能已声明 requires_execution 且获得 bash，不强行注入重型通用视觉工具以防干扰）
        existing_names = {tool.get("function", {}).get("name") for tool in tools}
        fallback_inspect = {"read_file"} if (skill_res.requires_execution and "bash" in existing_names) else {"read_file", "vision_inspect", "pdf_zone_extract"}
        needed_inspect = fallback_inspect - existing_names
        if needed_inspect:
            more_tools = get_sandbox_tools(allowed_names=needed_inspect)
            tools.extend(more_tools)

    if (
        skill_res.skill_id
        and getattr(skill_res, "skill_context", "")
        and not getattr(skill_res, "has_unloaded_sections", False)
    ):
        # Keep read_skill available when the injected skill only revealed a layered
        # overview/partial sections so the model can inspect remaining sections on demand.
        tools = [
            tool for tool in tools
            if tool.get("function", {}).get("name") != "read_skill"
        ]
    return tools


def _is_pure_local_attachment_inspect(
    prompt: str,
    skill_res,
    is_search_intent: bool,
    session_files: Optional[list],
    mcp_skills: Optional[list],
) -> bool:
    """Returns True when inspecting local attachments only without search, generation, knowledge, or MCP intent."""
    if not session_files:
        return False
    if is_search_intent or getattr(skill_res, 'is_research_intent', False):
        return False
    if not getattr(skill_res, 'is_inspect_intent', False):
        return False
    if (
        getattr(skill_res, 'is_generate_intent', False)
        or getattr(skill_res, 'requires_execution', False)
        or getattr(skill_res, 'is_modify_intent', False)
        or getattr(skill_res, 'is_knowledge_intent', False)
        or getattr(skill_res, 'is_send_intent', False)
        or getattr(skill_res, 'disclosure_steps', 0)
        or getattr(skill_res, 'mcp_read_only', False)
    ):
        return False
    p_low = user_instruction(prompt).lower()
    active_sid = str(getattr(skill_res, 'skill_id', '') or '').lower()
    for sk in (mcp_skills or []):
        sid = str(sk.get('id') or '').lower()
        if sid and sid == active_sid:
            return False
        for term in [sk.get('name'), *(sk.get('aliases') or []), *(sk.get('triggers') or [])]:
            t = str(term or '').strip().lower()
            if len(t) >= 2 and t in p_low:
                return False
    return True


def select_active_tools(prompt, skill_res, is_search_intent, has_web_search_permission,
                        session_files=None, attachment_profiles=None, complete_files=None,
                        existing_history=None):
    """Merge discovery after every native branch, including document/analysis fast paths."""
    tools = _select_native_tools(
        prompt, skill_res, is_search_intent, has_web_search_permission,
        existing_history=existing_history,
    )
    from .visual_reading_policy import filter_reading_tools
    tools = filter_reading_tools(
        tools,
        prompt,
        skill_res,
        is_search_intent,
        files=session_files,
        profiles=attachment_profiles,
        complete_files=complete_files,
    )
    if is_document_translation_task(prompt, skill_res):
        return tools
    request = user_instruction(prompt)
    admission = getattr(skill_res, "admission", None) or {}
    is_conv_mode = (admission.get("output_mode") == "conversation" and not admission.get("artifact_types")) or is_text_only_request(request, intent=admission)
    is_search = is_search_intent or getattr(skill_res, "is_research_intent", False)
    is_mcp_skill = str(getattr(skill_res, "skill_id", "") or "").startswith("mcp-")

    if is_conv_mode and not is_search and not is_mcp_skill:
        # 纯文本对话/翻译/润色/问答任务，且无显式外网搜索或专属 MCP 技能，严禁向模型注入外部 MCP 工具面
        return tools

    if not is_network_search_forbidden(request) and os.environ.get('DSH_MCP_ENABLED', 'true').lower() == 'true':
        from .mcp_tools import MCP_TOOL_NAMES
        from .mcp_skill_catalog import available_mcp_skills
        mcp_skills = available_mcp_skills()
        if mcp_skills and not _is_pure_local_attachment_inspect(
            prompt, skill_res, is_search_intent, session_files, mcp_skills
        ):
            existing = {t.get('function', {}).get('name') for t in tools}
            missing = (MCP_TOOL_NAMES | {'read_skill'}) - existing
            if missing:
                tools.extend(get_sandbox_tools(allowed_names=missing))
    return tools

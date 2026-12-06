"""
Semantic intent routing and skill matching registry for DeepSeek Harness (dsh).
Provides progressive disclosure semantic matching, slash-command routing,
and autonomous tool-calling fallback, abandoning fragile keyword whitelists.
"""

import re
import math
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, List, Dict, Any, Tuple

from .analysis_request_text import attachment_header_filenames, user_instruction
from .skills import get_available_skills, read_skill


@dataclass
class SkillRoutingResult:
    """Result of skill and intent resolution."""
    skill_id: Optional[str] = None
    skill_context: str = ""
    is_ppt_intent: bool = False
    is_design_intent: bool = False
    is_send_intent: bool = False
    is_knowledge_intent: bool = False
    is_docx_intent: bool = False
    is_office_intent: bool = False
    is_research_intent: bool = False
    is_inspect_intent: bool = False
    is_guide_intent: bool = False
    is_search_intent: bool = False
    is_generate_intent: bool = False
    affinity_score: float = 0.0
    matched_reasons: List[str] = field(default_factory=list)
    deliverables: List[str] = field(default_factory=list)
    requires_execution: bool = False
    default_rounds: int = 0
    disclosure_steps: int = 0
    mcp_read_only: bool = False
    has_unloaded_sections: bool = False
    admission: Dict[str, Any] = field(default_factory=dict)
    source_formats: List[str] = field(default_factory=list)
    slash_command: Optional[str] = None
    slash_command_meta: Dict[str, Any] = field(default_factory=dict)


from .intent_lexicon import (
    STOP_WORDS,
    GENERIC_VERBS,
    SEND_PATTERNS,
    KNOWLEDGE_PATTERNS,
    GUIDE_PATTERNS,
    GENERATE_ACTION_PATTERNS,
    INSPECT_ACTION_PATTERNS,
    READONLY_SUMMARY_PATTERNS,
    CONTENT_QUERY_PATTERNS,
    SLASH_ALIASES,
    GENERATIVE_SLASH_COMMANDS,
    TEXT_ONLY_ACTION_TARGETS,
    PHYSICAL_DELIVERABLE_TARGETS,
    SEARCH_CUES,
    LOCAL_DISAMBIGUATION,
    EXPLICIT_FORMAT_CUES,
    GAME_ITERATION_CUES,
)
from .intent_judge import IntentJudge


def is_text_only_request(query: str, intent: Optional[Dict[str, Any]] = None) -> bool:
    """Detects whether user prompt requests answer strictly within chat/text and forbids physical files or script generation.

    Prioritizes LLM as a Judge intent decision when available.
    """
    if not query and not intent:
        return False

    # 1. 优先遵从 LLM as a Judge 产出的任务意图裁决契约
    if intent and isinstance(intent, dict):
        out_mode = intent.get("output_mode")
        art_types = intent.get("artifact_types") or []
        if out_mode == "conversation" and not art_types:
            return True
        if out_mode == "artifact" or art_types:
            return False

    if not query:
        return False
    lower = query.lower().strip()

    # 2. 明确要求只在聊天/正文解答且不生成文件
    if re.search(r'(?:只|仅|直接)?(?:在|通过)?(?:聊天|对话|正文|窗口)(?:中|里)?(?:输出|解答|回答|呈现|对比|说明)', lower):
        if re.search(r'(?:不要|严禁|无需|不用|禁止|切勿|不)\s*(?:生成|制作|下载|导出|创建|落盘)', lower):
            return True
        if "不要生成" in lower or "不生成" in lower:
            return True

    # 3. 明确否定任何文件/脚本落盘
    if re.search(r'(?:不要|严禁|无需|不用|禁止|切勿|不)\s*(?:生成|制作|下载|导出|创建|落盘)\s*(?:任何|多余的|其他的)?\s*(?:物理)?(?:文件|脚本|产物|附件)', lower):
        return True

    # 4. 纯文本翻译或语言改写（无任何物理文件/文档生成诉求，且非附件格式保留）
    if re.search(r'(?:保持格式|格式不变|原格式)', lower):
        return False
    if re.search(r'(?:翻译(?:的内容|内容)?(?:成|为|做|到)?|译成|译为|translate\s*(?:content\s*)?(?:to|into)?)\s*(?:日语|日文|英语|英文|中文|汉语|法文|法语|德文|德语|韩文|韩语|俄文|俄语|西文|西班牙语)', lower):
        if not re.search(r'(?:导出|下载|保存为|生成|制作|落盘|另存为|新建|创建)\s*(?:文件|文档|表格|excel|word|pdf|ppt|pptx|docx|xlsx|html)', lower):
            if not re.search(r'\.(?:xlsx|docx|pdf|pptx|html)\b', lower):
                return True

    return False


from .intent_contract import (
    DELIVERABLE_TERM_SYNONYMS,
    is_term_negated,
    is_network_search_forbidden,
    is_send_intent_requested,
    is_modify_intent_requested,
    mask_file_references,
    extract_source_and_target_artifacts,
    has_positive_generate_action,
    is_attachment_in_place_translation,
    is_inquiry_or_consultation,
)


def check_generation_target_is_physical(lower_q: str, attached_files: Optional[List[str]] = None) -> bool:
    """
    Distinguishes whether a generative action targets a physical file deliverable
    (.pdf, .docx, .xlsx, .pptx, etc.) or pure in-chat textual content (summary, outline, advice).
    Guarantees that queries without generative actions are NEVER treated as physical file generation.
    """
    if is_text_only_request(lower_q):
        return False

    # 若未包含任何正向生成动词或附件原地翻译意图，绝不属于物理文件生成
    if not (has_positive_generate_action(lower_q, GENERATE_ACTION_PATTERNS) or is_attachment_in_place_translation(lower_q, attached_files)):
        return False

    _, target_fmts, target_files = extract_source_and_target_artifacts(lower_q, attached_files)
    if target_files or target_fmts:
        return True

    is_markdown_table = (
        re.search(r'(?:markdown|文本|聊天|对话|正文)?\s*(?:对比表格|表格对比|markdown\s*表格)', lower_q)
        and not any(ext in lower_q for ext in [".xlsx", ".xls", "excel", "工作簿", "导出表格", "下载表格", "生成表格文件"])
    )

    if (
        re.search(r'(?:一页|单页|single[- ]page)', lower_q, re.I)
        and re.search(r'(?:报告|报表|report)', lower_q, re.I)
    ):
        return True

    # 组合与交付物特征模式：[动词] + 成/为 + [量词] + [物理格式] 或 [量词] + [物理格式]
    if re.search(r'(?:成|为)\s*(?:一份|一个|一张|一套)?\s*(?:ppt|word|pdf|excel|html|markdown|csv|json|幻灯片|演示文稿|表格|文档|报表|脚本|dockerfile)', lower_q):
        m_verb = re.search(r'(?:成|为)\s*(?:一份|一个|一张|一套)?\s*([a-zA-Z0-9_\-\u4e00-\u9fa5\.]+)', lower_q)
        target_verb = m_verb.group(1).strip() if m_verb else ""
        if target_verb == "表格" and is_markdown_table:
            pass
        elif not is_term_negated(lower_q, target_verb):
            return True

    if re.search(r'(?:一张|一份|一个|一套)\s*(?:ppt|word|pdf|excel|html|markdown|csv|json|幻灯片|演示文稿|表格|文档|报表|脚本|dockerfile)', lower_q):
        m_quant = re.search(r'(?:一张|一份|一个|一套)\s*([a-zA-Z0-9_\-\u4e00-\u9fa5\.]+)', lower_q)
        target_quant = m_quant.group(1).strip() if m_quant else ""
        if target_quant == "表格" and is_markdown_table:
            pass
        elif not is_term_negated(lower_q, target_quant):
            return True

    # 查找生成动词后紧随的目标词
    m = re.search(r'(?:生成|导出|制作|创建|做|写|输出为|保存为|转为|转成|输出|汇总成|总结成|整理成|归纳成|做成|制成|提炼成|排版成|编成|另存为)\s*(?:一份|一个|一张|一套|一段|出|成|为)?\s*([a-zA-Z0-9_\-\u4e00-\u9fa5\.]+)', lower_q)
    valid_cues = [
        ".pdf", ".docx", ".xlsx", ".pptx", ".html", ".md", ".csv", ".json",
        ".sql", ".sh", ".yml", ".yaml", "dockerfile", "docker-compose",
        "word", "excel", "ppt", "html", "markdown", "md 文件", "md文件", "导出为", "保存为",
        "pdf report", "as a pdf", "word document", "pdf报告", "word文档", "excel文件"
    ]
    if not m:
        # 仅当明确存在带有生成语境的物理格式指引时才返回 True
        return any(p in lower_q and not is_term_negated(lower_q, p) for p in [
            "导出为", "保存为", "另存为", "写成文件", "生成文件", "下载表格", "导出表格", "pdf report", "word document", "excel文件", "pdf报告", "word文档"
        ])

    target = m.group(1).strip()
    if is_term_negated(lower_q, target):
        return False
    if target == "表格" and is_markdown_table:
        return False

    has_physical = (
        (any(p in target for p in PHYSICAL_DELIVERABLE_TARGETS) and not is_term_negated(lower_q, target))
        or any(ext in lower_q and not is_term_negated(lower_q, ext) for ext in valid_cues)
    )
    has_text_only = any(t in target for t in TEXT_ONLY_ACTION_TARGETS)
    if has_text_only and not any(p in target for p in PHYSICAL_DELIVERABLE_TARGETS):
        if not any(ext in lower_q and not is_term_negated(lower_q, ext) for ext in valid_cues + ["保存为", "导出为", "另存为", "写成文件", "生成文件"]):
            return False
    return has_physical


CONTINUATION_RETRY_RE = re.compile(
    r'^(?:请|帮我|麻烦)?\s*(?:重新|再次|再)?\s*(?:生成|制作|导出|执行|运行|重试|重做|输出)\s*(?:该文件|此文件|文件|这个文件|脚本|代码|一下|一次|结果)?$'
    r'|^(?:1|1\.|一是|第一个|确认|确认生成|请生成|retry|regenerate)$',
    re.I
)


def is_continuation_cue(text: str) -> bool:
    if not text or not isinstance(text, str):
        return False
    t = text.strip().lower()
    return bool(CONTINUATION_RETRY_RE.search(t))


def resolve_file_action_intent(
    query: str,
    history: Optional[List[Dict[str, Any]]] = None,
    attached_files: Optional[List[str]] = None
) -> Tuple[bool, bool]:
    """
    Semantically resolves whether user intent is physical file generation (is_generate_intent)
    or read-only inspection/analysis (is_inspect_intent).
    Returns (is_generate_intent, is_inspect_intent).
    """
    if not query:
        return False, False

    lower_q = query.lower().strip()

    # 0a. 上下文追问/确认/重试优先判定（短续作指令在历史中有生成意图时直接继承）
    if history and is_continuation_cue(lower_q):
        for h in reversed(history[-4:]):
            if not isinstance(h, dict) or h.get("role") == "assistant":
                continue
            c = str(h.get("content", ""))
            c_lower = c.lower()
            if is_term_negated(c_lower, "生成") or is_text_only_request(c_lower):
                has_inspect = any(k in c_lower for k in INSPECT_ACTION_PATTERNS)
                return False, has_inspect
            if has_positive_generate_action(c):
                return True, False
            if any(k in c_lower for k in ["pdf", "word", "excel", "ppt", "html", "交接.md", "docx", "xlsx", "pptx"]) and not any(is_term_negated(c_lower, ext) for ext in ["pdf", "word", "excel", "ppt", "html", "docx", "xlsx", "pptx"]):
                return True, False

    # 0b. 明确纯文本请求或否定生成物理文件指令
    if is_text_only_request(lower_q):
        has_inspect = (
            any(k in lower_q for k in INSPECT_ACTION_PATTERNS)
            or any(k in lower_q for k in CONTENT_QUERY_PATTERNS)
            or any(k in lower_q for k in READONLY_SUMMARY_PATTERNS)
            or bool(attached_files)
        )
        return False, has_inspect

    # 1. 显式生成类 Slash 命令（确定性 100% 具有产物生成交付意图）
    if lower_q.startswith(("/", "／")):
        cmd = lower_q.split()[0].lstrip("/／")
        if cmd in GENERATIVE_SLASH_COMMANDS:
            return True, False

    # 2. 遮罩文件名与附件引用，防止文件名中的动词（如“制作说明.docx”、“生产日报.xlsx”）干扰动作判定
    masked_q, _ = mask_file_references(lower_q, attached_files)

    # 3. 基础谓词模式检测（基于遮罩后内容）
    has_inspect = (
        any(k in masked_q for k in INSPECT_ACTION_PATTERNS)
        or any(k in masked_q for k in CONTENT_QUERY_PATTERNS)
        or bool(re.search(r'(?:照片|图片|截图|附件|文件|文档).*(?:是什么|是啥|有什么|包含什么|写了什么|是谁|哪家|哪个|内容)', masked_q))
        or bool(re.search(r'(?:只|仅)?(?:提取|抽取).*(?:文字|文本|内容)', masked_q))
    )
    has_summary = any(k in masked_q for k in READONLY_SUMMARY_PATTERNS)
    has_generate = (
        has_positive_generate_action(masked_q, GENERATE_ACTION_PATTERNS)
        or is_attachment_in_place_translation(lower_q, attached_files)
    )

    # 4. 无正向生成动作时：只要有附件或涉及文档问答/查阅/提炼，一律天然为纯只读模式 (Read Mode)
    # 彻底告别脆弱的机械关键字枚举，对任何只读问答天然支持！
    if not has_generate:
        is_read_mode = (
            bool(attached_files)
            or has_inspect
            or has_summary
            or any(k in lower_q for k in ["文件", "文档", "内容", "附件", "pdf", "word", "excel", "表格", "报告", "讲了什么", "写了什么", "主要内容"])
        )
        return False, is_read_mode

    # 5. 存在正向生成动作时的结构分析
    # 情况 A: 主语/谓词为查看，修饰语包含生成（如：“查看生成的文件”、“看看刚才导出的pdf”、“检查已生成的代码”）
    if has_inspect and re.search(r'(查看|看下|看一下|看看|检查|阅读|查阅|分析|浏览)\s*(?:刚才|之前|已|历史|沙箱)?\s*(生成|输出|制作|导出|新建)的?', masked_q):
        return False, True

    is_physical = check_generation_target_is_physical(lower_q, attached_files=attached_files)
    if is_physical:
        # 若同时包含输入分析与输出生成（如：“读取1.pdf生成word文档”），两者均置为 True
        return True, (has_inspect or bool(attached_files))
    else:
        # 生成的并非物理文件（如“生成一段建议”、“写个总结回答”），对话内交付
        return False, (bool(attached_files) or has_inspect or has_summary)


def clean_semantic_query(q: str) -> str:
    """Strips polite prefixes, search verbs, and pronouns."""
    cleaned = re.sub(
        r'^(帮我|请|给我|带我|麻烦|协助)?\s*(查一下|查下|查询|搜索|查找|看下|看一下|看看|检索|了解一下|获取|调研|调查|分析一下|分析|评测一下|评测|研究一下|调用|查看|search|find|lookup|research|investigate)\s*',
        '',
        q,
        flags=re.I
    ).strip()
    cleaned = re.sub(
        r'^(关于他|关于她|关于它|关于其|关于这个|关于该|关于|有关|针对其|针对这个|针对|对于|对于这个)[的]?\s*',
        '',
        cleaned,
        flags=re.I
    ).strip()
    cleaned = re.sub(
        r'^(他|她|它|其|这个|该|对方)[的]?\s*',
        '',
        cleaned,
        flags=re.I
    ).strip()
    return cleaned or q


def extract_entity_from_history(history: Optional[List[Dict[str, Any]]]) -> Optional[str]:
    """Extracts the core subject entity from recent conversation history."""
    if not history:
        return None
    for h in reversed(history):
        if not isinstance(h, dict):
            continue
        c = str(h.get("content") or "").strip()
        if not c:
            continue
        # 1. 匹配 GitHub repo 或 URL
        gh = re.search(r'github\.com/([a-zA-Z0-9_\-\.]+/[a-zA-Z0-9_\-\.]+)', c)
        if gh:
            return gh.group(1).rstrip('.')
        url = re.search(r'https?://[^\s)\]>]+', c)
        if url:
            return url.group(0)
        # 2. 匹配加粗或代码块实体如 **[xxx]** 或 `xxx`
        bold = re.search(r'\*\*[`]?([a-zA-Z0-9_\-\./\s]{2,40})[`]?\*\*', c)
        if bold:
            ent = bold.group(1).strip()
            if ent and not any(k in ent for k in ["项目", "分析", "总结", "方案", "代码", "文件"]):
                return ent
        # 3. 若为用户输入，提取剥离动词后的主体
        if h.get("role") == "user":
            clean_u = re.sub(
                r'^(帮我|请|给我|带我|麻烦)?\s*(查一下|查下|查询|搜索|查找|看下|看一下|看看|检索|了解一下|获取|调研|调查|分析一下|分析|评测一下|评测|研究一下|调用|查看|search|find|lookup|research)\s*',
                '',
                c,
                flags=re.I
            ).strip()
            clean_u = re.sub(
                r'^(关于他|关于她|关于它|关于其|关于这个|关于该|关于|有关|针对其|针对这个|针对|对于|对于这个)[的]?\s*',
                '',
                clean_u,
                flags=re.I
            ).strip()
            clean_u = re.sub(
                r'^(这个项目|这个工具|这个库|这个框架|该项目|该工具|该库|该框架)[，,\s]*',
                '',
                clean_u
            ).strip()
            clean_u = re.sub(r'(并且进行分析|并进行分析|进行分析|做个分析|分析一下|分析|怎么样|评测)', '', clean_u).strip()
            # 剥离多子句与尾部疑问/修饰短语（如"nuclei是什么，如何安装，有什么作用" -> "nuclei"）
            segments = re.split(r'[,，\?？;；!！\n]+', clean_u)
            first_seg = segments[0].strip() if segments else clean_u
            first_seg_clean = re.sub(
                r'(?:的)?(?:(?:安装|部署|配置|搭建|使用)?(?:教程|指南|文档|手册|入门|快速开始|方法|步骤)|'
                r'是?什么|是啥|怎么用|如何用|怎么做|如何做|怎么(?:安装|部署|配置|搭建)|如何(?:安装|部署|配置|搭建)|'
                r'有什么用|有什么作用|有哪些特点|有哪些功能|怎么写|如何写|怎么实现|如何实现|介绍一下|简介|官网|版本|优缺点|评价|对比).*',
                '',
                first_seg,
                flags=re.I
            ).strip()
            candidate = first_seg_clean or first_seg
            if len(candidate) >= 2:
                return candidate
    return None


INDEPENDENT_DOMAIN_OR_PLATFORM_PATTERN = re.compile(
    r'(?:微博|weibo|热搜|热点|热榜|榜单|排行|热门|知乎|贴吧|抖音|快手|头条|小红书|b站|bilibili|推特|twitter|reddit|hacker\s*news|天气|气象|预报|气温|下雨|温度|股票|股价|汇率|基金|黄金|金价|新闻|赛事|票房|电影)',
    re.I
)

ELLIPTICAL_FOLLOWUP_PATTERN = re.compile(
    r'^(?:怎么|怎样|如何|为什么|为何|啥时候|什么时候|哪儿|哪里|多少|几时|能不能|可不可以|可以吗|行吗|用哪个|选哪个)'
    r'|^(?:安装|部署|使用|用法|教程|原理|架构|设计|评价|口碑|对比|优缺点|源码|代码|实现|官网|下载|文档|配置|参数|价格|收费|成本|作者|团队|背景|历史|版本|更新日志|changelog|license|开源协议|简介|介绍|特点|优势|劣势|细节|总结|后续|进展|报错|bug|issue|release)[呢吗呀啊\?？]?'
    r'|.*(?:呢|吗|呀|怎么样|如何|怎么用|好不好|行不行|值不值得|怎么装|怎么配|哪里买|多少钱|比较好|更推荐|更合适|选哪个|更优|用哪个|哪个好|怎么选|好用吗)[?？]?$',
    re.I
)

# 句中及句首代词模式
PRONOUN_SUB_PATTERN = re.compile(
    r'(?<![其其])它(?![他它])'
    r'|(?<![其其])其(?![中实次他它余])'
    r'|(?:这个|该)(?:项目|工具|库|框架|软件|服务|方案)',
    re.I
)

PRONOUN_PREFIX_PATTERN = re.compile(
    r'^(?:关于他|关于她|关于它|关于其|关于这个|关于该|关于|有关|针对其|针对这个|针对|对于其|对于这个|对于该|对于|对其|对它|对这个|对该|他|她|它|其|这个|该|对方)[的]?\s*',
    re.I
)


def resolve_contextual_query(q: str, history: Optional[List[Dict[str, Any]]]) -> str:
    """Resolves pronouns or incomplete queries using LLM Judge instead of brittle keyword regexes."""
    if not q:
        return q
    request = user_instruction(q)
    if not history:
        return request
    try:
        from .contextual_query_judge import ContextualQueryJudge
        return ContextualQueryJudge.resolve_query(request, history)
    except Exception as e:
        logger.warning("ContextualQueryJudge failed: %s, fallback to identity", e)
        return request


def extract_query_features(text: str) -> List[str]:
    """Extracts alphanumeric words and CJK character n-grams (2 to 4 chars)."""
    text_lower = text.lower()
    alpha_tokens = [w for w in re.findall(r'[a-z0-9_\-\.]+', text_lower) if len(w) >= 2]
    cjk_blocks = re.findall(r'[\u4e00-\u9fff]+', text_lower)
    cjk_tokens = []
    for block in cjk_blocks:
        if 2 <= len(block) <= 6 and block not in STOP_WORDS:
            cjk_tokens.append(block)
        for i in range(len(block) - 1):
            bg = block[i:i+2]
            if bg not in STOP_WORDS:
                cjk_tokens.append(bg)
        for i in range(len(block) - 2):
            tg = block[i:i+3]
            cjk_tokens.append(tg)
    return list(dict.fromkeys(alpha_tokens + cjk_tokens))


class SemanticSkillMatcher:
    """
    Computes semantic affinity scores between query and registered skills
    using dynamic frontmatter triggers, description token overlap (IDF weighted),
    and boundary exclusion penalties.
    """

    def __init__(self, skills: List[Dict[str, Any]]):
        self.skills = skills
        self.N = len(skills)
        self.skill_data = {}
        for s in skills:
            s_id = s['id']
            triggers = [t.lower() for t in s.get('triggers', []) if len(t) >= 2]
            aliases = [a.lower() for a in s.get('aliases', []) if len(a) >= 2]
            desc_text = s.get('description', '')
            if s.get('source') == 'mcp':
                from .mcp_affinity import routing_description
                desc_text = routing_description(s)
            pos_desc = desc_text.split('不要用于', 1)[0].split('not for', 1)[0]
            desc_features = [f for f in extract_query_features(pos_desc) if f not in GENERIC_VERBS and f not in STOP_WORDS]
            neg_features = []
            if '不要用于' in desc_text:
                neg_part = desc_text.split('不要用于', 1)[1]
                neg_features = [f for f in extract_query_features(neg_part) if f not in GENERIC_VERBS and len(f) >= 2]
            elif 'not for' in desc_text.lower():
                neg_part = desc_text.lower().split('not for', 1)[1]
                neg_features = [f for f in extract_query_features(neg_part) if f not in GENERIC_VERBS and len(f) >= 2]

            self.skill_data[s_id] = {
                'id': s_id,
                'name': s.get('name', ''),
                'description': desc_text,
                'triggers': triggers,
                'aliases': aliases,
                'desc_features': set(desc_features),
                'neg_features': set(neg_features),
                'deliverables': s.get('deliverables') or [],
                'input_formats': s.get('input_formats') or [],
                'mode': s.get('mode'),
                'requires_execution': s.get('requires_execution', False),
                'meta': s
            }

        df = Counter()
        for s_id, data in self.skill_data.items():
            for f in data['desc_features']:
                df[f] += 1
        self.idf = {f: math.log((self.N - count + 0.5) / (count + 0.5) + 1.0) for f, count in df.items()}

    def match(self, query: str) -> List[Tuple[str, float, List[str]]]:
        lower_q = query.lower().strip()
        cleaned_q = clean_semantic_query(query).lower().strip()
        normalized_q_no_de = re.sub(r'的', '', lower_q)

        q_features = extract_query_features(query) + extract_query_features(cleaned_q)
        q_features = list(dict.fromkeys(q_features))

        results = []
        for s_id, data in self.skill_data.items():
            score = 0.0
            reasons = []

            # 1. Exact Trigger Matches (from SKILL.md frontmatter)
            for trig in data['triggers']:
                if is_term_negated(lower_q, trig):
                    continue
                if trig in lower_q or trig in cleaned_q or trig in normalized_q_no_de:
                    t_score = 12.0 + len(trig) * 1.5
                    score += t_score
                    reasons.append(f'trigger:{trig}(+{t_score:.1f})')
                    break

            # 2. Skill ID or Alias Direct Mention
            for a in [s_id] + data['aliases']:
                if is_term_negated(lower_q, a):
                    continue
                if a in lower_q:
                    score += 12.0
                    reasons.append(f'id/alias:{a}(+12.0)')
                    break

            # 3. Description Semantic Overlap (weighted by IDF)
            matched_desc_terms = [f for f in q_features if f in data['desc_features']]
            desc_score = sum(self.idf.get(f, 1.0) for f in matched_desc_terms)
            if desc_score > 0:
                score += desc_score
                reasons.append(f'desc_terms({desc_score:.1f})')
            if data['meta'].get('source') == 'mcp':
                from .mcp_affinity import capability_phrase_score
                phrase_score, phrase = capability_phrase_score(query, data['description'])
                if phrase_score:
                    score += phrase_score
                    reasons.append(f'mcp_capability:{phrase}(+{phrase_score:.1f})')

            # 4. Anti-overtriggering / Boundary Check
            if data['neg_features']:
                neg_matches = [f for f in q_features if f in data['neg_features'] and self.idf.get(f, 0) > 1.2]
                if neg_matches:
                    score *= 0.25
                    reasons.append(f'boundary_penalty({neg_matches})')

            # 5. Text-Only Request or Inquiry Suppression for Physical Document/Prototype Skills
            is_inquiry = is_inquiry_or_consultation(lower_q)
            is_text_only = is_text_only_request(lower_q)
            if is_text_only or is_inquiry:
                is_md_table = bool(re.search(r'markdown\s*(?:对比)?表格|md\s*(?:对比)?表格', lower_q)) and not any(k in lower_q for k in [".xlsx", ".xls", "excel", "附件"])
                has_spreadsheet_analysis = s_id == "xlsx" and not is_md_table and (
                    any(k in lower_q for k in [".xlsx", ".xls", ".csv", "工作簿", "excel", "附件"])
                    or (any(k in lower_q for k in ["表格", "工作表"]) and any(k in lower_q for k in ["明细", "工数", "统计", "核算", "求和", "计算", "数据", "行", "列"]))
                )
                is_physical = (
                    bool(data.get("deliverables"))
                    or data.get("requires_execution")
                    or data.get("mode") in ("deck", "prototype")
                    or s_id in {"docx", "pdf", "guizang-ppt", "pptx", "html-ppt", "saas-landing", "frontend-design", "web-prototype", "xlsx"}
                )
                if not has_spreadsheet_analysis and is_physical:
                    score = 0.0
                    reasons = ['inquiry_suppressed' if is_inquiry else 'text_only_suppressed']

            # 6. Explicit User Negation for Skill (e.g. 不要生成PPT/HTML)
            is_skill_negated = any(
                is_term_negated(lower_q, t) for t in data['triggers'] + data['aliases'] + [s_id]
            )
            if is_skill_negated:
                score = 0.0
                reasons = ['skill_explicitly_negated']

            # 7. Document generation skills require at least one trigger or alias cue in query
            is_doc_skill = (
                bool(set(data.get("deliverables") or []) & {".pdf", ".xlsx", ".docx", ".pptx", ".html"})
                or data.get("mode") == "deck"
            )
            if is_doc_skill:
                input_cues = []
                for fmt in (data.get("input_formats") or []):
                    fmt_low = str(fmt).strip().lower()
                    if fmt_low:
                        input_cues.extend([fmt_low, fmt_low.lstrip(".")])
                extra_cues = (
                    [".xlsx", ".xls", "表格", "工作表", "工作簿", "附件", "明细"]
                    if (s_id == "xlsx" or ".xlsx" in (data.get("deliverables") or []))
                    else []
                ) + input_cues
                all_cues = data['triggers'] + data['aliases'] + [s_id] + extra_cues
                has_doc_cue = (
                    any(c in lower_q for c in all_cues)
                    or any(c in cleaned_q for c in all_cues)
                    or any(c in normalized_q_no_de for c in all_cues)
                )
                if not has_doc_cue:
                    score = 0.0
                    reasons = ['missing_explicit_doc_cue']

            results.append((s_id, score, reasons))

        results.sort(key=lambda x: x[1], reverse=True)
        return results


class SkillRouter:
    """Routes queries to skills using slash commands, semantic affinity, or LLM fallback."""

    AFFINITY_THRESHOLD = 7.5

    @classmethod
    def _bind_skill_metadata(
        cls,
        result: SkillRoutingResult,
        effective_query: str,
        lower_query: str,
        available_skills: Optional[List[Dict[str, Any]]],
        target_formats: List[str],
        target_files: List[str],
        load_skill_context: bool = True
    ) -> None:
        """Binds skill deliverables contract, execution requirements, and instructions context."""
        if not result.skill_id:
            return

        all_skills = available_skills or get_available_skills()
        matching_skill = next((s for s in all_skills if s.get("id") == result.skill_id or s.get("name") == result.skill_id), None)

        if matching_skill:
            result.disclosure_steps = min(3, max(0, int(matching_skill.get('disclosure_steps', 0))))
            result.mcp_read_only = matching_skill.get('source') == 'mcp' and matching_skill.get('read_only') is True
            if matching_skill.get('source') == 'mcp' and matching_skill.get('read_only') and not result.is_generate_intent:
                result.is_inspect_intent = True
            s_mode = (matching_skill.get("mode") or "").lower()
            s_category = (matching_skill.get("category") or "").lower()
            s_tags = set(str(t).lower() for t in (matching_skill.get("tags") or []))
            s_delivs = set(str(d).lower() for d in (matching_skill.get("deliverables") or []))
            s_aliases = set(str(a).lower() for a in (matching_skill.get("aliases") or []))
            s_triggers = set(str(tr).lower() for tr in (matching_skill.get("triggers") or []))
            s_id = (matching_skill.get("id") or "").lower()
            all_s_terms = s_tags | s_aliases | s_triggers | {s_id}

            # 1. 演示文稿 / Deck 意图判定 (基于契约声明与交付物，无硬编码技能名)
            if (
                s_mode == "deck"
                or s_category == "slides"
                or bool(all_s_terms & {"deck", "ppt", "pptx", "slides", "presentation", "html-ppt", "guizang-ppt"})
                or ".pptx" in s_delivs
            ):
                result.is_ppt_intent = True

            # 2. 前端原型 / UI 设计意图判定
            elif (
                s_mode == "prototype"
                or s_category in ("web-artifacts", "ui", "design")
                or bool(all_s_terms & {"design", "prototype", "frontend", "ui", "dashboard", "landing", "taste-skill"})
            ):
                result.is_design_intent = True

            # 3. Word 文档意图判定
            elif ".docx" in s_delivs or bool(all_s_terms & {"docx", "word"}):
                result.is_docx_intent = True
                result.is_office_intent = True

            # 4. 办公表格 / PDF 文档意图判定
            elif bool(s_delivs & {".xlsx", ".pdf"}) or s_category == "office" or bool(all_s_terms & {"excel", "xlsx", "pdf", "spreadsheet"}):
                result.is_office_intent = True

            # 5. 深度调研意图判定
            elif s_mode == "research" or bool(all_s_terms & {"research", "调研"}):
                result.is_research_intent = True
                result.is_inspect_intent = False
        else:
            sid_lower = str(result.skill_id).lower()
            if any(k in sid_lower for k in ["ppt", "slides", "deck"]):
                result.is_ppt_intent = True
            elif any(k in sid_lower for k in ["design", "prototype", "dashboard", "ui"]):
                result.is_design_intent = True
            elif "docx" in sid_lower or "word" in sid_lower:
                result.is_docx_intent = True
                result.is_office_intent = True
            elif any(k in sid_lower for k in ["xlsx", "excel", "pdf"]):
                result.is_office_intent = True
            elif "research" in sid_lower:
                result.is_research_intent = True
                result.is_inspect_intent = False

        for s in all_skills:
            if s.get("id") == result.skill_id or s.get("name") == result.skill_id:
                skill_delivs = list(s.get("deliverables") or [])
                skill_req_exec = bool(s.get("requires_execution", False))
                skill_rounds = int(s.get("default_rounds") or 0)

                if s.get('execution_mode') == 'verified_workflow':
                    result.deliverables = []
                    result.requires_execution = True
                    result.default_rounds = 1
                elif s.get('source') == 'mcp' and result.disclosure_steps and not result.is_generate_intent:
                    result.deliverables = []
                    result.requires_execution = False
                    result.default_rounds = min(12, max(6, skill_rounds))
                elif is_text_only_request(lower_query):
                    result.deliverables = []
                    result.requires_execution = False
                    result.default_rounds = min(skill_rounds, 3) if skill_rounds > 0 else 2
                elif result.is_generate_intent:
                    inherited_delivs = list(result.deliverables) if result.deliverables else []
                    result.deliverables = [
                        d for d in skill_delivs
                        if not is_term_negated(lower_query, d)
                        and not is_term_negated(lower_query, d.lstrip("."))
                    ]
                    for idf in inherited_delivs:
                        if idf not in result.deliverables:
                            result.deliverables.append(idf)
                    for tf in target_files:
                        if tf not in result.deliverables:
                            result.deliverables.append(tf)
                    for tfmt in target_formats:
                        if tfmt not in result.deliverables:
                            result.deliverables.append(tfmt)
                    result.requires_execution = skill_req_exec and bool(result.deliverables)
                    result.default_rounds = skill_rounds
                elif result.is_inspect_intent:
                    result.deliverables = []
                    result.requires_execution = bool(
                        s.get('inspect_requires_execution', False)
                        or (skill_req_exec and str(s.get('execution_mode') or '').lower() == 'tool_workflow')
                    )
                    result.default_rounds = skill_rounds if (result.requires_execution and skill_rounds > 0) else (min(skill_rounds, 3) if skill_rounds > 0 else 2)
                else:
                    result.deliverables = []
                    result.requires_execution = skill_req_exec
                    result.default_rounds = skill_rounds if (skill_req_exec and skill_rounds > 0) else (min(skill_rounds, 3) if skill_rounds > 0 else 3)
                break

        reasons_info = f" (亲和度得分: {result.affinity_score:.1f})" if result.affinity_score > 0 else ""
        print(f"🎯 [Skill Router] {'采用' if load_skill_context else '候选'}: {result.skill_id}{reasons_info}", flush=True)
        if load_skill_context:
            result.skill_context = read_skill(result.skill_id, prompt=effective_query) or ""
            result.has_unloaded_sections = "【可用未展开章节" in result.skill_context

    @classmethod
    def _try_explicit_skill_fast_path(
        cls,
        lower_query: str,
        effective_query: str,
        available_skills: Optional[List[Dict[str, Any]]],
        load_skill_context: bool,
        attached_files: Optional[List[str]] = None,
    ) -> Optional[SkillRoutingResult]:
        """Fast-Path Router (< 1ms): Resolves explicit skill mentions without LLM intent overhead."""
        all_skills = available_skills or get_available_skills()
        if not all_skills:
            return None

        ordered_skills = sorted(all_skills, key=lambda s: len(str(s.get("id") or "")), reverse=True)
        matched_skill: Optional[Dict[str, Any]] = None
        for s in ordered_skills:
            sid = str(s.get("id") or "").strip().lower()
            if not sid:
                continue
            if is_term_negated(lower_query, sid):
                continue
            has_compound_id = ("-" in sid or "_" in sid) and len(sid) >= 4
            explicit_verb_hit = bool(
                re.search(
                    rf'(?:用|使用|调用|走|通过|按照|按|基于|using|use|via|with)\s*{re.escape(sid)}(?![a-z0-9_-])',
                    lower_query,
                )
            )
            compound_id_hit = has_compound_id and bool(
                re.search(rf'(?<![a-z0-9_-]){re.escape(sid)}(?![a-z0-9_-])', lower_query)
            )
            if explicit_verb_hit or compound_id_hit:
                matched_skill = s
                break

        if not matched_skill:
            return None

        result = SkillRoutingResult()
        result.skill_id = matched_skill["id"]
        _, target_formats, target_files = extract_source_and_target_artifacts(
            effective_query, attached_files or []
        )
        has_gen_verb = any(
            k in lower_query
            for k in ("生成", "导出", "制作", "创建", "保存为", "输出为", "另存为", "写入", "export", "generate", "create")
        )
        if target_formats or target_files or has_gen_verb:
            result.is_generate_intent = True
            result.is_inspect_intent = False
        else:
            result.is_inspect_intent = True
            result.is_generate_intent = False
        result.matched_reasons = [f"fast_path:explicit_skill({matched_skill['id']})"]
        cls._bind_skill_metadata(
            result=result,
            effective_query=effective_query,
            lower_query=lower_query,
            available_skills=all_skills,
            target_formats=target_formats,
            target_files=target_files,
            load_skill_context=load_skill_context,
        )
        return result

    @classmethod
    def _try_fast_path(
        cls,
        lower_query: str,
        effective_query: str,
        available_skills: Optional[List[Dict[str, Any]]],
        load_skill_context: bool,
        attached_files: Optional[List[str]] = None,
    ) -> Optional[SkillRoutingResult]:
        """Fast-Path Router (< 1ms): Instantly resolves explicit slash commands or explicit skill mentions without latency."""
        if not lower_query.startswith(("/", "／")):
            return cls._try_explicit_skill_fast_path(
                lower_query=lower_query,
                effective_query=effective_query,
                available_skills=available_skills,
                load_skill_context=load_skill_context,
                attached_files=attached_files,
            )

        parts = lower_query.lstrip("/／").split()
        if not parts:
            return None
        cmd = parts[0]
        result = SkillRoutingResult()

        all_skills = available_skills or get_available_skills()

        # 0. 声明式 Slash 指令注册表优先解析（支持业务技能声明的主命令与别名，零行业硬编码）
        from .skill_slash_registry import resolve_slash_command
        declared_match = resolve_slash_command(lower_query, available_skills=all_skills)
        if declared_match:
            result.skill_id = declared_match["skill_id"]
            result.slash_command = declared_match["command"]
            result.slash_command_meta = dict(declared_match)
            if declared_match.get("deliverables"):
                result.deliverables = list(declared_match["deliverables"])

        # 1. 兜底通过已加载技能的 id 与 aliases 动态查找
        if not result.skill_id:
            for s in all_skills:
                s_aliases = [a.lower() for a in s.get("aliases", [])]
                if s.get("id", "").lower() == cmd or cmd in s_aliases:
                    result.skill_id = s["id"]
                    break

        # 2. 兜底查通用别名映射（向后兼容）
        if not result.skill_id and cmd in SLASH_ALIASES:
            result.skill_id = SLASH_ALIASES[cmd]

        if cmd == "search":
            result.is_search_intent = True
            result.matched_reasons = [f"fast_path:slash_command(/{cmd})"]
            return result

        if result.skill_id:
            if declared_match:
                intent_kind = (declared_match.get("intent") or "").lower()
                if declared_match.get("generative") is True:
                    result.is_generate_intent = True
                elif intent_kind in ("inspect", "ingest", "meta", "analyze"):
                    result.is_inspect_intent = True
                    result.is_generate_intent = False
                elif cmd in GENERATIVE_SLASH_COMMANDS:
                    result.is_generate_intent = True
                if intent_kind == "research":
                    result.is_search_intent = True
                    result.is_research_intent = True
            else:
                if cmd in GENERATIVE_SLASH_COMMANDS:
                    result.is_generate_intent = True
                if cmd in ["research", "last30days"]:
                    result.is_search_intent = True
                    result.is_research_intent = True
            result.matched_reasons = [f"fast_path:slash_command(/{cmd})"]
            cls._bind_skill_metadata(
                result=result,
                effective_query=effective_query,
                lower_query=lower_query,
                available_skills=all_skills,
                target_formats=[],
                target_files=[],
                load_skill_context=load_skill_context
            )
            return result
        return None

    @classmethod
    def route(
        cls,
        prompt: str,
        existing_history: Optional[List[Dict[str, Any]]] = None,
        available_skills: Optional[List[Dict[str, Any]]] = None,
        allow_research: bool = False,
        files: Optional[List[str]] = None,
        selection: Optional[Dict[str, Any]] = None,
        load_skill_context: bool = True,
    ) -> SkillRoutingResult:
        """
        Determines skill and intent for a given prompt via dual-track routing:
        Fast-Path (< 1ms) -> Intent Judge (Ambiguity) -> Semantic Affinity Heuristics.
        """
        # 提取上传附件或有效附件信息，用于指代消歧与多模态文件亲和度解析
        attached_files: List[str] = list(dict.fromkeys(f.strip() for f in (files or []) if isinstance(f, str) and f.strip()))
        for clean_f in attachment_header_filenames(prompt):
            if clean_f not in attached_files:
                attached_files.append(clean_f)

        effective_query = user_instruction(prompt)

        lower_query = effective_query.lower().strip()

        # 0. 快轨 (Fast Path, < 1ms): 针对显式自定义命令或 Slash 指令瞬间返回 (仅在未显式注入 selection 准入时生效)
        if selection is None:
            fast_res = cls._try_fast_path(
                lower_query=lower_query,
                effective_query=effective_query,
                available_skills=available_skills,
                load_skill_context=load_skill_context,
                attached_files=attached_files,
            )
            if fast_res is not None:
                return fast_res

        result = SkillRoutingResult()

        # 1. 探测知识库检索意图（精确词组）
        result.is_knowledge_intent = any(k in lower_query for k in KNOWLEDGE_PATTERNS)

        # 2. 探测文件外发意图（严格过滤否定外发指令，如“不要通过微信发送”）
        result.is_send_intent = is_send_intent_requested(lower_query, SEND_PATTERNS)

        # 3. 探测动作指令与知识/教程问答模态消歧
        result.is_guide_intent = any(k in lower_query for k in GUIDE_PATTERNS)

        # 4. 探测全网实时检索与最新动态意图（开放域外部资讯/大宗商品原料价格/开源生态/最新发布/会议展会时间，而非本地工作区）
        is_asking_local = any(loc in lower_query for loc in LOCAL_DISAMBIGUATION) or bool(attached_files)
        is_cues_match = any(cue in lower_query for cue in SEARCH_CUES)
        explicit_web = bool(re.search(
            r'联网|上网|全网|网络.{0,4}(?:搜索|检索|查询)|(?:搜索|检索).{0,12}(?:最新|实时|新闻|网站|网页)',
            lower_query)) and not is_network_search_forbidden(lower_query)

        # 开放域技术/生态/开源项目组件问答探测（如 "xxx 有哪些插件", "xxx 支持哪些模型", "xxx 生态"）
        is_tech_ecosystem_inquiry = bool(
            re.search(r'(?:harness|deepseek|langchain|dsh|react|vue|nextjs|docker|k8s|ollama|vllm|unsloth)', lower_query)
            and re.search(r'(?:插件|扩展|生态|组件|工具|库|有哪些|支持哪些|怎么配|怎么用|是什么)', lower_query)
        )

        # 外部网址/在线仓库引用探测（如 https://... 或 GitHub - owner/repo）
        is_external_url_or_repo = bool(
            re.search(r'https?://[^\s]+|github\.com/[a-zA-Z0-9_\-]+/[a-zA-Z0-9_\-]+|github\s*[-–—:]\s*[a-zA-Z0-9_\-]+/[a-zA-Z0-9_\-]+', lower_query)
        )

        result.is_search_intent = explicit_web or (
            (is_cues_match or is_tech_ecosystem_inquiry or is_external_url_or_repo) and not is_asking_local)

        if is_text_only_request(lower_query) and not explicit_web:
            result.is_search_intent = False
            result.is_research_intent = False

        if is_network_search_forbidden(lower_query):
            result.is_search_intent = False
            result.is_research_intent = False

        # 结构化文件动作与产物目标解析
        source_files, target_formats, target_files = extract_source_and_target_artifacts(effective_query, attached_files)
        all_sources = list(attached_files) + list(source_files)
        result.source_formats = list(dict.fromkeys(Path(f).suffix.lower() for f in all_sources if Path(f).suffix))
        is_gen, is_insp = resolve_file_action_intent(effective_query, existing_history, attached_files)
        if not (is_insp and not is_gen) and (target_formats or target_files):
            is_gen = True
        elif is_insp and not is_gen:
            target_formats = []
            target_files = []

        # 语义仲裁轨: 仅在检测到双重冲突或否定修饰等模糊场景触发 LLM Intent Judge 裁决
        if IntentJudge.should_trigger(effective_query, is_gen, is_insp, target_formats, attached_files):
            judge_verdict = IntentJudge.judge_intent(
                prompt=effective_query,
                available_skills=available_skills,
                attached_files=attached_files
            )
            if judge_verdict:
                if judge_verdict.get("skill_id"):
                    result.skill_id = judge_verdict["skill_id"]
                is_gen = judge_verdict.get("is_generate_intent", is_gen)
                is_insp = judge_verdict.get("is_inspect_intent", is_insp)
                result.matched_reasons.append(f"intent_judge:{judge_verdict.get('reason')}")

        result.is_generate_intent = is_gen

        # 若涉及本地附件/文件查看或查阅总结，绝不能被误判为开放域检索或通用安装指南
        if is_asking_local and (is_insp or any(k in lower_query for k in CONTENT_QUERY_PATTERNS) or any(k in lower_query for k in READONLY_SUMMARY_PATTERNS)):
            result.is_guide_intent = False
            result.is_search_intent = explicit_web
            is_insp = True

        if result.is_guide_intent or (result.is_search_intent and not is_asking_local):
            result.is_inspect_intent = False
        else:
            result.is_inspect_intent = is_insp

        # A single-page report defaults to a web document unless the user names
        # another physical format. This also makes short contextual follow-ups
        # such as "生成一页的报告" deterministic instead of asking a
        # small model to choose between PPT, HTML, Word, and PDF at execution time.
        is_single_page_report = bool(
            re.search(r'(?:一页|单页|single[- ]page)', lower_query, re.I)
            and re.search(r'(?:报告|报表|report)', lower_query, re.I)
        )
        names_non_web_format = bool(
            re.search(r'(?:pptx?|slides?|幻灯片|演示文稿|pdf|docx?|word|xlsx?|excel|markdown|\.md\b)', lower_query, re.I)
        )

        # 5a. 目标格式显式指定优先于输入源文件格式推断（例如：“读取采购.xlsx，生成采购说明.docx” 应路由至 docx）
        if not result.skill_id and target_formats:
            if ".pdf" in target_formats and not is_term_negated(lower_query, "pdf"):
                result.skill_id = "pdf"
            elif ".docx" in target_formats and not is_term_negated(lower_query, "docx"):
                result.skill_id = "docx"
            elif ".xlsx" in target_formats and not is_term_negated(lower_query, "xlsx"):
                result.skill_id = "xlsx"
            elif ".pptx" in target_formats and not is_term_negated(lower_query, "pptx"):
                if re.search(r'(?:ppt\s*报告|html\s*报告|网页\s*报告|交互式\s*报告)', lower_query):
                    result.skill_id = "guizang-ppt"
                else:
                    result.skill_id = "pptx"
            elif ".html" in target_formats and not is_term_negated(lower_query, "html"):
                if is_single_page_report:
                    result.skill_id = "frontend-design"
                elif re.search(r'(?:ppt\s*(?:的)?报告|html\s*(?:的)?报告|网页\s*(?:的)?报告|交互式\s*(?:的)?报告)', lower_query):
                    result.skill_id = "guizang-ppt"
                else:
                    result.skill_id = "frontend-design"

        if (
            not result.skill_id
            and not names_non_web_format
            and (
                is_single_page_report
                or (
                    re.search(r'(?:html|网页|页面)', lower_query, re.I)
                    and re.search(r'(?:一页|单页|single[- ]page)', lower_query, re.I)
                )
            )
        ):
            result.skill_id = "frontend-design"

        # 4a. 上下文追问/确认/重试继承。基于上一条用户交付要求恢复对应技能与交付物契约
        if not result.skill_id and existing_history and is_continuation_cue(lower_query):
            for h in reversed(existing_history[-8:]):
                if not isinstance(h, dict) or h.get("role") != "user":
                    continue
                c = str(h.get("content", ""))
                c_lower = c.lower()
                if not has_positive_generate_action(c) or is_term_negated(c_lower, "生成") or is_text_only_request(c_lower):
                    continue
                h_src, h_tgt_fmts, h_tgt_files = extract_source_and_target_artifacts(c)
                # 优先根据上一轮解析出的明确目标格式确定技能，避免输入源文件格式污染输出目标
                if h_tgt_fmts:
                    if ".pdf" in h_tgt_fmts:
                        result.skill_id = "pdf"
                    elif ".docx" in h_tgt_fmts:
                        result.skill_id = "docx"
                    elif ".xlsx" in h_tgt_fmts:
                        result.skill_id = "xlsx"
                    elif ".pptx" in h_tgt_fmts:
                        if re.search(r'(?:ppt\s*报告|html\s*报告|网页\s*报告|交互式\s*报告)', c_lower) and not is_term_negated(c_lower, "html"):
                            result.skill_id = "guizang-ppt"
                        else:
                            result.skill_id = "pptx"
                    elif ".html" in h_tgt_fmts:
                        result.skill_id = "frontend-design"
                    elif ".md" in h_tgt_fmts:
                        result.skill_id = None
                elif (any(k in c_lower for k in ["word", "docx"])) and not is_term_negated(c_lower, "docx"):
                    result.skill_id = "docx"
                elif (any(k in c_lower for k in ["excel", "xlsx", "表格"])) and not is_term_negated(c_lower, "xlsx"):
                    result.skill_id = "xlsx"
                elif ("pdf" in c_lower) and not is_term_negated(c_lower, "pdf"):
                    result.skill_id = "pdf"
                elif (any(k in c_lower for k in ["ppt", "幻灯片", "演示文稿", "pptx"])) and not is_term_negated(c_lower, "pptx"):
                    if re.search(r'(?:ppt\s*报告|html\s*报告|网页\s*报告|交互式\s*报告)', c_lower) and not is_term_negated(c_lower, "html"):
                        result.skill_id = "guizang-ppt"
                    else:
                        result.skill_id = "pptx"
                elif (any(k in c_lower for k in ["html", "网页", "页面", "单页", "一页"])) and not is_term_negated(c_lower, "html"):
                    result.skill_id = "frontend-design"
                elif (any(k in c_lower for k in ["markdown", ".md", "md"])) and not is_term_negated(c_lower, "md"):
                    result.skill_id = None

                result.is_generate_intent = True
                result.deliverables = []
                if h_tgt_files:
                    for tf in h_tgt_files:
                        if tf not in result.deliverables:
                            result.deliverables.append(tf)
                elif h_tgt_fmts:
                    for fmt in h_tgt_fmts:
                        if fmt not in result.deliverables:
                            result.deliverables.append(fmt)
                break

        # 4b. 语义亲和度路由器（Semantic Router，彻底替代静态白名单）
        if not result.skill_id:
            all_skills = available_skills or get_available_skills()
            if all_skills:
                matcher = SemanticSkillMatcher(all_skills)
                # 语义匹配主要基于用户自身指令（剥离 URL 路径以免 URL 片段中的 /docx/ 等误导技能亲和度）；若无显式格式线索且有附件，注入标准扩展名提示
                clean_query = re.sub(r'https?://[^\s]+', '', effective_query).strip() or effective_query
                semantic_query = clean_query
                EXPLICIT_FORMAT_CUES = [
                    ".pdf", ".docx", ".xlsx", ".pptx", ".html", ".md",
                    "pdf", "word", "excel", "ppt", "表格", "幻灯片", "演示文稿", "报表", "海报", "图片", "代码", "markdown", "md"
                ]
                clean_lower = clean_query.lower()
                has_explicit_format = any(fmt in clean_lower for fmt in EXPLICIT_FORMAT_CUES)
                if attached_files and not has_explicit_format:
                    ext_cues = " ".join([Path(f).suffix.lstrip(".").lower() for f in attached_files if Path(f).suffix])
                    if ext_cues:
                        semantic_query = f"{clean_query} {ext_cues}"
                matches = matcher.match(semantic_query)
                if matches:
                    top_id, top_score, top_reasons = matches[0]
                    # 门禁控制：深度调研 (research) 技能必须有明确指示才启用
                    # 1) 严禁在用户明确禁止联网时启用
                    # 2) allow_research 为 True（前端勾选了调研开关）且无禁止联网
                    # 3) 或者包含明确的强调研意图短语（如深度调研、技术调研、竞品调研、架构选型对比等）
                    if top_id == "research":
                        if is_network_search_forbidden(lower_query):
                            pass
                        else:
                            EXPLICIT_RESEARCH_PATTERNS = [
                                "深度调研", "技术调研", "竞品调研", "架构选型对比", "选型对比",
                                "技术选型", "最新动态调研", "背调", "社区口碑调研", "深度调查",
                                "调研", "调查", "真实评价与争议", "近30天真实评价"
                            ]
                            is_research_permitted = (
                                allow_research or any(p in lower_query for p in EXPLICIT_RESEARCH_PATTERNS)
                            )
                            CASUAL_INSPECT_PATTERNS = [
                                "查看当前", "查看文件", "查看目录", "查看代码", "查看配置", "查看版本", "看下", "看代码",
                                "检查代码", "检查一下", "检查报错", "查一下用法", "查下报错", "查下用法", "怎么写", "如何实现", "语法"
                            ]
                            is_casual = any(p in lower_query for p in CASUAL_INSPECT_PATTERNS)
                            if is_research_permitted and not is_casual and top_score >= cls.AFFINITY_THRESHOLD:
                                result.skill_id = top_id
                                result.affinity_score = top_score
                                result.matched_reasons = top_reasons
                    elif top_id == "html-ppt":
                        # consulting-deck 技能门禁：必须包含明确的咨询/Deck意图，防止普通会议纪要或行动清单误触
                        HTML_PPT_INTENT = [
                            "consulting", "deck", "html deck", "html slides", "咨询", "html ppt", "html-ppt", "consulting-final-deck"
                        ]
                        has_html_ppt_intent = any(p in lower_query for p in HTML_PPT_INTENT)
                        if has_html_ppt_intent and top_score >= cls.AFFINITY_THRESHOLD:
                            result.skill_id = top_id
                            result.affinity_score = top_score
                            result.matched_reasons = top_reasons
                    else:
                        from .deliverable_contract import requests_markdown_artifact
                        is_explicit_markdown = requests_markdown_artifact(effective_query)
                        is_slide_or_ui = top_id in ("frontend-design", "guizang-ppt")
                        has_slide_intent = any(k in lower_query for k in ["ppt", "slides", "deck", "幻灯片", "演示文稿", "html", "网页", "交互式", "ui"])
                        if is_explicit_markdown and is_slide_or_ui and not has_slide_intent:
                            pass
                        elif top_score >= cls.AFFINITY_THRESHOLD:
                            result.skill_id = top_id
                            result.affinity_score = top_score
                            result.matched_reasons = top_reasons

        # 6. 前端网页/交互原型/游戏迭代上下文探测（如前轮生成了 HTML/游戏，本轮用户反馈 "加个悔棋"、"改一下颜色"）
        if not result.skill_id and existing_history:
            has_recent_html = False
            for h in reversed(existing_history[-4:]):
                if not isinstance(h, dict):
                    continue
                c = str(h.get("content", "")).lower()
                if any(k in c for k in ["```html", "交互式页面", "index.html", "gomoku", "canvas", "游戏", "原型"]):
                    has_recent_html = True
                    break
            if has_recent_html:
                game_iteration_cues = ["音效", "声音", "音乐", "修改", "改一下", "调整", "重新", "优化", "加个", "没有", "样式", "速度", "颜色", "按钮", "重开", "悔棋", "对战", "规则", "再加", "继续", "完善"]
                if any(cue in lower_query for cue in game_iteration_cues):
                    result.skill_id = "web-prototype"
                    result.is_design_intent = True

        # 6. 调研开关显式优先提权（用户在前端主动勾选了调研开关：只要开启了调研开关，就是优先启用）
        if allow_research and not result.skill_id and not is_network_search_forbidden(lower_query):
            CONFLICT_INTENTS = [
                "做ppt", "生成ppt", "制作ppt", "做个ppt", "ppt", "slides",
                "做个表", "生成excel", "导出excel", "xlsx",
                "生成word", "做个合同", "生成合同", "docx",
                "生成pdf", "导出pdf",
                "查看当前工作区", "查看工作区", "查看当前目录", "检查代码报错", "代码报错"
            ]
            is_conflicting = any(c in lower_query for c in CONFLICT_INTENTS)
            if not is_conflicting:
                result.skill_id = "research"
                result.affinity_score = 18.0
                result.matched_reasons = ["toggle:allow_research_prioritized(+18.0)"]
                result.is_research_intent = True
                result.is_inspect_intent = False

        # Semantic admission overrides the candidate before binding any skill contract.
        if selection is not None:
            selected = selection.get('skill_id')
            catalog = available_skills if available_skills is not None else get_available_skills()
            if selected is not None and selected not in {s['id'] for s in catalog}:
                raise ValueError('准入技能不在当前可用目录')
            result.skill_id = selected
            result.is_research_intent = False
            result.affinity_score = 0
            result.matched_reasons = ['semantic_admission']

        # 7. 标记意图分类与读取技能内容
        if result.skill_id:
            cls._bind_skill_metadata(
                result=result,
                effective_query=effective_query,
                lower_query=lower_query,
                available_skills=available_skills,
                target_formats=target_formats,
                target_files=target_files,
                load_skill_context=load_skill_context
            )

        # 8. 探测技术脚本与配置交付物意图 (Dockerfile, docker-compose, *.sh, *.sql, *.py, *.md, *.csv, *.json)
        # 保护原则：若已判定为纯查阅/只读意图，绝不扫描并强行开启生成！
        if not is_text_only_request(lower_query) and not (result.is_inspect_intent and not result.is_generate_intent):
            for tf in target_files:
                if tf not in result.deliverables:
                    result.deliverables.append(tf)
            for tfmt in target_formats:
                if tfmt not in result.deliverables:
                    result.deliverables.append(tfmt)

            tech_delivs = []
            if not is_term_negated(lower_query, "dockerfile") and re.search(r'\bdockerfile\b', lower_query):
                tech_delivs.append("Dockerfile")
            if not is_term_negated(lower_query, "docker-compose") and re.search(r'\bdocker-compose(?:\.ya?ml)?\b', lower_query):
                tech_delivs.append("docker-compose.yml")
            if not is_term_negated(lower_query, "脚本") and not is_term_negated(lower_query, ".sh"):
                for sh_m in re.findall(r'[\"“\'‘`「]?([a-zA-Z0-9_\-]+\.sh)[\"”\'’`」]?', effective_query):
                    tech_delivs.append(sh_m)
            if not is_term_negated(lower_query, ".sql") and not is_term_negated(lower_query, "sql"):
                for sql_m in re.findall(r'[\"“\'‘`「]?([a-zA-Z0-9_\-]+\.sql)[\"”\'’`」]?', effective_query):
                    tech_delivs.append(sql_m)
            if not is_term_negated(lower_query, ".py") and not is_term_negated(lower_query, "python"):
                for py_m in re.findall(r'[\"“\'‘`「]?([a-zA-Z0-9_\-]+\.py)[\"”\'’`」]?', effective_query):
                    tech_delivs.append(py_m)
            if not is_term_negated(lower_query, ".md") and not is_term_negated(lower_query, "markdown"):
                for md_m in re.findall(r'[\"“\'‘`「]?([a-zA-Z0-9_\-\u4e00-\u9fa5]+\.md)[\"”\'’`」]?', effective_query, re.I):
                    clean_md = re.sub(
                        r'^(?:读取|基于|根据|来自|从|查看|输入|将|把|上传的|附件|生成|制作|创建|导出|另存为|保存为|写成|整理并保存为|整理|编成|输出为|转为|转成|只要|要)+',
                        '',
                        md_m,
                        flags=re.I
                    ).strip().lstrip('“"\'`')
                    if clean_md and clean_md not in source_files and clean_md.lower() not in [s.lower() for s in source_files]:
                        tech_delivs.append(clean_md)

            if tech_delivs and any(p in lower_query for p in ["下载", "物理文件", "可下载", "生成", "编写", "创建", "提供", "保存为", "导出为", "另存为", "写成", "整理"]):
                for td in tech_delivs:
                    if td not in result.deliverables and td not in source_files and td.lower() not in [s.lower() for s in source_files]:
                        result.deliverables.append(td)
                result.is_generate_intent = True

        if result.is_research_intent or result.skill_id == "research":
            result.is_inspect_intent = False

        return result

    @classmethod
    def extract_entity_from_history(cls, history: Optional[List[Dict[str, Any]]]) -> Optional[str]:
        return extract_entity_from_history(history)

    @classmethod
    def resolve_contextual_query(cls, q: str, history: Optional[List[Dict[str, Any]]]) -> str:
        return resolve_contextual_query(q, history)

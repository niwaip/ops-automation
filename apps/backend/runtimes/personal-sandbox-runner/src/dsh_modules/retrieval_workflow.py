"""First-pass personal/web retrieval orchestration with an auditable source plan."""
import time
from dataclasses import asdict, dataclass, field
from typing import List, Optional

from .analysis_request_text import user_instruction
from .retrieval_policy import RetrievalPlan, plan_retrieval
from .retrieval_evidence import render_personal_context, select_evidence
from .tool_result import ToolResult


@dataclass
class RetrievalContext:
    personal: str
    web: str
    query: str
    plan: RetrievalPlan
    web_receipts: List[ToolResult] = field(default_factory=list)


def _missing_facets(plan, metadata, *, web_receipts=()):
    if not plan.prefetch_web:
        return []
    # Any successful self-contained structured vertical source (e.g. weather,
    # trending board, structured feed) already satisfies the primary facet
    # even when it carries no web article URLs.
    if not plan.deployment and any(
        getattr(r, 'is_success', False) and (getattr(r, 'provenance', None) or {}).get('structured_vertical')
        for r in (web_receipts or ())
    ):
        return []
    web = [item for item in metadata if item['source'] == 'web']
    if not web:
        return ['relevant_web_evidence']
    return ['installation_reference'] if plan.deployment and not any(item['installationHint'] for item in web) else []


def _run_prefetch_search(perform_multi_web_search, default_impl, detailed_impl, q: str, *, deadline=None, max_queries=None) -> ToolResult:
    kwargs = {'deadline': deadline}
    if max_queries is not None:
        kwargs['max_queries'] = max_queries
    if perform_multi_web_search is default_impl:
        return detailed_impl(q, **kwargs)
    text = perform_multi_web_search(q, **kwargs)
    return ToolResult.success(
        data=text,
        text=text,
        provenance={'tool': 'web_search', 'params': {'query': q}, 'phase': 'prefetch', 'structured_vertical': False},
    )


def retrieve_context(prompt, skill_res, *, existing_history, session_files,
                     web_available, weather_intent, deadline, telemetry,
                     knowledge_available: Optional[bool] = None):
    from .skill_router import SkillRouter
    from .tool_routing import is_document_translation_task
    from .tools import scan_personal_knowledge, perform_multi_web_search
    from . import web_tools as _web_tools
    from .personal_knowledge_search import get_last_scanned_knowledge_files, retain_scanned_knowledge_files
    from .web_tools import enrich_search_context_with_pages
    request = user_instruction(prompt)
    attachment_only = bool(session_files and not skill_res.is_knowledge_intent
        and not any(k in request for k in ['知识库', '个人空间', '我的文档', '我的资料', '历史成果'])
        and ((skill_res.is_inspect_intent and not skill_res.is_generate_intent and not skill_res.requires_execution)
             or is_document_translation_task(prompt, skill_res)))
    initial_plan = plan_retrieval(request, resolved_query=request, web_available=web_available,
        routed_search=bool(skill_res.is_search_intent or weather_intent),
        attachment_only=attachment_only,
        document_task=bool(skill_res.is_generate_intent or skill_res.skill_id in
                           {'docx', 'xlsx', 'pdf', 'pptx', 'html-ppt', 'guizang-ppt'}),
        connected_workflow=bool(getattr(skill_res, 'disclosure_steps', 0)),
        knowledge_available=knowledge_available)
    # Model-first harness discipline: only run synchronous contextual query rewriting when
    # deterministic prefetch (web or personal knowledge) actually needs a standalone query.
    # For on-demand ReAct turns, the main model already sees full conversation history.
    needs_standalone_query = bool(
        existing_history and (initial_plan.prefetch_web or initial_plan.personal_allowed)
    )
    query = SkillRouter.resolve_contextual_query(request, existing_history) if needs_standalone_query else request
    plan = (
        plan_retrieval(request, resolved_query=query, web_available=web_available,
            routed_search=bool(skill_res.is_search_intent or weather_intent),
            attachment_only=attachment_only,
            document_task=bool(skill_res.is_generate_intent or skill_res.skill_id in
                               {'docx', 'xlsx', 'pdf', 'pptx', 'html-ppt', 'guizang-ppt'}),
            connected_workflow=bool(getattr(skill_res, 'disclosure_steps', 0)),
            knowledge_available=knowledge_available)
        if query != request else initial_plan
    )
    telemetry.record_guard('retrieval_policy', 'planned', asdict(plan))
    personal = ''
    retain_scanned_knowledge_files([])
    if plan.personal_allowed and not getattr(skill_res, 'disclosure_steps', 0):
        if skill_res.is_knowledge_intent:
            personal = scan_personal_knowledge(prompt=query)
        elif not attachment_only:
            personal = scan_personal_knowledge(prompt=query, auto_match_only=True)
            if personal:
                skill_res.is_knowledge_intent = True
    web = ''
    web_receipts: List[ToolResult] = []
    # 前置明确目标 URL 直取：当用户指令包含明确目标网址时，直接抓取正文作为核心第一手事实
    import re
    explicit_urls = [u.rstrip('.,;') for u in re.findall(r'https?://[^\s)\]>"`]+', request or '')]
    if plan.web_allowed and explicit_urls:
        from .tools import fetch_page
        for target_url in explicit_urls[:2]:
            if deadline is not None and time.monotonic() >= deadline:
                break
            try:
                print(f'🌐 [Harness Direct Fetch] 前置直取目标网页: {target_url}', flush=True)
                page_text = fetch_page(target_url, max_chars=8000, deadline=deadline)
                if page_text and not page_text.startswith(('未能获取', '【安全拦截】', '获取网页内容失败')):
                    web_entry = f"1. [目标页面: {target_url}]({target_url})\n{page_text.strip()}\n\n"
                    web = web_entry + web
                    web_receipts.append(ToolResult.success(
                        data=page_text,
                        text=page_text,
                        provenance={
                            'tool': 'fetch_page',
                            'params': {'url': target_url},
                            'phase': 'prefetch',
                            'structured_vertical': False,
                        },
                    ))
                    telemetry.record_tool_call("fetch_page", {"url": target_url}, "success")
            except Exception as e:
                print(f'⚠️ [Harness Direct Fetch] 前置直取失败 ({target_url}): {e}', flush=True)

    if plan.prefetch_web:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError('Task deadline exceeded before retrieval')
        print(f'🔍 [Harness Web Search] 正在检索: {query}', flush=True)
        search_receipt = _run_prefetch_search(
            perform_multi_web_search,
            _web_tools.perform_multi_web_search,
            _web_tools.perform_multi_web_search_detailed,
            query,
            deadline=deadline,
        )
        search_res = search_receipt.render_text()
        if search_res:
            web_receipts.append(search_receipt)
        web = (web + '\n\n' + search_res).strip() if web else search_res
    documents = get_last_scanned_knowledge_files()
    selected, web, metadata = select_evidence(query, documents, web)
    missing = _missing_facets(plan, metadata, web_receipts=web_receipts)
    supplemented = False
    if missing and (deadline is None or deadline - time.monotonic() >= 10):
        supplement_query = query + (' official installation quickstart configuration' if plan.deployment else ' 官方资料')
        extra_receipt = _run_prefetch_search(
            perform_multi_web_search,
            _web_tools.perform_multi_web_search,
            _web_tools.perform_multi_web_search_detailed,
            supplement_query,
            max_queries=1,
            deadline=deadline,
        )
        extra = extra_receipt.render_text()
        if extra:
            web_receipts.append(extra_receipt)
        selected, web, metadata = select_evidence(query, documents, web + '\n\n' + extra)
        supplemented = True
    telemetry.record_guard('retrieval_coverage', 'supplemented' if supplemented else 'checked', {
        'missingFacets': _missing_facets(plan, metadata, web_receipts=web_receipts), 'supplementUsed': supplemented,
        'assessment': 'source_and_task_facets_only_not_factual_verification'})
    retain_scanned_knowledge_files(selected)
    if documents:
        personal = render_personal_context(selected, prompt=query)
    telemetry.record_guard('retrieval_selection', 'selected', {
        'initialLimit': 5, 'personalCandidates': len(documents), 'selected': metadata,
        'personalChars': len(personal), 'webChars': len(web)})
    if web:
        page_deadline = min(deadline, time.monotonic() + 8) if deadline else time.monotonic() + 8
        try:
            web = enrich_search_context_with_pages(web, max_pages=2,
                max_chars_per_page=4500 if plan.deployment else 2500, deadline=page_deadline)
        except Exception as error:
            telemetry.record_guard('retrieval_pages', 'failed', {'errorType': type(error).__name__})
    return RetrievalContext(personal, web, query, plan, web_receipts=web_receipts)

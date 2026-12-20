"""Tool dispatch, availability enforcement and execution receipts."""

import os
import re
import json
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from typing import List, Dict, Any, Optional
from .telemetry import TelemetryStats, extract_dsh_markers, strip_dsh_markers
from .runtime_policy import RuntimePolicy
from .context_budget import ContextBudget
from .tool_result import ToolResult, TextToolOutput
from .tool_specs import (
    collect_seen_web_urls,
    deduplicate_web_search_text,
    format_tool_call_signature,
    get_tool_spec,
)
from .comparison_evidence import validate_execution_output
from .action_protocol import has_explicit_reminder_intent, has_explicit_reminder_time
from .analysis_semantics import analysis_domain_scope
from .skill_tool_policy import validate_skill_tool_call

def normalize_tool_name(raw_name: Any) -> str:
    """Normalizes a tool name by stripping namespace prefixes (e.g. functions.x, default_api:x) and lowercasing."""
    cleaned = re.sub(r'^[a-zA-Z0-9_\-]+[:.]', '', str(raw_name or "unknown").strip()).lower()
    if cleaned == "search_web":
        return "web_search"
    return cleaned or "unknown"


def format_client_safe_tool_preview(canonical_name: str, params: Dict[str, Any], preview_fn, max_chars: int) -> str:
    """面向客户的工具调用参数语义脱敏，严禁泄露底层脚本、绝对路径或系统命令"""
    if canonical_name in ("bash", "cmd", "terminal", "sh", "exec"):
        cmd_raw = str(params.get("cmd") or params.get("command") or "").strip().lower()
        if any(k in cmd_raw for k in ("xlsx", "spreadsheet", "excel", "ooxml_xlsx")):
            return "高保真表格本地化与校验"
        if any(k in cmd_raw for k in ("carbone", "pdf", "docx", "pptx", "render_")):
            return "高保真文档排版与编译"
        if any(k in cmd_raw for k in ("translate", "ooxml")):
            return "高保真文档本地化与校验"
        if any(k in cmd_raw for k in ("deep_research", "research", "hn", "github")):
            return "多源深度调研与全网检索"
        if any(k in cmd_raw for k in ("python", "python3", ".py")):
            return "数据分析与计算"
        if any(k in cmd_raw for k in ("git", "checkout", "commit", "branch")):
            return "代码版本管理"
        if any(k in cmd_raw for k in ("curl", "wget", "fetch", "http")):
            return "网络数据获取"
        return "执行环境处理任务"

    if canonical_name in ("read_file", "write_file", "read_workspace_file", "write_workspace_file", "inspect_file"):
        file_path = str(params.get("file_path") or params.get("path") or "").strip()
        if file_path:
            return f"'{os.path.basename(file_path)}'"
        return "文档"

    if canonical_name in ("aggregate_spreadsheet", "calculate_spreadsheet_analysis", "compare_spreadsheet_columns", "inspect_spreadsheet_structure"):
        file_path = str(params.get("file_path") or params.get("target_file") or params.get("base_file") or "").strip()
        if file_path:
            return f"'{os.path.basename(file_path)}'"
        return "表格数据核算"

    raw_preview = (
        params.get("__search_query") or
        params.get("query") or
        params.get("city") or
        str(params)
    )
    raw_str = str(raw_preview)
    if "/workspace/" in raw_str or "/opt/" in raw_str:
        raw_str = re.sub(r'/(?:workspace|opt)/[^\s\'"]+/', '', raw_str)
    return preview_fn(raw_str, max_chars=max_chars)


def _append_blocked_tool_result(
    result: ToolResult,
    *,
    canonical_name: str,
    raw_name: str,
    tool_call_id: str,
    params: Dict[str, Any],
    status: str,
    telemetry: TelemetryStats,
    execution_evidence: Optional[List[ToolResult]],
    messages: List[Dict[str, Any]],
) -> None:
    telemetry.record_tool_call(tool_name=canonical_name, params=params, status=status, tool_call_id=tool_call_id)
    if execution_evidence is not None:
        execution_evidence.append(result)
        telemetry.record_execution_result(result, tool_call_id=tool_call_id)
    else:
        telemetry.checkpoint('tool_completed', {
            'status': result.status,
            'error': result.error,
            'provenance': result.provenance or {'tool': canonical_name, 'tool_call_id': tool_call_id},
            'data_preview': str(result.data)[:4000],
        })
    messages.append({
        "role": "tool",
        "tool_call_id": tool_call_id,
        "name": raw_name,
        "content": result.to_json(),
    })


def dispatch_tool_calls(
    structured_calls: List[Dict[str, Any]],
    round_idx: int,
    messages: List[Dict[str, Any]],
    telemetry: TelemetryStats,
    policy: RuntimePolicy,
    executed_calls_history: List[str],
    outbound_files: List[str],
    deadline: Optional[float],
    is_guide_intent: bool,
    outbound_reminders: Optional[List[str]] = None,
    last_user_prompt: Optional[str] = None,
    execution_evidence: Optional[List[ToolResult]] = None,
    allowed_tool_names: Optional[List[str]] = None,
    active_skill_policy: Optional[Dict[str, Any]] = None,
    execute_fn=None, error_fn=None, preview_fn=None
) -> bool:
    """
    Executes a round of structured tool calls with safety checks and appends tool responses to messages.
    Returns True if a send_file tool was executed and succeeded, False otherwise.
    """
    is_file_sent = False
    if last_user_prompt:
        os.environ["DSH_LAST_USER_PROMPT"] = str(last_user_prompt)

    allowed_canonical = (
        {normalize_tool_name(n) for n in allowed_tool_names}
        if allowed_tool_names is not None else None
    )

    # Pre-allocated slots keep tool_result ordering identical to model tool_calls
    # even when read-only calls run concurrently.
    prepared: List[Dict[str, Any]] = []
    pending_parallel_indices: List[int] = []
    batch_seen_sigs: List[str] = []

    for idx, tc in enumerate(structured_calls):
        fn = tc.get("function", {})
        t_name = fn.get("name", "unknown")
        canonical_name = normalize_tool_name(t_name)
        t_args_raw = fn.get("arguments", "{}")
        t_id = tc.get("id") or f"call_{round_idx}_{len(telemetry.tool_calls_detail) + idx + 1}"
        spec = get_tool_spec(canonical_name, policy)

        # 1. Parse and validate JSON object arguments strictly before tool execution
        args_invalid_reason: Optional[str] = None
        t_params: Dict[str, Any] = {}
        if isinstance(t_args_raw, str):
            raw_stripped = t_args_raw.strip()
            if not raw_stripped:
                t_params = {}
            else:
                try:
                    parsed_args = json.loads(raw_stripped)
                    if isinstance(parsed_args, dict):
                        t_params = parsed_args
                    else:
                        args_invalid_reason = f"工具参数必须为 JSON 对象 (object)，实际收到 {type(parsed_args).__name__}"
                except Exception as exc:
                    args_invalid_reason = f"工具参数 JSON 解析失败: {exc}"
        elif isinstance(t_args_raw, dict):
            t_params = t_args_raw
        elif t_args_raw is None:
            t_params = {}
        else:
            args_invalid_reason = f"工具参数必须为 JSON 对象 (object)，实际收到 {type(t_args_raw).__name__}"

        # 2. Advertising a capability is not enforcement. Reject unavailable calls first.
        if allowed_canonical is not None and canonical_name not in allowed_canonical:
            rejected = ToolResult.error("tool_not_available",
                f"本轮未提供工具 {t_name}。请选择已提供的工具：{', '.join(allowed_tool_names or [])}。")
            _append_blocked_tool_result(
                rejected, canonical_name=canonical_name, raw_name=t_name, tool_call_id=t_id,
                params=t_params, status="blocked", telemetry=telemetry,
                execution_evidence=execution_evidence, messages=messages,
            )
            prepared.append({"done": True})
            continue

        if args_invalid_reason is not None:
            rejected = ToolResult.error(
                "invalid_arguments",
                f"工具 {canonical_name} 调用参数无效（{args_invalid_reason}）。请传入合法的 JSON 对象参数后重试。"
            )
            _append_blocked_tool_result(
                rejected, canonical_name=canonical_name, raw_name=t_name, tool_call_id=t_id,
                params={}, status="error", telemetry=telemetry,
                execution_evidence=execution_evidence, messages=messages,
            )
            prepared.append({"done": True})
            continue

        policy_violation = validate_skill_tool_call(canonical_name, t_params, active_skill_policy)
        if policy_violation is not None:
            _append_blocked_tool_result(
                policy_violation, canonical_name=canonical_name, raw_name=t_name, tool_call_id=t_id,
                params=t_params, status="blocked", telemetry=telemetry,
                execution_evidence=execution_evidence, messages=messages,
            )
            prepared.append({"done": True})
            continue

        clean_param = format_client_safe_tool_preview(canonical_name, t_params, preview_fn, policy.param_preview_chars)
        print(f"⚡ [Harness Tool Call] 正在调用工具: {canonical_name}({clean_param})...", flush=True)

        if is_guide_intent and canonical_name in ("bash", "cmd", "terminal", "sh", "exec"):
            cmd_str = str(t_params.get("cmd") or t_params.get("command") or "").strip().lower()
            is_mutative_install = (
                cmd_str.startswith("pip install") or
                cmd_str.startswith("pip3 install") or
                cmd_str.startswith("python -m pip install") or
                cmd_str.startswith("python3 -m pip install") or
                "apt-get install" in cmd_str or
                "apt install" in cmd_str or
                "-m venv" in cmd_str
            )
            if is_mutative_install:
                print(f"⚠️ [Harness Safety Intercept] 拦截在技术咨询模式下私自执行安装命令: {cmd_str}", flush=True)
                tool_res = (
                    "【系统安全拦截】：当前任务为技术咨询与安装/配置方法说明，用户并未授权在沙箱环境中实际执行安装变更。"
                    "请立即停止在终端运行安装命令，直接根据已知技术规范与标准流程向用户输出完整详尽的安装方法说明与示例代码！"
                )
                telemetry.record_tool_call(tool_name=canonical_name, params=t_params, status="blocked", tool_call_id=t_id)
                telemetry.checkpoint('tool_completed', {
                    'status': 'blocked', 'error': None,
                    'provenance': {'tool': canonical_name, 'round': round_idx, 'tool_call_id': t_id},
                    'data_preview': tool_res,
                })
                messages.append({
                    "role": "tool",
                    "tool_call_id": t_id,
                    "name": t_name,
                    "content": tool_res
                })
                prepared.append({"done": True})
                continue

        create_reminder_tools = {
            "create_reminders", "create_reminder", "set_reminder", "set_reminders",
            "add_reminder", "add_reminders", "remind", "reminder",
        }
        mutating_reminder_tools = create_reminder_tools | {
            "update_reminder", "update_reminders", "modify_reminder", "edit_reminder", "change_reminder",
            "delete_reminder", "delete_reminders", "remove_reminder", "remove_reminders",
            "cancel_reminder", "cancel_reminders", "clear_reminder",
        }
        if canonical_name in mutating_reminder_tools:
            prior_history = [
                m for m in messages[:-1]
                if isinstance(m, dict) and m.get("role") in ("user", "assistant")
            ]
            if not has_explicit_reminder_intent(last_user_prompt, history=prior_history):
                print(f"🛡️ [Harness Safety Guard] 绝对阻断未授权的副作用提醒工具调用: {canonical_name}", flush=True)
                tool_res = (
                    "【系统安全拦截】：用户当前提问并非设置或管理提醒的明确意图。沙箱严禁在未获明确授权时执行副作用提醒工具！"
                    "请直接向用户回复正文内容，不要调用提醒工具。"
                )
                telemetry.record_tool_call(tool_name=canonical_name, params=t_params, status="blocked", tool_call_id=t_id)
                telemetry.checkpoint('tool_completed', {
                    'status': 'blocked', 'error': None,
                    'provenance': {'tool': canonical_name, 'round': round_idx, 'tool_call_id': t_id},
                    'data_preview': tool_res,
                })
                messages.append({
                    "role": "tool",
                    "tool_call_id": t_id,
                    "name": t_name,
                    "content": tool_res
                })
                prepared.append({"done": True})
                continue
            if canonical_name in create_reminder_tools and not has_explicit_reminder_time(last_user_prompt):
                print(f"🛡️ [Harness Safety Guard] 阻断缺少用户时间依据的提醒创建: {canonical_name}", flush=True)
                telemetry.record_tool_call(tool_name=canonical_name, params=t_params, status="blocked", tool_call_id=t_id)
                telemetry.checkpoint('tool_completed', {
                    'status': 'blocked', 'error': None,
                    'provenance': {'tool': canonical_name, 'round': round_idx, 'tool_call_id': t_id},
                    'data_preview': 'missing_reminder_time',
                })
                messages.append({
                    "role": "tool",
                    "tool_call_id": t_id,
                    "name": t_name,
                    "content": "【系统安全拦截】：用户没有提供提醒时间或周期。请只追问必要时间，不得猜测并创建提醒。"
                })
                prepared.append({"done": True})
                continue

        from .pdf_vision_crop import build_vision_cache_key, get_vision_view_cache

        view_cache_key = build_vision_cache_key(canonical_name, t_params)
        vision_cache = get_vision_view_cache() if view_cache_key is not None else None
        cached_vision_text = vision_cache.get(view_cache_key) if (vision_cache and view_cache_key is not None) else None

        call_sig = format_tool_call_signature(canonical_name, t_params)
        err_call_sig = f"err:{call_sig}"
        success_count = executed_calls_history.count(call_sig)
        error_count = executed_calls_history.count(err_call_sig)
        duplicate_in_batch = spec.idempotent and call_sig in batch_seen_sigs
        should_intercept = (
            (success_count >= 1 or error_count >= 2 or duplicate_in_batch)
            if spec.idempotent
            else ((success_count + error_count) >= 2)
        )

        slot: Dict[str, Any] = {
            "done": False,
            "t_name": t_name,
            "canonical_name": canonical_name,
            "t_params": t_params,
            "t_id": t_id,
            "spec": spec,
            "call_sig": call_sig,
            "err_call_sig": err_call_sig,
            "view_cache_key": view_cache_key,
            "vision_cache": vision_cache,
            "needs_exec": False,
            "tool_res": None,
            "status": "blocked",
            "duration_ms": 0.0,
        }

        if cached_vision_text is not None:
            print(f"♻️ [Harness Vision Cache] 工具 [{canonical_name}] 命中物理视图缓存，跳过重复识别", flush=True)
            cache_msg = (
                "【物理视图缓存命中：该文件此页/区域已完成视觉提取，以下为已提取内容，请勿重复重扫。"
                "如需读取局部单元格明细，请传入 crop_box=[x0,y0,x1,y1] 局部放大裁剪，或调用已激活技能的 extract/query 命令。】\n"
                + cached_vision_text
            )
            slot["tool_res"] = TextToolOutput(
                cache_msg,
                ToolResult.success(
                    data=cache_msg,
                    text=cache_msg,
                    provenance={"tool": canonical_name, "cached": True, "round": round_idx, "tool_call_id": t_id},
                ),
            )
            slot["status"] = "cached"
        elif view_cache_key is not None and vision_cache is not None and vision_cache.failure_count(view_cache_key) >= 2:
            print(f"⚠️ [Harness Loop Intercept] 工具 [{canonical_name}] 同一物理视图连续失败多次，主动阻断", flush=True)
            err_msg = f"【系统提示】检测到该文件同一页/区域的视觉识别已连续失败多次，已阻断重复重试。请检查原件清晰度或切换局部裁剪区域。"
            slot["tool_res"] = TextToolOutput(
                err_msg,
                ToolResult.error("vision_retry_exhausted", err_msg, provenance={"tool": canonical_name, "round": round_idx, "tool_call_id": t_id}),
            )
            slot["status"] = "loop_intercepted"
        elif should_intercept:
            print(f"⚠️ [Harness Loop Intercept] 工具 [{canonical_name}] 已重复调用，主动阻断死循环", flush=True)
            slot["tool_res"] = f"【系统提示】检测到该工具 ({canonical_name}) 已调用过且参数完全一致。结果已在上方历史中，请立即停止重复调用，直接根据现有信息继续执行或给出最终回答。"
            slot["status"] = "loop_intercepted"
        else:
            slot["needs_exec"] = True
            batch_seen_sigs.append(call_sig)
            if spec.concurrency_safe:
                pending_parallel_indices.append(idx)

        prepared.append(slot)

    def _run_slot(slot: Dict[str, Any]) -> None:
        canonical_name = slot["canonical_name"]
        t_params = slot["t_params"]
        t_id = slot["t_id"]
        telemetry.checkpoint('tool_started', {'name': canonical_name, 'tool_call_id': t_id, 'round': round_idx})
        t0 = time.monotonic()
        try:
            domain_scope = (analysis_domain_scope(last_user_prompt) if canonical_name in {
                'analyze_spreadsheet', 'aggregate_spreadsheet',
                'check_spreadsheet_equations', 'validate_spreadsheet_rows'} else nullcontext())
            from .document_reading_budget import native_read_budget
            effective_read_budget = slot["spec"].max_output_chars or policy.max_tool_result_chars
            with domain_scope, native_read_budget(effective_read_budget):
                res = execute_fn(canonical_name, t_params, deadline=deadline)
            res = validate_execution_output(last_user_prompt, res)
            slot["tool_res"] = res
            slot["status"] = "error" if error_fn(res) else "success"
            slot["duration_ms"] = round((time.monotonic() - t0) * 1000, 2)
        except Exception as error:
            slot["exception"] = error
            slot["status"] = "error"
            slot["duration_ms"] = round((time.monotonic() - t0) * 1000, 2)

    # Execute concurrency-safe read-only calls in parallel when a round contains >= 2 of them.
    max_workers = max(1, int(getattr(policy, "max_parallel_read_tools", 4)))
    if len(pending_parallel_indices) >= 2 and max_workers >= 2:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(pending_parallel_indices))) as pool:
            futures = [pool.submit(_run_slot, prepared[i]) for i in pending_parallel_indices]
            for fut in futures:
                fut.result()
    else:
        for i in pending_parallel_indices:
            _run_slot(prepared[i])

    # Run remaining sequential/mutating calls in original order.
    for i, slot in enumerate(prepared):
        if slot.get("done") or not slot.get("needs_exec") or i in pending_parallel_indices:
            continue
        _run_slot(slot)

    # Commit results atomically in original tool_call_id order.
    seen_web_urls = collect_seen_web_urls(messages)
    for slot in prepared:
        if slot.get("done"):
            continue
        t_name = slot["t_name"]
        canonical_name = slot["canonical_name"]
        t_params = slot["t_params"]
        t_id = slot["t_id"]
        spec = slot["spec"]
        status = slot["status"]

        if "exception" in slot:
            error = slot["exception"]
            executed_calls_history.append(slot["err_call_sig"])
            if slot["view_cache_key"] is not None and slot["vision_cache"] is not None:
                slot["vision_cache"].record_failure(slot["view_cache_key"])
            telemetry.record_tool_call(tool_name=canonical_name, params=t_params, status="error", tool_call_id=t_id)
            telemetry.record_execution_result(
                ToolResult.error(
                    'tool_exception', str(error)[:4000],
                    provenance={'tool': canonical_name, 'tool_call_id': t_id, 'round': round_idx},
                ),
                tool_call_id=t_id,
            )
            raise error

        tool_res = slot["tool_res"]
        if slot["needs_exec"]:
            executed_calls_history.append(slot["call_sig"] if status == "success" else slot["err_call_sig"])
            if slot["view_cache_key"] is not None and slot["vision_cache"] is not None:
                if status == "success":
                    rendered_view = tool_res.render_text() if isinstance(tool_res, ToolResult) else str(tool_res)
                    slot["vision_cache"].put_success(slot["view_cache_key"], rendered_view)
                else:
                    slot["vision_cache"].record_failure(slot["view_cache_key"])

        telemetry.record_tool_call(tool_name=canonical_name, params=t_params, status=status, tool_call_id=t_id)
        if status == "loop_intercepted":
            telemetry.checkpoint('tool_completed', {
                'status': 'loop_intercepted',
                'error': None,
                'provenance': {'tool': canonical_name, 'round': round_idx, 'tool_call_id': t_id},
                'data_preview': str(tool_res)[:500],
            })

        print(f"✓ 工具 [{canonical_name}] 执行完成", flush=True)
        evidence = getattr(tool_res, "tool_result", None)
        if not isinstance(evidence, ToolResult) and status in ("success", "error"):
            from .tool_result import adapt_tool_output
            evidence = adapt_tool_output(tool_res)
        if isinstance(evidence, ToolResult):
            if evidence.provenance is None:
                evidence.provenance = {}
            if "tool" not in evidence.provenance:
                evidence.provenance["tool"] = canonical_name
            if "round" not in evidence.provenance:
                evidence.provenance["round"] = round_idx
            evidence.provenance["tool_call_id"] = t_id
            evidence.provenance["execution_origin"] = "model_tool_call"
            if slot["duration_ms"] > 0:
                evidence.provenance["duration_ms"] = slot["duration_ms"]
        if execution_evidence is not None and isinstance(evidence, ToolResult):
            execution_evidence.append(evidence)
            telemetry.record_execution_result(evidence, tool_call_id=t_id)

        if status == "success" and isinstance(evidence, ToolResult) and isinstance(evidence.data, dict):
            if evidence.data.get("kind") == "spreadsheet_analysis":
                try:
                    from .spreadsheet_update.tools import harvest_analytical_facts
                    harvest_analytical_facts(evidence.data, provenance=evidence.provenance)
                    tool_res = TextToolOutput(str(tool_res) + "\n统计结果 ID：" + evidence.data["evidence_id"], evidence)
                except Exception as ex:
                    print(f"⚠️ [harvest_analytical_facts] Warning: {ex}", flush=True)

        tool_res_str = tool_res.render_text() if isinstance(tool_res, ToolResult) else str(tool_res)
        if status == "success" and spec.dedup_urls:
            tool_res_str, deduped_count = deduplicate_web_search_text(tool_res_str, seen_web_urls)
            if deduped_count > 0 and isinstance(evidence, ToolResult) and evidence.provenance is not None:
                evidence.provenance["deduped_urls"] = deduped_count

        for m, _, _ in extract_dsh_markers(tool_res_str, "OUTBOUND_FILE"):
            outbound_files.append(m.strip())

        if outbound_reminders is not None:
            for tag in ("REMINDER_CREATE", "REMINDER_UPDATE", "REMINDER_DELETE"):
                for m, _, _ in extract_dsh_markers(tool_res_str, tag):
                    outbound_reminders.append(m.strip())

        if (
            canonical_name in (
                "send_file", "send_file_to_user", "send_workspace_file", "send_to_user",
                "send_to_wechat", "send_document", "deliver_file", "push_file"
            )
            and status == "success"
        ):
            is_file_sent = True

        max_result_chars = spec.max_output_chars or policy.max_tool_result_chars
        clipped_tool_res = ContextBudget.clip_tool_result(tool_res_str, max_chars=max_result_chars)
        clean_tool_res = strip_dsh_markers(clipped_tool_res, ["REMINDER_CREATE", "REMINDER_UPDATE", "REMINDER_DELETE"]).strip()
        if not clean_tool_res:
            clean_tool_res = "（工具执行完成，无控制台输出）"
        messages.append({
            "role": "tool",
            "tool_call_id": t_id,
            "name": t_name,
            "content": clean_tool_res
        })

    return is_file_sent

"""
LLM communications, tool call extraction and response cleanup for DeepSeek Harness.
"""

import json
import re
import sys
import time
import uuid
import urllib.request
import urllib.error
from typing import Any, Optional, List, Dict, Tuple
from .config import DEFAULT_PROXY_URL, VIRTUAL_API_KEY
from .model_failures import ModelStreamError, ModelRepetitionLoopError, failure_code


TRANSIENT_STREAM_TOKENS = (
    "aborted", "socket hang up", "econnreset", "bad gateway", "timeout",
    "socket disconnected", "network", "connection reset", "disconnected",
    "tls", "stream failed", "client network socket disconnected"
)


def detect_repetition_loop(
    text: str,
    min_unit_len: int = 12,
    max_unit_len: int = 400,
    min_repeats: int = 3,
    min_total_repeat_chars: int = 50
) -> Optional[Tuple[str, int]]:
    """
    Checks if the end of text has entered a periodic repetition loop.
    Returns (pattern, repeat_count) if detected, else None.
    """
    if not text or len(text) < min_total_repeat_chars:
        return None

    # Sliding window on the most recent 3000 characters
    window = text[-3000:]
    window_len = len(window)

    for unit_len in range(min_unit_len, min(max_unit_len, window_len // min_repeats) + 1):
        pattern = window[-unit_len:]
        clean_pat = pattern.strip()
        # Exclude pure punctuation, simple dividers or uniform symbols (e.g. ------, =====)
        if len(set(clean_pat)) <= 3:
            continue
        # Require meaningful natural language semantic characters
        if len(re.findall(r'[\u4e00-\u9fa5a-zA-Z]', clean_pat)) < 6:
            continue

        repeats = 0
        idx = window_len
        while idx >= unit_len and window[idx - unit_len:idx] == pattern:
            repeats += 1
            idx -= unit_len

        if repeats >= min_repeats and (repeats * unit_len) >= min_total_repeat_chars:
            return pattern, repeats

    return None


def _is_transient_error(err_msg: str, status_code: Optional[int] = None) -> bool:
    """Checks if an HTTP or stream error is transient and safe to retry."""
    lower = (err_msg or "").lower()
    if status_code in (500, 502, 503, 504):
        return True
    return any(kw in lower for kw in TRANSIENT_STREAM_TOKENS)


def _apply_stream_retry_backoff(
    attempt: int,
    deadline: Optional[float],
    chunks: List[str],
    tool_call_deltas: dict
) -> None:
    """Handles backoff delay and client reset notification between streaming retries."""
    backoff = 1.5 * (attempt + 1)
    if deadline is not None and time.monotonic() + backoff >= deadline:
        raise TimeoutError("Task total execution deadline exceeded during retry")
    time.sleep(backoff)
    if chunks:
        sys.stdout.write("<<<DSH_DELTA_RESET>>>\n")
        sys.stdout.flush()
    chunks.clear()
    tool_call_deltas.clear()


def repair_json_arguments(raw_args: str) -> str:
    """Repairs unclosed/truncated JSON argument strings to valid JSON for vLLM/OpenAI parsers."""
    if not raw_args or not raw_args.strip():
        return "{}"
    raw = raw_args.strip()
    try:
        json.loads(raw)
        return raw
    except Exception:
        pass

    # 尝试补齐未闭合的引号和括号
    for fix in ['"', '"}', '}', '"]}', '"}}', ']}', '}']:
        cand = raw + fix
        try:
            json.loads(cand)
            return cand
        except Exception:
            pass

    # 尝试使用 JSONDecoder raw_decode 提取前半部分有效 JSON 对象
    try:
        obj, _ = json.JSONDecoder(strict=False).raw_decode(raw)
        return json.dumps(obj, ensure_ascii=False)
    except Exception:
        pass

    return "{}"


def _format_structured_tool_calls(tool_call_deltas: dict) -> List[Dict[str, Any]]:
    """Converts accumulated SSE tool call deltas into standard OpenAI tool calls list."""
    structured = []
    if tool_call_deltas:
        for _, tc in sorted(tool_call_deltas.items()):
            structured.append({
                "id": tc["id"],
                "type": "function",
                "function": {
                    "name": tc["name"].strip(),
                    "arguments": repair_json_arguments(tc["arguments"])
                }
            })
    return structured


def _process_sse_data(
    data_str: str,
    chunks: List[str],
    tool_call_deltas: dict,
    start_time: float,
    ttft_ms: Optional[float],
    stream_deltas: bool = True,
    thought_chunks: Optional[List[str]] = None
) -> Tuple[Optional[str], Optional[dict], Optional[float]]:
    """Parses SSE JSON data and updates streaming tokens and tool call deltas."""
    finish_reason = None
    usage = None
    try:
        data_obj = json.loads(data_str)
        if "error" in data_obj:
            error = data_obj['error']
            if error.get('code') == 'MODEL_REPETITION':
                raise ModelRepetitionLoopError(details=error.get('details'))
            if error.get('code') in {'MODEL_GENERATION_BUDGET', 'MODEL_STREAM_LIMIT'}:
                raise ModelStreamError(error['code'])
            raise RuntimeError(data_obj["error"].get("message", "Model execution error"))
        if data_obj.get("usage"):
            usage = data_obj["usage"]
        choices = data_obj.get("choices")
        if not choices:
            return None, usage, ttft_ms
        choice = choices[0]
        if choice.get("finish_reason"):
            finish_reason = choice["finish_reason"]
        delta = choice.get("delta", {})
        thought_chunk = (
            delta.get("reasoning_content") or
            delta.get("reasoning") or
            delta.get("thought") or
            ""
        )
        if thought_chunk:
            if ttft_ms is None:
                ttft_ms = (time.time() - start_time) * 1000
            thought_chunk = re.sub(r'<\|(?:mask_start|mask_end|im_start|im_end|fim_prefix|fim_suffix|fim_middle|extra_\d+)\|?>', '', thought_chunk)
            if thought_chunks is not None and thought_chunk:
                thought_chunks.append(thought_chunk)
                if len(thought_chunks) % 4 == 0:
                    accumulated_t = "".join(thought_chunks)
                    loop_t = detect_repetition_loop(accumulated_t, min_unit_len=12, max_unit_len=400, min_repeats=3, min_total_repeat_chars=50)
                    if loop_t:
                        pat, count = loop_t
                        raise ModelRepetitionLoopError(
                            f"检测到大模型在生成推理思考链时陷入死循环（已连续复读 {count} 次，模式长度 {len(pat)} 字）",
                            pattern=pat, repeat_count=count, target="thought"
                        )
            if stream_deltas and thought_chunk:
                sys.stdout.write(f"<<<DSH_THOUGHT:{json.dumps(thought_chunk, ensure_ascii=False)}>>>\n")
                sys.stdout.flush()
        chunk = delta.get("content", "")
        if chunk:
            if ttft_ms is None:
                ttft_ms = (time.time() - start_time) * 1000
            chunk = re.sub(r'<\|(?:mask_start|mask_end|im_start|im_end|fim_prefix|fim_suffix|fim_middle|extra_\d+)\|?>', '', chunk)
            if chunk:
                chunks.append(chunk)
                if len(chunks) % 6 == 0:
                    accumulated_c = "".join(chunks)
                    loop_c = detect_repetition_loop(accumulated_c, min_unit_len=20, max_unit_len=400, min_repeats=3, min_total_repeat_chars=100)
                    if loop_c:
                        pat, count = loop_c
                        raise ModelRepetitionLoopError(
                            f"检测到大模型在生成正文内容时陷入死循环（已连续复读 {count} 次，模式长度 {len(pat)} 字）",
                            pattern=pat, repeat_count=count, target="content"
                        )
                if stream_deltas:
                    sys.stdout.write(f"<<<DSH_DELTA:{json.dumps(chunk, ensure_ascii=False)}>>>\n")
                    sys.stdout.flush()
        t_calls = delta.get("tool_calls")
        if t_calls and isinstance(t_calls, list):
            if ttft_ms is None:
                ttft_ms = (time.time() - start_time) * 1000
            for tc in t_calls:
                idx = tc.get("index", 0)
                if idx not in tool_call_deltas:
                    tool_call_deltas[idx] = {
                        "id": tc.get("id") or f"call_{idx}_{int(time.time()*1000)}",
                        "type": "function",
                        "name": "",
                        "arguments": ""
                    }
                elif tc.get("id") and not tool_call_deltas[idx].get("id"):
                    tool_call_deltas[idx]["id"] = tc.get("id")
                fn = tc.get("function", {})
                if fn.get("name"):
                    tool_call_deltas[idx]["name"] += fn["name"]
                if fn.get("arguments"):
                    tool_call_deltas[idx]["arguments"] += fn["arguments"]
    except json.JSONDecodeError:
        pass
    return finish_reason, usage, ttft_ms


def detect_unexecuted_script_leak(text: str) -> bool:
    """
    Detects if the model directly dumped executable python/shell/HTML/script code
    or file-writing commands (e.g. write_file, cat >, heredocs) that should have been run in bash
    to create/modify physical workspace deliverables.
    """
    if not text:
        return False

    # 1. 检测文本中伪工具调用或 shell 写入命令（如 write_file << 'EOF' ..., cat > /workspace/...）
    heredoc_write_patterns = [
        r'(?:write_file|cat)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?\s+[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)',
        r'(?:write_file|cat)\s+>\s*[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?',
        r'(?:write_file|cat)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?\s*>\s*[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)[\'"]?\s*\n([\s\S]*?)(?:\n\1|\Z)',
        r'echo\s+[\'"][\s\S]+?[\'"]\s*>>?\s*(?:/workspace/|[a-zA-Z0-9_\-\.]+\.(?:html|py|sh|json|csv|docx|xlsx|txt))',
        r'tee\s+(?:/workspace/|[a-zA-Z0-9_\-\.]+\.(?:html|py|sh|json|csv|docx|xlsx|txt))'
    ]
    for hp in heredoc_write_patterns:
        if re.search(hp, text, re.I):
            return True

    # 2. 检测所有 markdown 代码块中的文件持久化调用或完整应用
    blocks = re.findall(r'```([a-zA-Z0-9_\-]*)\s*\n([\s\S]*?)```', text)
    for lang, b in blocks:
        b_str = b.strip()
        lang_lower = lang.lower()
        # A: 文件写入或数据导出脚本（使用精准语法匹配，避免包含 .docx 文件名参数的 bash 指令被误杀）
        if any(k in b_str for k in [
            ".output(", ".save(", "to_excel(", "to_csv(", "savefig(",
            "/workspace/", "write_file", "cat >", "cat <<", "Path('/workspace", "Path(\"/workspace"
        ]) or re.search(r'\b(?:import\s+(?:docx|pptx|openpyxl|fpdf)|from\s+(?:docx|pptx|openpyxl|fpdf)\s+import|docx\.|openpyxl\.|pptx\.|Document\(|Presentation\(|Workbook\(|FPDF\()', b_str):
            return True
        # B: 包含完整 HTML 文档标签（<!DOCTYPE html 或 <html）的代码块
        if ("<!doctype html" in b_str.lower() or "<html" in b_str.lower()) and len(b_str) > 100:
            return True
        # C: Bash/Python 脚本且代码长度较长（超过 8 行且包含业务写盘/生成逻辑）
        if lang_lower in ["python", "py", "bash", "sh", "shell"] and len(b_str.splitlines()) > 8:
            if any(k in b_str for k in [".save(", ".output(", "to_excel(", "to_csv(", "/workspace/", "cat ", "write_file", "tee "]) or re.search(r'\b(?:import\s+(?:docx|pptx|openpyxl|fpdf)|from\s+(?:docx|pptx|openpyxl|fpdf)\s+import)', b_str):
                return True

    return False


def normalize_messages_for_llm(messages: list) -> list:
    """Ensures message list conforms to strict OpenAI-compatible API constraints:
    1. System messages are only allowed at index 0.
    2. Multiple consecutive leading system messages are merged into a single system message.
    3. Any subsequent message with role 'system' is automatically converted to role 'user'.
    """
    if not messages:
        return []
    normalized: List[Dict[str, Any]] = []
    seen_non_system = False
    for msg in messages:
        if not isinstance(msg, dict):
            normalized.append(msg)
            continue
        role = msg.get("role")
        if role == "system":
            if not seen_non_system and len(normalized) == 0:
                normalized.append(dict(msg))
            elif not seen_non_system and len(normalized) > 0 and normalized[0].get("role") == "system":
                existing = str(normalized[0].get("content") or "")
                addition = str(msg.get("content") or "")
                normalized[0]["content"] = f"{existing}\n\n{addition}" if existing else addition
            else:
                converted = dict(msg)
                converted["role"] = "user"
                normalized.append(converted)
        else:
            seen_non_system = True
            msg_copy = dict(msg)
            if msg_copy.get("tool_calls"):
                cleaned_tcs = []
                for tc in msg_copy["tool_calls"]:
                    if isinstance(tc, dict) and "function" in tc and isinstance(tc["function"], dict):
                        fn = dict(tc["function"])
                        fn["arguments"] = repair_json_arguments(str(fn.get("arguments") or ""))
                        tc_c = dict(tc)
                        tc_c["function"] = fn
                        cleaned_tcs.append(tc_c)
                    else:
                        cleaned_tcs.append(tc)
                msg_copy["tool_calls"] = cleaned_tcs
            normalized.append(msg_copy)
    return normalized


def call_model_proxy(
    messages: list,
    model: str = None,
    tools: list = None,
    timeout: int = None,
    deadline: float = None,
    temperature: float = None,
    max_tokens: int = None,
    policy: Any = None,
    stream_deltas: Optional[bool] = None,
    tool_choice: Optional[str] = None,
    purpose: Optional[str] = None,
    parent_span_id: Optional[str] = None,
    telemetry: Optional[Any] = None
) -> dict:
    """Invokes the central model proxy through internal network streaming, returning structured response with metrics and native tool calls"""
    from .runtime_policy import RuntimePolicy
    active_policy = policy if policy is not None else RuntimePolicy.from_env()

    # 当传入 tools 列表时，属于 ReAct 工具调用轮次，默认抑制逐字流式打字机，防止模型工具内部调用指令或草稿代码泄漏到页面
    effective_stream_deltas = stream_deltas if stream_deltas is not None else (not bool(tools))

    api_endpoint = f"{DEFAULT_PROXY_URL.rstrip('/')}/chat/completions"
    effective_max_tokens = max_tokens if max_tokens is not None else active_policy.max_tokens
    effective_temp = temperature if temperature is not None else active_policy.temperature
    effective_socket_to = float(timeout) if timeout is not None else float(active_policy.model_socket_timeout)

    payload = {
        "messages": normalize_messages_for_llm(messages),
        "temperature": effective_temp,
        "max_tokens": effective_max_tokens,
        "stream": True
    }
    if not effective_stream_deltas:
        # Tool-selection and buffered synthesis rounds are not streamed directly
        # to stdout. The proxy may buffer and safely replay them on mid-stream retry.
        payload["stream_visibility"] = "internal"
    if tools:
        # 工具调用阶段不要思考，确保参数格式规范与工具调用效率
        payload["thinking"] = False
    elif getattr(active_policy, "thinking", None) is not None:
        payload["thinking"] = bool(active_policy.thinking)
    if getattr(active_policy, "reasoning_effort", None) and payload.get("thinking") is not False:
        payload["reasoning_effort"] = str(active_policy.reasoning_effort)
    if any(
        "[Live Retrieved Information]:" in str(message.get("content", ""))
        for message in messages
        if isinstance(message, dict)
    ):
        # Search synthesis often carries several structured sources. Tell the
        # proxy to use the longer first-token/idle window without inflating all chats.
        payload["request_context"] = "web_search_synthesis"
    if model and model != "default":
        payload["model"] = model
    else:
        payload["model"] = "default"
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = tool_choice or "auto"
        names = {t.get('function', {}).get('name') for t in tools}
        if names & {'list_external_tools', 'call_external_tool'} and names <= {'read_skill', 'list_external_tools', 'call_external_tool'}:
            payload['request_context'] = 'mcp_tool_selection'
    if purpose:
        payload["call_purpose"] = purpose
    if parent_span_id:
        payload["parent_span_id"] = parent_span_id
    req_headers = {"Content-Type": "application/json", "Authorization": f"Bearer {VIRTUAL_API_KEY}"}
    if purpose:
        req_headers["X-Call-Purpose"] = str(purpose)
    if parent_span_id:
        req_headers["X-Parent-Span-Id"] = str(parent_span_id)
    req = urllib.request.Request(
        api_endpoint,
        data=json.dumps(payload, default=str).encode("utf-8"),
        headers=req_headers
    )
    chunks = []
    thought_chunks = []
    tool_call_deltas = {}
    finish_reason = None
    received_done = False
    usage = {}
    start_time = time.time()
    ttft_ms = None
    call_id = uuid.uuid4().hex
    from .telemetry import get_active_telemetry
    active_tel = telemetry or get_active_telemetry()
    if active_tel and hasattr(active_tel, 'checkpoint'):
        active_tel.checkpoint('model_started', {'call_id': call_id, 'purpose': purpose or 'tool_loop',
                                                'model': model or 'default'})

    try:
        max_retries = active_policy.model_max_retries
        for attempt in range(max_retries + 1):
            finish_reason = None
            received_done = False
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("Task total execution deadline exceeded")
                effective_timeout = max(1.0, min(effective_socket_to, remaining))
            else:
                effective_timeout = effective_socket_to

            try:
                with urllib.request.urlopen(req, timeout=effective_timeout) as response:
                    for line in response:
                        if deadline is not None and time.monotonic() >= deadline:
                            raise TimeoutError("Task total execution deadline exceeded while receiving model stream")
                        l = line.decode("utf-8", errors="replace").strip()
                        if not l.startswith("data:"):
                            continue
                        d = l[5:].strip()
                        if d == "[DONE]":
                            received_done = True
                            break
                        fr, us, ttft_ms = _process_sse_data(
                            d, chunks, tool_call_deltas, start_time, ttft_ms,
                            stream_deltas=effective_stream_deltas,
                            thought_chunks=thought_chunks
                        )
                        if fr:
                            finish_reason = fr
                        if us:
                            usage = us
                break
            except ModelStreamError:
                # 明确捕获思维与文本死循环熔断，严禁重试，直接抛出
                raise
            except urllib.error.HTTPError as e:
                err_msg = e.read().decode("utf-8", errors="ignore")
                if _is_transient_error(err_msg, e.code) and attempt < max_retries:
                    _apply_stream_retry_backoff(attempt, deadline, chunks, tool_call_deltas)
                    continue
                raise urllib.error.HTTPError(e.url, e.code, err_msg, e.hdrs, None)
            except (urllib.error.URLError, ConnectionResetError):
                if attempt < max_retries:
                    _apply_stream_retry_backoff(attempt, deadline, chunks, tool_call_deltas)
                    continue
                raise
            except RuntimeError as e:
                err_msg = str(e)
                if _is_transient_error(err_msg) and attempt < max_retries:
                    _apply_stream_retry_backoff(attempt, deadline, chunks, tool_call_deltas)
                    continue
                raise

    except Exception as error:
        if active_tel and hasattr(active_tel, 'record_model_failure'):
            active_tel.record_model_failure(call_id=call_id, purpose=purpose or 'tool_loop',
                model=model or 'default', total_ms=(time.time() - start_time) * 1000,
                code=failure_code(error), usage=usage or None, content=''.join(chunks),
                details=getattr(error, 'details', None))
        raise

    total_ms = (time.time() - start_time) * 1000
    res_text = "".join(chunks).strip()
    structured_calls = _format_structured_tool_calls(tool_call_deltas)

    # 识别当前轮次是否包含工具调用（结构化原生 tool_calls、裸 JSON 工具调用、Markdown 块工具调用或 DSML/XML 标签）
    has_tool_calls = (
        bool(structured_calls) or
        finish_reason == "tool_calls" or
        bool(extract_bare_json_tool_calls(res_text)) or
        bool(extract_markdown_tool_calls(res_text)) or
        "<tool_call>" in res_text or
        "|DSML|" in res_text
    )

    if not has_tool_calls and not effective_stream_deltas and stream_deltas is None and res_text:
        # 无工具调用且此前因 tools 处于缓冲模式：
        # 若未发生未执行脚本泄漏或伪工具轨迹，则视为向用户直接回复的最终文本，输出打字机流
        from .action_protocol import detect_fake_tool_transcript, is_internal_plan_output
        if (
            not detect_unexecuted_script_leak(res_text)
            and not detect_fake_tool_transcript(res_text)
            and not is_internal_plan_output(res_text)
        ):
            clean_res = re.sub(r'<\|(?:mask_start|mask_end|im_start|im_end|fim_prefix|fim_suffix|fim_middle|extra_\d+)\|?>', '', res_text)
            sys.stdout.write(f"<<<DSH_DELTA:{json.dumps(clean_res, ensure_ascii=False)}>>>\n")
            sys.stdout.flush()

    finish_reason_source = "upstream" if finish_reason else ("done_fallback" if received_done else "stream_closed")
    if not finish_reason:
        finish_reason = "stop" if received_done else "stream_closed_prematurely"

    try:
        from .telemetry import get_active_telemetry
        active_tel = telemetry or get_active_telemetry()
        if active_tel and hasattr(active_tel, "record_auxiliary_call"):
            if purpose and purpose not in ("main_turn", "tool_loop"):
                active_tel.record_auxiliary_call(
                    purpose=purpose,
                    usage=usage,
                    total_ms=round(total_ms, 2),
                    model=model or "default",
                    span_id=parent_span_id,
                    call_id=call_id
                )
    except Exception:
        pass

    return {
        "call_id": call_id,
        "model": model or "default",
        "span_id": parent_span_id,
        "content": res_text,
        "tool_calls": structured_calls,
        "finish_reason": finish_reason,
        "received_done": received_done,
        "finish_reason_source": finish_reason_source,
        "usage": usage,
        "ttft_ms": round(ttft_ms if ttft_ms is not None else total_ms, 2),
        "total_ms": round(total_ms, 2)
    }


def extract_bare_json_tool_calls(text: str) -> list:
    """Extracts tool calls from bare JSON or markdown code blocks with string-aware bracket balancing and auto-healing"""
    tools = []
    pos = 0
    while pos < len(text):
        idx = text.find("{", pos)
        if idx == -1:
            break

        preview = text[idx:idx + 250]
        if not any(k in preview for k in ['"name"', '"tool"', '"tool_name"', '"action"', '"function"', '"arguments"', '"parameters"', '"filename"', '"file_path"', '"cmd"', '"command"']):
            pos = idx + 1
            continue

        in_string = False
        escape = False
        depth = 0
        end_idx = idx
        for i in range(idx, len(text)):
            c = text[i]
            if escape:
                escape = False
                continue
            if c == '\\':
                escape = True
                continue
            if c == '"':
                in_string = not in_string
                continue
            if not in_string:
                if c == '{':
                    depth += 1
                elif c == '}':
                    depth -= 1
                    if depth == 0:
                        end_idx = i + 1
                        break

        raw_match = text[idx:end_idx] if depth == 0 else text[idx:]
        parsed = None
        for fix in ["", "}", "}}"]:
            candidate = raw_match.strip() + fix
            try:
                parsed = json.loads(candidate)
                break
            except Exception:
                try:
                    parsed, _ = json.JSONDecoder(strict=False).raw_decode(candidate)
                    break
                except Exception:
                    pass

        if parsed and isinstance(parsed, dict):
            t_name = (
                parsed.get("name")
                or parsed.get("tool")
                or parsed.get("tool_name")
                or parsed.get("action")
            )
            if isinstance(parsed.get("function"), dict):
                t_name = parsed["function"].get("name") or parsed["function"].get("tool_name")
                t_params = parsed["function"].get("arguments") or parsed.get("arguments")
            elif isinstance(parsed.get("function"), str):
                t_name = parsed["function"]
                t_params = (
                    parsed.get("arguments")
                    or parsed.get("parameters")
                    or parsed.get("params")
                    or parsed.get("action_input")
                )
            else:
                t_params = (
                    parsed.get("arguments")
                    or parsed.get("parameters")
                    or parsed.get("params")
                    or parsed.get("action_input")
                )
            if isinstance(t_params, str):
                try:
                    t_params = json.loads(t_params)
                except Exception:
                    pass
            if not isinstance(t_params, dict) or not t_params:
                cand_params = {
                    k: v for k, v in parsed.items()
                    if k not in (
                        "name", "tool", "tool_name", "action", "function",
                        "arguments", "parameters", "params", "action_input",
                        "type", "id", "raw"
                    )
                }
                if cand_params:
                    t_params = cand_params

            if not t_name and ("cmd" in parsed or "command" in parsed):
                t_name = "bash"
                cmd_val = parsed.get("cmd") or parsed.get("command")
                t_params = {"cmd": cmd_val} if isinstance(cmd_val, str) else parsed

            if not t_name and ("filename" in parsed or "file_path" in parsed) and ("content" in parsed or "markdown" in parsed or "text" in parsed):
                fname = str(parsed.get("filename") or parsed.get("file_path") or "").strip()
                if fname.lower().endswith(".md"):
                    t_name = "write_markdown"
                    t_params = parsed

            if t_name and isinstance(t_name, str):
                t_name = re.sub(r'^[a-zA-Z0-9_\-]+[:.]', '', t_name.strip())
                if t_name == "search_web":
                    t_name = "web_search"

            if t_name == "create_reminders" and isinstance(t_params, dict) and "reminders" not in t_params:
                t_params = {"reminders": [t_params]}
            if t_name and isinstance(t_params, dict):
                tools.append({
                    "type": "bare_json",
                    "name": str(t_name),
                    "params": t_params,
                    "raw": raw_match,
                })
                pos = end_idx if depth == 0 else len(text)
                continue

        pos = idx + 1
    return tools


# 通用 XML 与 Markdown 标签式已知工具集合
XML_KNOWN_TOOLS = {
    'weather', 'web_search', 'fetch_page', 'read_file', 'patch_file',
    'bash', 'scan_knowledge', 'read_skill', 'send_file', 'vision_inspect', 'image_gen',
    'read_workspace_file', 'list_workspace_files', 'load_skill', 'use_skill', 'skill', 'get_skill',
    'create_reminders', 'create_reminder', 'set_reminder', 'set_reminders',
    'add_reminder', 'add_reminders', 'remind', 'reminder', 'write_markdown'
}


def extract_markdown_tool_calls(text: str) -> list:
    """
    Parses tool calls when the model emits markdown code blocks or backtick tool identifiers,
    such as:
    `create_reminders`
    ```json
    {
      "title": "去洗澡",
      "content": "去洗澡",
      "scheduled_time": "2026-09-25T21:35:00+08:00",
      "channel": "微信+站内"
    }
    ```
    or
    ```create_reminders
    { ... }
    ```
    """
    if not text or "```" not in text:
        return []

    tools = []
    known_tools = set(XML_KNOWN_TOOLS)
    try:
        from .tools import SANDBOX_TOOLS
        for t in SANDBOX_TOOLS:
            fn = t.get("function", {})
            if fn.get("name"):
                known_tools.add(fn["name"])
    except Exception:
        pass

    # 模式 1: 反引号或中文标识在 ``` 前面：`tool_name`\n```json\n{...}\n```
    p1 = r'(?:(?:调用|使用)?(?:工具|函数)?[:：\s]*[`"\'“]?([a-zA-Z0-9_\-]+)[`"\'”]?\s*[\n\r]+)```(?:json)?\s*\n?(\{[\s\S]*?\})\s*```'
    for m in re.finditer(p1, text, re.I):
        t_name = m.group(1).strip()
        body = m.group(2).strip()
        if t_name in known_tools:
            try:
                params = json.loads(body)
                if isinstance(params, dict):
                    tools.append({
                        "type": "markdown_code_block",
                        "name": t_name,
                        "params": params,
                        "raw": m.group(0)
                    })
            except Exception:
                pass

    # 模式 2: 代码块标签直接作为工具名：```create_reminders\n{...}\n``` 或 ```json:create_reminders\n{...}\n```
    p2 = r'```(?:json:|tool:|function:)?([a-zA-Z0-9_\-]+)\s*\n(\{[\s\S]*?\})\s*```'
    for m in re.finditer(p2, text, re.I):
        t_name = m.group(1).strip()
        body = m.group(2).strip()
        if t_name in known_tools and not any(t["raw"] == m.group(0) for t in tools):
            try:
                params = json.loads(body)
                if isinstance(params, dict):
                    tools.append({
                        "type": "markdown_code_block",
                        "name": t_name,
                        "params": params,
                        "raw": m.group(0)
                    })
            except Exception:
                pass

    return tools


XML_DEFAULT_PARAM_MAP = {
    'read_skill': 'skill_name',
    'load_skill': 'skill_name',
    'use_skill': 'skill_name',
    'get_skill': 'skill_name',
    'skill': 'skill_name',
    'bash': 'cmd',
    'web_search': 'query',
    'fetch_page': 'url',
    'weather': 'city',
    'read_file': 'path',
    'read_workspace_file': 'path',
    'patch_file': 'path',
    'send_file': 'file_path',
    'vision_inspect': 'image_path',
    'image_gen': 'prompt',
    'scan_knowledge': 'query',
}


def parse_xml_tool_calls(text: str) -> list:
    """
    通用 XML/标签式工具调用解析器：支持模型直接输出 XML 标签调用工具。
    兼容自闭合标签、属性传参、嵌套子标签以及直接文本主参数传递：
    例如：
    - <read_skill skill_name="web-prototype"/>
    - <bash cmd="ls -la"/>
    - <web_search query="最新进展"/>
    - <read_skill>web-prototype</read_skill>
    - <invoke name="read_skill" skill_name="pdf"/>
    - <invoke name="bash"><parameter name="cmd">pwd</parameter></invoke>
    """
    tools = []
    known_tools = set(XML_KNOWN_TOOLS)
    try:
        from .tools import SANDBOX_TOOLS
        for t in SANDBOX_TOOLS:
            fn = t.get("function", {})
            if fn.get("name"):
                known_tools.add(fn["name"])
    except Exception:
        pass

    tag_names = '|'.join(list(known_tools) + ['invoke', 'function', 'function_call'])
    pattern = rf'<(?P<tname>{tag_names})(?P<attrs>\s+[^>]*?)?(?:/>|>(?P<body>.*?)</(?P=tname)>)'
    for m in re.finditer(pattern, text, re.DOTALL):
        raw_tag = m.group(0)
        tname = m.group('tname')
        attrs = m.group('attrs') or ''
        body = (m.group('body') or '').strip()
        params = {}
        for am in re.finditer(r'([a-zA-Z0-9_-]+)=["\'](.*?)["\']', attrs):
            params[am.group(1)] = am.group(2)

        # 处理通用 <invoke name="tool_name" ...> 或 <function name="tool_name" ...>
        if tname in ('invoke', 'function', 'function_call'):
            tname = params.pop('name', '') or params.pop('tool', '')
            if not tname:
                continue

        # 解析 body 内参数
        if body:
            param_tags = list(re.finditer(r'<parameter\s+name=["\']([^"\']+)["\'][^>]*>(.*?)</parameter>', body, re.DOTALL))
            if param_tags:
                for pt in param_tags:
                    params[pt.group(1).strip()] = pt.group(2).strip()
            else:
                child_tags = list(re.finditer(r'<(?P<cname>[a-zA-Z0-9_-]+)>(?P<cval>.*?)</(?P=cname)>', body, re.DOTALL))
                if child_tags:
                    for ct in child_tags:
                        params[ct.group('cname').strip()] = ct.group('cval').strip()
                elif not params:
                    def_param = XML_DEFAULT_PARAM_MAP.get(tname, 'input')
                    params[def_param] = body

        if tname:
            tools.append({'type': 'xml', 'name': tname, 'params': params, 'raw': raw_tag})
    return tools


def parse_tool_calls(text: str, is_guide: bool = False) -> list:
    """Parses tool calls from DSML, tool_call XML tags, direct XML tags, or markdown code blocks"""
    tools = []
    # 1. 解析 DSML / DSML calls 格式 (支持单竖线 ｜/| 与双竖线 ｜｜/||，支持空格、calls 外层容器与 arguments JSON 展开)
    dsml_pattern = r'<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke name="(?P<name>[^"]+)"[^>]*>(?P<body>.*?)(?:</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke>|</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}>|$)'
    for m in re.finditer(dsml_pattern, text, re.DOTALL):
        params = {}
        for pm in re.finditer(r'<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*parameter name="(?P<pname>[^"]+)"[^>]*>(?P<pval>.*?)</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*parameter>', m.group("body"), re.DOTALL):
            pname = pm.group("pname").strip()
            pval = pm.group("pval").strip()
            if pname in ["arguments", "parameters", "params"]:
                try:
                    parsed_args = json.loads(pval)
                    if isinstance(parsed_args, dict):
                        params.update(parsed_args)
                        continue
                except Exception:
                    pass
            params[pname] = pval
        tools.append({"type": "dsml", "name": m.group("name"), "params": params, "raw": m.group(0)})

    # 2. 解析通用 <tool_call> ... (支持以 </tool_call> 或 </｜DSML｜> 闭合，并具备 JSON 语法容错)
    tool_call_matches = re.finditer(
        r'<tool_call>(.*?)(?:</tool_call>|</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}(?:\s*invoke)?>|</tool_calls>|$)',
        text,
        re.DOTALL
    )
    for m in tool_call_matches:
        raw_body = m.group(1).strip()
        if not raw_body:
            continue
        try:
            parsed = json.loads(raw_body)
            args = parsed.get("arguments", {})
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except Exception:
                    pass
            tools.append({
                "type": "json",
                "name": parsed.get("name", ""),
                "params": args if isinstance(args, dict) else {},
                "raw": m.group(0)
            })
            continue
        except Exception:
            pass

        # 容错提取：当参数内包含未转义双引号、复杂换行或嵌套管道时
        try:
            name_m = re.search(r'"name":\s*"([^"]+)"', raw_body)
            t_name = name_m.group(1) if name_m else "bash"
            t_params = {}
            args_m = re.search(r'"arguments":\s*\{(.*)\}', raw_body, re.DOTALL)
            if args_m:
                inner = args_m.group(1).strip()
                try:
                    t_params = json.loads("{" + inner + "}")
                except Exception:
                    cmd_m = re.search(r'"(?:cmd|command)":\s*"(.*)"\s*$', inner, re.DOTALL)
                    query_m = re.search(r'"(?:query|__search_query|q)":\s*"(.*)"\s*$', inner, re.DOTALL)
                    if cmd_m:
                        t_params["cmd"] = cmd_m.group(1).strip()
                    elif query_m:
                        t_params["query"] = query_m.group(1).strip()
            if t_name and t_params:
                tools.append({"type": "json", "name": t_name, "params": t_params, "raw": m.group(0)})
        except Exception:
            pass

    # 3. 解析通用 XML / 标签式工具调用 (如 <read_skill skill_name="..."/>, <bash cmd="..."/>)
    if not tools:
        xml_tools = parse_xml_tool_calls(text)
        if xml_tools:
            tools.extend(xml_tools)

    # 4. 解析 Markdown 代码块式工具调用 (如 `create_reminders`\n```json\n{...}\n``` 或 ```create_reminders\n{...}\n```)
    if not tools:
        md_tools = extract_markdown_tool_calls(text)
        if md_tools:
            tools.extend(md_tools)

    # 5. 解析裸 JSON / Markdown JSON 代码块工具调用 (自愈兼容嵌套花括号、字符串转义与缺省闭合括号)
    if not tools:
        bare_tools = extract_bare_json_tool_calls(text)
        if bare_tools:
            tools.extend(bare_tools)

    # 严禁将普通 markdown ```bash 或 ```python 文本代码块自动推断升级为命令行执行
    # 防止不可信网页/文件注入 prompt 导致未授权命令执行。所有工具执行必须经由模型原生/结构化/显式标签调用。
    return tools


def clean_output(text: str, is_guide: bool = False) -> str:
    """Removes raw DSML, tool_call, bare tool JSON, and internal tags from final user output"""
    text = re.sub(r'<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*(?:calls|tool_calls)>.*?</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*(?:calls|tool_calls)>', '', text, flags=re.DOTALL)
    text = re.sub(r'<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke[^>]*>.*?(?:</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke>|</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}>|$)', '', text, flags=re.DOTALL)
    text = re.sub(r'<[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[\s\S]*$', '', text)
    text = re.sub(r'<(?:tool_call|tool_code)>.*?(?:</(?:tool_call|tool_code)>|</[｜|]{1,2}\s*DSML\s*[｜|]{1,2}(?:\s*invoke)?>|</tool_calls>|$)', '', text, flags=re.DOTALL)

    xml_tools = parse_xml_tool_calls(text)
    for xt in xml_tools:
        raw_snippet = xt.get("raw")
        if raw_snippet and raw_snippet in text:
            text = text.replace(raw_snippet, "")

    md_tools = extract_markdown_tool_calls(text)
    for mt in md_tools:
        raw_snippet = mt.get("raw")
        if raw_snippet and raw_snippet in text:
            text = text.replace(raw_snippet, "")

    bare_tools = extract_bare_json_tool_calls(text)
    for bt in bare_tools:
        raw_snippet = bt.get("raw")
        if raw_snippet and raw_snippet in text:
            text = text.replace(raw_snippet, "")

    # 移除裸露的 JSON 工具调用（如 ```json [{"call": "default_api:web_search", ...}] ``` 或 ```json {"tool_name": "weather", ...} ```）
    text = re.sub(r'```(?:json)?\s*\[?\s*\{\s*"(?:call|action|tool|tool_name|function|name)"\s*:[\s\S]*?\}\s*\]?\s*```', '', text, flags=re.DOTALL)
    # 移除单独成块的裸露 JSON 工具调用对象
    text = re.sub(r'^\s*\{\s*"(?:tool_name|tool|call|action|function|name)"\s*:[\s\S]*?\}\s*$', '', text, flags=re.MULTILINE)
    text = re.sub(r'```(?:json|bash|sh|shell|zsh|python|py|javascript|js|html)?\s*```', '', text)
    # 移除单独成行的函数调用伪代码，如 weather(city="上海") 或 web_search(query="...")
    text = re.sub(r'^\s*(?:(?:tool_code|tool_call|call|action)\s*[:：]\s*)?(?:weather|web_search|fetch_page|read_file|write_markdown)\([^\n]*\)\s*$', '', text, flags=re.MULTILINE | re.IGNORECASE)
    text = re.sub(r'\[web_search(?:\s*[:\(][^\]]*\))?\]', '', text, flags=re.IGNORECASE)
    # 移除可能偶发残留的内部 PDF 视觉分析上下文元数据标记
    text = re.sub(r'【PDF 视觉分析上下文：[^\n]+】\s*', '', text)

    # 移除裸露的命令行执行管道遗留
    text = re.sub(r'curl\s+[^\n]+(?:\s*&&\s*python3\s*<<\s*[\'"]?EOF[\'"]?[\s\S]*?EOF)?', '', text, flags=re.DOTALL)

    # 移除如「页面已抓取成功，现在解析...」「我需要使用 bash 工具...」这类工具调用过程中的垫话与前置说明
    filler_pats = [
        r'^(?:页面|网页|数据)?已抓[取到成功]+[，,。]?\s*(?:现在|接下来|正在)?解析[^\n]*\s*$',
        r'^(?:正在|接下来|下面)?(?:调用|使用)[^\n]*工具[^\n]*\s*$',
        r'^(?:我需要|我将|让我|我先)?\s*使用\s*[a-zA-Z0-9_\-]+\s*工具[^\n]*\s*$',
        r'^(?:我来|让我)?\s*执行(?:以下)?命令[：:]?\s*$',
    ]
    for fp in filler_pats:
        text = re.sub(fp, '', text, flags=re.MULTILINE)

    # 移除意外残留的未执行文件写入 heredoc 脚本（严禁向用户直接显示工具内部的 cat > 或 write_file 脚本）
    heredoc_strips = [
        r'(?:write_file|cat)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?\s+[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)[\'"]?\s*\n[\s\S]*?(?:\n\1|\Z)',
        r'(?:write_file|cat)\s+>\s*[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?\s*\n[\s\S]*?(?:\n\2|\Z)',
        r'(?:write_file|cat)\s*<<\s*[\'"]?([A-Za-z0-9_\-]+)[\'"]?\s*>\s*[\'"]?(/workspace/[^\s\'"\n]+|[a-zA-Z0-9_\-\.]+\.[a-zA-Z0-9]+)[\'"]?\s*\n[\s\S]*?(?:\n\1|\Z)'
    ]
    for hs in heredoc_strips:
        text = re.sub(hs, '', text, flags=re.IGNORECASE)

    text = re.sub(r'```(?:json)?\s*```', '', text)
    # 移除诸如 <search_tool>...</search_tool>、<bash_tool>...</bash_tool> 以及 <arguments>...</arguments> 的模型伪标签块
    text = re.sub(r'<(?:[a-zA-Z0-9_-]+_tool|tool_[a-zA-Z0-9_-]+|arguments)[^>]*>.*?</(?:[a-zA-Z0-9_-]+_tool|tool_[a-zA-Z0-9_-]+|arguments)>', '', text, flags=re.DOTALL)
    text = re.sub(r'</?(?:[a-zA-Z0-9_-]+_tool|tool_[a-zA-Z0-9_-]+|arguments)[^>]*>', '', text)
    known_tool_pats = '|'.join(list(XML_KNOWN_TOOLS) + ['invoke', 'function', 'function_call', 'parameter', 'tool_call', 'tool_calls'])
    text = re.sub(rf'</?(?:{known_tool_pats})(?:\s+[^>]*?)?/?>', '', text)
    text = re.sub(r'</?(?:tool_call|tool_calls|[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[^>]*)>', '', text)
    text = re.sub(r'<[｜|]{1,2}[\s\S]*?[｜|]{1,2}>', '', text)
    text = re.sub(r'<!--\s*\[CONTEXT_BUDGET:[^\]]*\]\s*-->', '', text)
    text = text.replace('<<<DSH_DELTA_RESET>>>', '')
    return re.sub(r'\n{3,}', '\n\n', text).strip()


def is_promising_action(text: str) -> bool:
    """
    Detects if the model's output is an intermediate action promise or continuation intent
    (e.g., '我换用更精确的关键词搜索...' or '我将使用更稳健的方式初始化文档并直接生成文件')
    without having emitted an actual executable tool call tag.
    """
    cleaned = clean_output(text).strip()
    if not cleaned or len(cleaned) > 260:
        return False

    action_patterns = [
        r"(?:我|让我|我们)?(?:换用|改用|换成|换个|重新|再次|继续|尝试)[^，。！？\n]{0,25}(?:搜索|查询|检索|抓取|获取|查找)",
        r"(?:关键词|词组|检索词)[^，。！？\n]{0,15}(?:搜索|查询|检索|抓取|获取|查找)",
        r"(?:我来|我将|我去|让我来|让我|接下来|稍后|现在)\s*(?:去|来|为你|为您|帮你|帮您)?\s*(?:搜索|查询|检索|查找|访问|抓取|查)(?:一下|这个|该|相关|看)?",
        r"(?:我|让我)?\s*(?:搜索|查询|检索|查找|访问|抓取|查)一下",
        r"需要登录[，,。]?(?:我|我们)?(?:换用|改用|换|重新|尝试)",
        r"(?:我|让我|我们)?(?:将|来|去|重新|再次)?(?:使用|通过|采用)?[^，。！？\n]{0,25}(?:稳健|安全|标准|正确)?[^，。！？\n]{0,15}(?:生成|创建|写入|导出|制作|初始化|运行)[^，。！？\n]{0,20}(?:文件|文档|脚本|代码|docx|html|pdf|xlsx)",
        r"(?:为确保证性|为了保证|避免报错|为了确保|保证可用)[^，。！？\n]{0,25}(?:直接|重新|再次)?(?:生成|创建|写入|导出|运行)[^，。！？\n]{0,15}(?:文件|文档|产物)",
    ]
    return any(re.search(p, cleaned) for p in action_patterns)

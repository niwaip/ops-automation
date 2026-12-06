"""Shared streaming/non-streaming image transport; callers own interpretation and publication."""
from __future__ import annotations

import base64
import json
import time
import urllib.request
import uuid

from .config import DEFAULT_PROXY_URL, VIRTUAL_API_KEY
from .telemetry import get_active_telemetry


def _has_tail_repetition(parts: list[str], *, min_repeats: int = 12) -> bool:
    """Detects degenerate looping token sequences (e.g., '13% / ' repeated 12+ times) in vision SSE."""
    if len(parts) < min_repeats:
        return False
    tail = "".join(parts[-96:])
    if len(tail) < 60:
        return False
    for unit_len in range(2, min(33, len(tail) // min_repeats + 1)):
        unit = tail[-unit_len:]
        if not unit.strip():
            continue
        if tail.endswith(unit * min_repeats):
            return True
    return False


def _parse_sse_lines(lines_iter, fallback_model: str):
    content_parts = []
    finish_reason = None
    usage = {}
    response_model = fallback_model
    for raw_line in lines_iter:
        if isinstance(raw_line, (bytes, bytearray)):
            line = raw_line.decode("utf-8", errors="replace").strip()
        else:
            line = str(raw_line).strip()
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        data_str = line[5:].strip()
        if not data_str:
            continue
        if data_str == "[DONE]":
            break
        try:
            frame = json.loads(data_str)
        except ValueError:
            continue
        if isinstance(frame, dict) and frame.get("error"):
            err = frame["error"]
            err_msg = err.get("message") if isinstance(err, dict) else str(err)
            raise RuntimeError(err_msg or "Vision stream upstream error")
        if not isinstance(frame, dict):
            continue
        if frame.get("model"):
            response_model = frame["model"]
        if isinstance(frame.get("usage"), dict) and frame["usage"]:
            usage = frame["usage"]
        choices = frame.get("choices") or []
        if not choices:
            continue
        choice = choices[0] or {}
        if choice.get("finish_reason"):
            finish_reason = choice["finish_reason"]
        delta = choice.get("delta")
        if isinstance(delta, dict) and delta.get("content"):
            content_parts.append(str(delta["content"]))
            if _has_tail_repetition(content_parts):
                finish_reason = "repetition_stopped"
                break
        elif isinstance(choice.get("message"), dict) and choice["message"].get("content"):
            content_parts.append(str(choice["message"]["content"]))
            if _has_tail_repetition(content_parts):
                finish_reason = "repetition_stopped"
                break
    return {
        "model": response_model,
        "choices": [
            {
                "finish_reason": finish_reason,
                "message": {"content": "".join(content_parts)},
            }
        ],
        "usage": usage,
    }


def _read_completion_response(response, fallback_model: str):
    content_type = ""
    try:
        headers = getattr(response, "headers", None)
        if headers is not None:
            raw_ct = headers.get("Content-Type") or headers.get("content-type") or ""
            if isinstance(raw_ct, str):
                content_type = raw_ct.lower()
    except Exception:
        content_type = ""

    if "text/event-stream" in content_type:
        def _iter_stream():
            readline_fn = getattr(response, "readline", None)
            if callable(readline_fn):
                while True:
                    line = readline_fn()
                    if not line:
                        break
                    yield line
            else:
                for line in response:
                    yield line
        return _parse_sse_lines(_iter_stream(), fallback_model)

    raw_bytes = response.read()
    raw_text = raw_bytes.decode("utf-8", errors="replace") if isinstance(raw_bytes, (bytes, bytearray)) else str(raw_bytes)
    stripped = raw_text.lstrip()
    if stripped.startswith("data:") or stripped.startswith(":"):
        return _parse_sse_lines(raw_text.splitlines(), fallback_model)
    return json.loads(raw_text)


def request_image_completion(image_bytes, mime, prompt, model, *, max_tokens=8192,
                             timeout=180, telemetry=None, purpose='pdf_layout_analysis',
                             api_endpoint=None, api_key=None, detail='auto', stream=None):
    call_id, started, usage = uuid.uuid4().hex, time.monotonic(), {}
    effective_stream = (purpose != 'pdf_page_review') if stream is None else bool(stream)
    active_telemetry = telemetry if telemetry is not None else get_active_telemetry()
    if active_telemetry:
        active_telemetry.checkpoint('model_started', {'call_id': call_id, 'purpose': purpose, 'model': model})
    try:
        payload = {
            'model': model,
            'messages': [{'role': 'user', 'content': [
                {'type': 'text', 'text': prompt},
                {'type': 'image_url', 'image_url': {
                    'url': f'data:{mime};base64,' + base64.b64encode(image_bytes).decode('ascii'),
                    'detail': detail or 'auto',
                }},
            ]}],
            'temperature': .2,
            'max_tokens': max_tokens,
            'thinking': False,
            'stream': effective_stream,
        }
        if effective_stream:
            payload['stream_visibility'] = 'internal'
            payload['stream_options'] = {'include_usage': True}
        request = urllib.request.Request(
            api_endpoint or DEFAULT_PROXY_URL.rstrip('/') + '/chat/completions',
            data=json.dumps(payload).encode(),
            headers={
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + (api_key if api_key is not None else VIRTUAL_API_KEY),
            },
        )
        with urllib.request.urlopen(request, timeout=max(.1, timeout)) as response:
            data = _read_completion_response(response, model)
        usage = data.get('usage') or {}
        response_model = data.get('model') or model
        if active_telemetry:
            active_telemetry.record_auxiliary_call(
                purpose,
                usage,
                (time.monotonic() - started) * 1000,
                response_model,
                call_id=call_id,
            )
        return data
    except Exception as error:
        if active_telemetry:
            active_telemetry.record_model_failure(
                call_id=call_id,
                purpose=purpose,
                model=model,
                total_ms=(time.monotonic() - started) * 1000,
                code='image_transport_failed',
                usage=usage,
                details={'error_type': type(error).__name__, 'error_message': str(error)[:500]},
            )
        raise

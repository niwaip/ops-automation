"""OpenAI-compatible multimodal VLM client with Pydantic validation and 1x retry."""
from __future__ import annotations

import base64
import io
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Type, TypeVar

import httpx
from PIL import Image
from pydantic import BaseModel, ValidationError

from .config import VlmConfig, resolve_vlm_config

T = TypeVar("T", bound=BaseModel)


def encode_image_jpeg_b64(img: Image.Image, *, max_dim: int = 2400, quality: int = 92) -> str:
    w, h = img.size
    work = img.convert("RGB")
    if max(w, h) > max_dim:
        scale = max_dim / float(max(w, h))
        work = work.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    work.save(buf, format="JPEG", quality=quality, optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


def _extract_json_text(raw: str) -> str:
    s = (raw or "").strip()
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", s, re.I)
    if m:
        return m.group(1).strip()
    # Fallback: slice from first { or [ to last } or ]
    first_obj = s.find("{")
    first_arr = s.find("[")
    starts = [i for i in (first_obj, first_arr) if i != -1]
    if starts:
        st = min(starts)
        en = max(s.rfind("}"), s.rfind("]"))
        if en > st:
            return s[st : en + 1]
    return s


def call_vlm_json(
    img: Image.Image,
    prompt: str,
    schema: Type[T],
    *,
    model: Optional[str] = None,
    cfg: Optional[VlmConfig] = None,
    max_tokens: int = 8192,
    timeout: float = 90.0,
    max_retries: int = 2,
    transport: Optional[httpx.BaseTransport] = None,
    post_validator: Optional[Callable[[T], Optional[str]]] = None,
) -> T:
    """Calls OpenAI-compatible vision endpoint and validates response against Pydantic schema."""
    conf = cfg or resolve_vlm_config(ocr_model=model)
    target_model = model or conf.ocr_model
    data_url = encode_image_jpeg_b64(img)
    url = f"{conf.base_url}/chat/completions"
    headers = {
        "Authorization": f"Bearer {conf.api_key}",
        "Content-Type": "application/json",
    }

    messages: List[Dict[str, Any]] = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": prompt},
                {"type": "image_url", "image_url": {"url": data_url, "detail": "high"}},
            ],
        }
    ]

    last_err: Optional[Exception] = None
    with httpx.Client(timeout=timeout, transport=transport) as client:
        for attempt in range(max_retries + 1):
            payload: Dict[str, Any] = {
                "model": target_model,
                "messages": messages,
                "max_tokens": max_tokens,
                "temperature": 0.0,
            }
            if "/ai/proxy" in conf.base_url:
                payload["thinking"] = False
            try:
                resp = client.post(url, headers=headers, json=payload)
                resp.raise_for_status()
            except (httpx.HTTPStatusError, httpx.TransportError) as exc:
                last_err = exc
                status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else 0
                if attempt < max_retries and (status == 0 or status == 429 or status >= 500):
                    time.sleep(1.5)
                    continue
                raise
            body = resp.json()
            content = str(((body.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
            json_str = _extract_json_text(content)
            try:
                parsed = json.loads(json_str)
                if isinstance(parsed, list):
                    fields = list(schema.model_fields.keys())
                    if len(fields) == 1:
                        parsed = {fields[0]: parsed}
                validated = schema.model_validate(parsed)
                if post_validator is not None:
                    val_err = post_validator(validated)
                    if val_err:
                        if attempt < max_retries:
                            messages.append({"role": "assistant", "content": content})
                            messages.append(
                                {
                                    "role": "user",
                                    "content": f"你的输出不完整或不符合槽位要求：{val_err}。请补全全部必填槽位并严格只输出合法 JSON。",
                                }
                            )
                            continue
                return validated
            except (json.JSONDecodeError, ValidationError) as exc:
                last_err = exc
                if attempt < max_retries:
                    messages.append({"role": "assistant", "content": content})
                    messages.append(
                        {
                            "role": "user",
                            "content": f"你的输出未通过 JSON Schema 校验：{exc}。请严格只输出合法 JSON。",
                        }
                    )
                    continue
                raise ValueError(f"VLM JSON validation failed after retry: {exc}") from exc
    raise RuntimeError(f"Unexpected VLM failure: {last_err}")


def run_concurrent_tasks(
    items: Sequence[Any],
    worker_fn: Callable[[Any], Any],
    *,
    max_concurrency: int = 4,
    on_progress: Optional[Callable[[int, int], None]] = None,
) -> List[Tuple[Any, Optional[Any], Optional[Exception]]]:
    """Executes VLM tasks concurrently with bounded ThreadPoolExecutor."""
    total = len(items)
    results: List[Tuple[Any, Optional[Any], Optional[Exception]]] = []
    with ThreadPoolExecutor(max_workers=max(1, max_concurrency)) as pool:
        fut_map = {pool.submit(worker_fn, item): item for item in items}
        done = 0
        for fut in as_completed(fut_map):
            item = fut_map[fut]
            try:
                results.append((item, fut.result(), None))
            except Exception as exc:
                results.append((item, None, exc))
            done += 1
            if on_progress is not None:
                try:
                    on_progress(done, total)
                except Exception:
                    pass
    return results

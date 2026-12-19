"""Declarative tool execution metadata and search result deduplication helpers."""

from dataclasses import dataclass
import json
import re
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
import urllib.parse

_TRACKING_PARAMS = {"fbclid", "gclid", "msclkid", "spm", "ref", "ref_src"}
_MARKDOWN_LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)\)")
_NUMBERED_ITEM_RE = re.compile(r"^(\d+)\.\s+\[([^\]]+)\]\((https?://[^)\s]+)\)")


@dataclass(frozen=True)
class ToolSpec:
    """Declarative runtime contract for a canonical tool name."""
    name: str
    concurrency_safe: bool = False
    idempotent: bool = False
    max_output_chars: Optional[int] = None
    dedup_urls: bool = False


_CONCURRENCY_SAFE_TOOLS = frozenset({
    "web_search",
    "fetch_page",
    "weather",
    "scan_knowledge",
    "read_skill",
    "read_workspace_file",
    "read_file",
    "inspect_spreadsheet_structure",
    "aggregate_spreadsheet",
    "pdf_zone_extract",
})

_IDEMPOTENT_READ_TOOLS = _CONCURRENCY_SAFE_TOOLS


def get_tool_spec(canonical_name: str, policy=None) -> ToolSpec:
    """Returns declarative execution policy metadata for a canonical tool."""
    max_out = None
    if canonical_name == "web_search" and policy is not None:
        max_out = getattr(policy, "max_web_search_result_chars", 6000)
    elif canonical_name == "fetch_page" and policy is not None:
        max_out = getattr(policy, "max_fetch_page_chars", 12000)
    return ToolSpec(
        name=canonical_name,
        concurrency_safe=canonical_name in _CONCURRENCY_SAFE_TOOLS,
        idempotent=canonical_name in _IDEMPOTENT_READ_TOOLS,
        max_output_chars=max_out,
        dedup_urls=(canonical_name == "web_search"),
    )


def format_tool_call_signature(canonical_name: str, params: Optional[Dict[str, Any]]) -> str:
    """Single source of truth for idempotent call-history deduplication signatures."""
    payload = params if isinstance(params, dict) else {}
    return f"{canonical_name}:{json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)}"


def seed_executed_calls_history(evidence: Optional[Iterable[Any]]) -> List[str]:
    """
    Pre-seeds loop deduplication history from structured ToolResult receipts
    produced before the ReAct loop (e.g. prefetch). Works generically for any
    tool that reports ``provenance={'tool': ..., 'params': {...}}``.
    """
    seeded: List[str] = []
    seen: Set[str] = set()
    for item in evidence or ():
        if not getattr(item, "is_success", False):
            continue
        prov = getattr(item, "provenance", None)
        if not isinstance(prov, dict):
            continue
        tool_name = str(prov.get("tool") or "").strip().lower()
        params = prov.get("params")
        if not tool_name or not isinstance(params, dict):
            continue
        sig = format_tool_call_signature(tool_name, params)
        if sig not in seen:
            seen.add(sig)
            seeded.append(sig)
    return seeded


def normalize_url_key(raw_url: str) -> str:
    """Normalizes a URL for cross-call deduplication."""
    cleaned = (raw_url or "").strip().rstrip(".,;:")
    if not cleaned:
        return ""
    try:
        parsed = urllib.parse.urlparse(cleaned)
        if not parsed.scheme or not parsed.netloc:
            return cleaned.rstrip("/").lower()
        query_pairs = [
            (k, v)
            for k, v in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_PARAMS
        ]
        query_pairs.sort()
        normalized = urllib.parse.urlunparse((
            parsed.scheme.lower(),
            parsed.netloc.lower(),
            parsed.path.rstrip("/"),
            parsed.params,
            urllib.parse.urlencode(query_pairs),
            "",
        ))
        return normalized.rstrip("/").lower()
    except ValueError:
        return cleaned.rstrip("/").lower()


def collect_seen_web_urls(messages: List[dict]) -> Set[str]:
    """Collects canonical URLs already returned in prior tool messages of the active loop."""
    seen: Set[str] = set()
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "tool":
            continue
        content = str(msg.get("content") or "")
        for _, url in _MARKDOWN_LINK_RE.findall(content):
            key = normalize_url_key(url)
            if key:
                seen.add(key)
    return seen


def deduplicate_web_search_text(text: str, seen_urls: Set[str]) -> Tuple[str, int]:
    """
    Collapses duplicate search result entries whose canonical URL was already injected
    into the active loop context into a compact one-line reference pointer.
    Updates ``seen_urls`` in place with newly observed URLs.
    """
    if not text or "【平台联网检索" not in text:
        return text, 0

    blocks = text.split("\n\n")
    kept_blocks: List[str] = []
    deduped_count = 0

    for block in blocks:
        stripped = block.strip()
        match = _NUMBERED_ITEM_RE.match(stripped)
        if not match:
            kept_blocks.append(block)
            continue
        idx, title, url = match.groups()
        key = normalize_url_key(url)
        if key and key in seen_urls:
            deduped_count += 1
            kept_blocks.append(f"{idx}. [已召回，见上文] [{title}]({url})")
            continue
        if key:
            seen_urls.add(key)
        kept_blocks.append(block)

    if deduped_count > 0:
        kept_blocks.append(f"（已折叠 {deduped_count} 条与本轮已召回结果重复的 URL）")

    return "\n\n".join(kept_blocks), deduped_count

"""
Webpage HTML and Markdown denoising helpers for DeepSeek Harness (dsh).
Extracts main document fragments, strips nested layout/navigation chrome,
cleans raw HTML noise embedded in Markdown, and performs bounded truncation.
"""

from html.parser import HTMLParser
import html
import re
from typing import Iterable, List, Optional, Sequence, Tuple


DEFAULT_FETCH_PAGE_MAX_CHARS = 12000

_VOID_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
})

_ALWAYS_NOISE_TAGS = frozenset({
    "script", "style", "svg", "noscript", "header", "footer",
    "aside", "template", "iframe", "button", "select", "form", "picture",
})

_NOISE_ROLES = frozenset({
    "banner", "contentinfo", "complementary", "dialog", "menu", "menubar",
})

_GLOBAL_NAV_LABEL_RE = re.compile(
    r"\b(?:global|site|primary|main\s+menu|header|footer|breadcrumb|marketing|account)\b",
    re.I,
)

_FENCE_RE = re.compile(r"^\s*(```|~~~)")
_HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
_PICTURE_BLOCK_RE = re.compile(r"<picture\b[^>]*>.*?</picture>", re.DOTALL | re.I)
_SVG_BLOCK_RE = re.compile(r"<svg\b[^>]*>.*?</svg>", re.DOTALL | re.I)
_BADGE_LINK_RE = re.compile(r"<a\b[^>]*>\s*(?:<img\b[^>]*>\s*)+</a>", re.DOTALL | re.I)
_INLINE_HTML_LINK_RE = re.compile(
    r"<a\b[^>]*href=[\"']([^\"']+)[\"'][^>]*>(.*?)</a>",
    re.DOTALL | re.I,
)
_INLINE_HTML_HEADING_RE = re.compile(
    r"<h([1-6])\b[^>]*>(.*?)</h\1>",
    re.DOTALL | re.I,
)
_MARKDOWN_NAV_BURST_RE = re.compile(r"(?:\[[^\]\n]{1,30}\]\([^)\n]+\)\s*){5,}")
_EMPTY_MD_LINK_RE = re.compile(r"\[\s*\]\([^)]*\)")
_HTML_LAYOUT_TAG_RE = re.compile(
    r"</?(?:div|p|span|img|source|br|hr|center|table|thead|tbody|tfoot|tr|th|td|figure|figcaption|details|summary|sup|sub|small|kbd|b|strong|em|i)\b[^>]*>",
    re.I,
)


def _attr_dict(attrs: Sequence[Tuple[str, Optional[str]]]) -> dict:
    return {k.lower(): (v or "") for k, v in attrs if k}


class _TagFragmentExtractor(HTMLParser):
    """Extracts the first non-trivial outer block matching a target tag name."""

    def __init__(self, target_tag: str) -> None:
        super().__init__(convert_charrefs=False)
        self.target_tag = target_tag.lower()
        self._depth = 0
        self._capturing = False
        self._chunks: List[str] = []
        self.best_fragment: Optional[str] = None

    def _emit_if_capturing(self, raw: str) -> None:
        if self._capturing:
            self._chunks.append(raw)

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if not self._capturing and self.best_fragment is None and t == self.target_tag:
            self._capturing = True
            self._depth = 1
            self._chunks.append(self.get_starttag_text() or f"<{t}>")
            return
        if self._capturing:
            if t == self.target_tag and t not in _VOID_TAGS:
                self._depth += 1
            self._chunks.append(self.get_starttag_text() or f"<{t}>")

    def handle_startendtag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        self._emit_if_capturing(self.get_starttag_text() or f"<{tag}/>")

    def handle_endtag(self, tag: str) -> None:
        if not self._capturing:
            return
        t = tag.lower()
        self._chunks.append(f"</{t}>")
        if t == self.target_tag:
            self._depth -= 1
            if self._depth <= 0:
                self.best_fragment = "".join(self._chunks)
                self._capturing = False
                self._chunks = []

    def handle_data(self, data: str) -> None:
        self._emit_if_capturing(data)

    def handle_entityref(self, name: str) -> None:
        self._emit_if_capturing(f"&{name};")

    def handle_charref(self, name: str) -> None:
        self._emit_if_capturing(f"&#{name};")

    def handle_comment(self, data: str) -> None:
        # Comments are dropped during extraction.
        return


def extract_preferred_html_fragment(
    raw_html: str,
    preferred_tags: Iterable[str] = ("main", "body"),
    min_text_chars: int = 50,
) -> str:
    """
    Extracts the first preferred semantic container that holds non-trivial text.
    Checks tags in priority order (e.g. ``main`` before ``body``) so outer
    ``<body>`` never shadows an inner ``<main>`` containing the real content.
    """
    if not raw_html:
        return ""
    for tag in preferred_tags:
        if f"<{tag}" not in raw_html.lower():
            continue
        parser = _TagFragmentExtractor(tag)
        try:
            parser.feed(raw_html)
            parser.close()
        except Exception:
            continue
        fragment = parser.best_fragment
        if not fragment:
            continue
        # Only short-circuit on high-priority tags if they actually carry content.
        if tag.lower() == "body":
            return fragment
        plain_len = len(re.sub(r"<[^>]+>", " ", fragment).strip())
        if plain_len >= min_text_chars:
            return fragment
    return raw_html


def _is_noise_element(tag: str, attrs_map: dict, *, inside_main: bool) -> bool:
    if tag in _ALWAYS_NOISE_TAGS:
        return True
    if "hidden" in attrs_map:
        return True
    if attrs_map.get("aria-hidden", "").strip().lower() == "true":
        return True
    role = attrs_map.get("role", "").strip().lower()
    if role in _NOISE_ROLES:
        return True
    aria_label = attrs_map.get("aria-label", "").strip()
    if tag == "nav" or role == "navigation":
        if not inside_main:
            return True
        if aria_label and _GLOBAL_NAV_LABEL_RE.search(aria_label):
            return True
    return False


class _StructuredHTMLCleaner(HTMLParser):
    """Stack-aware HTML-to-Markdown-like text converter that strips nested noise."""

    def __init__(self, *, inside_main: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self._inside_main = inside_main
        self._main_depth = 1 if inside_main else 0
        self._skip_stack: List[str] = []
        self._parts: List[str] = []
        self._in_pre = False
        self._anchor_href: Optional[str] = None
        self._anchor_buf: List[str] = []

    def _skipping(self) -> bool:
        return bool(self._skip_stack)

    def _append(self, text: str) -> None:
        if self._anchor_href is not None:
            self._anchor_buf.append(text)
        else:
            self._parts.append(text)

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        attrs_map = _attr_dict(attrs)
        if t in _VOID_TAGS:
            if not self._skipping() and t == "br":
                self._append("\n")
            return

        if self._skipping():
            self._skip_stack.append(t)
            return

        if _is_noise_element(t, attrs_map, inside_main=(self._main_depth > 0)):
            self._skip_stack.append(t)
            return

        if t == "main":
            self._main_depth += 1
        elif t == "pre":
            self._in_pre = True
            self._append("\n\n```\n")
        elif t in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            self._append("\n\n### ")
        elif t == "li":
            self._append("\n- ")
        elif t in {"p", "section", "article", "tr"}:
            self._append("\n\n")
        elif t in {"div", "blockquote"}:
            self._append("\n")
        elif t in {"td", "th"}:
            self._append(" | ")
        elif t == "a":
            href = attrs_map.get("href", "").strip()
            if href and not href.startswith(("#", "javascript:")):
                self._anchor_href = href
                self._anchor_buf = []

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in _VOID_TAGS:
            return
        if self._skipping():
            # Match closing tag defensively against malformed HTML.
            if t in self._skip_stack:
                while self._skip_stack:
                    popped = self._skip_stack.pop()
                    if popped == t:
                        break
            return

        if t == "main" and self._main_depth > 0:
            self._main_depth -= 1
        elif t == "pre" and self._in_pre:
            self._in_pre = False
            self._append("\n```\n")
        elif t in {"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr"}:
            self._append("\n")
        elif t == "a" and self._anchor_href is not None:
            label = re.sub(r"\s+", " ", "".join(self._anchor_buf)).strip()
            href = self._anchor_href
            self._anchor_href = None
            self._anchor_buf = []
            if label:
                self._parts.append(f"[{label}]({href})")

    def handle_data(self, data: str) -> None:
        if self._skipping():
            return
        if self._in_pre:
            self._append(data)
            return
        collapsed = re.sub(r"[ \t\r\f\v]+", " ", data)
        self._append(collapsed)

    def handle_comment(self, data: str) -> None:
        return

    def get_text(self) -> str:
        # Flush unclosed anchor if page HTML was truncated mid-tag.
        if self._anchor_href is not None:
            label = re.sub(r"\s+", " ", "".join(self._anchor_buf)).strip()
            if label:
                self._parts.append(f"[{label}]({self._anchor_href})")
            self._anchor_href = None
            self._anchor_buf = []
        raw = html.unescape("".join(self._parts))
        return normalize_whitespace(raw)


def normalize_whitespace(text: str) -> str:
    """Collapses noisy horizontal spacing and redundant blank lines."""
    lines: List[str] = []
    in_fence = False
    for line in text.splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            lines.append(line.rstrip())
            continue
        if in_fence:
            lines.append(line.rstrip())
            continue
        cleaned = _EMPTY_MD_LINK_RE.sub("", line)
        cleaned = cleaned.replace("\xa0", " ")
        cleaned = re.sub(r"[ \t]{2,}", " ", cleaned).strip()
        cleaned = re.sub(r"\[\s+([^\]]+?)\s+\]\(", r"[\1](", cleaned)
        cleaned = re.sub(r"^\|\s*", "", cleaned)
        if cleaned in {"|", "-", "•"}:
            continue
        lines.append(cleaned)

    result = "\n".join(lines)
    result = re.sub(r"\n{3,}", "\n\n", result).strip()
    return result


def clean_html_to_structured_text(raw_html: str) -> str:
    """
    Extracts the preferred main container from HTML and converts it to clean,
    low-noise structured text with accurate handling of nested layout tags.
    """
    if not raw_html or not raw_html.strip():
        return ""
    fragment = extract_preferred_html_fragment(raw_html, preferred_tags=("main", "body"))
    inside_main = bool(re.match(r"\s*<main\b", fragment, re.I))
    cleaner = _StructuredHTMLCleaner(inside_main=inside_main)
    try:
        cleaner.feed(fragment)
        cleaner.close()
        return cleaner.get_text()
    except Exception:
        fallback = re.sub(r"<[^>]+>", " ", fragment)
        return normalize_whitespace(html.unescape(fallback))


def _clean_markdown_segment(segment: str) -> str:
    cleaned = _HTML_COMMENT_RE.sub("", segment)
    cleaned = _PICTURE_BLOCK_RE.sub("", cleaned)
    cleaned = _SVG_BLOCK_RE.sub("", cleaned)
    cleaned = _BADGE_LINK_RE.sub("", cleaned)
    cleaned = _INLINE_HTML_HEADING_RE.sub(
        lambda m: f"\n\n{'#' * int(m.group(1))} {m.group(2).strip()}\n\n"
        if m.group(2).strip()
        else "",
        cleaned,
    )
    cleaned = _INLINE_HTML_LINK_RE.sub(
        lambda m: f"[{m.group(2).strip()}]({m.group(1).strip()})"
        if m.group(2).strip() and not m.group(1).strip().startswith("javascript:")
        else m.group(2).strip(),
        cleaned,
    )
    cleaned = re.sub(r"<br\s*/?>", "\n", cleaned, flags=re.I)
    cleaned = _HTML_LAYOUT_TAG_RE.sub("", cleaned)
    cleaned = _MARKDOWN_NAV_BURST_RE.sub("\n", cleaned)
    return cleaned


def clean_markdown_noise(raw_text: str) -> str:
    """
    Strips embedded HTML chrome (comments, <picture>, badges, layout wrappers)
    and dense inline navigation link bursts from Markdown without altering
    fenced code blocks.
    """
    if not raw_text:
        return ""
    lines = raw_text.splitlines(keepends=True)
    segments: List[Tuple[bool, str]] = []
    buf: List[str] = []
    in_fence = False

    for line in lines:
        if _FENCE_RE.match(line):
            if buf:
                segments.append((in_fence, "".join(buf)))
                buf = []
            segments.append((True, line))
            in_fence = not in_fence
        else:
            buf.append(line)
    if buf:
        segments.append((in_fence, "".join(buf)))

    out_parts = [
        seg if is_code else _clean_markdown_segment(seg)
        for is_code, seg in segments
    ]
    return normalize_whitespace("".join(out_parts))


def truncate_content_with_notice(
    content: str,
    max_chars: int,
    *,
    label: str = "网页内容",
) -> Tuple[str, bool]:
    """
    Truncates content to ``max_chars`` on a nearby newline boundary when possible
    and appends a concise notice. Returns ``(text, was_truncated)``.
    """
    total = len(content)
    if max_chars <= 0 or total <= max_chars:
        return content, False

    cut = max_chars
    lookback = min(400, max_chars // 5)
    nl_pos = content.rfind("\n", max(0, max_chars - lookback), max_chars)
    if nl_pos > 0:
        cut = nl_pos

    hint = (
        f"\n\n[⚠️ 网页长文本截断提醒]: {label}总长 {total} 字符，已展示前 {cut} 字符。"
        f"\n💡 [通用建议]: 如需获取特定段落或深入信息，请结合页面核心关键词重新调用 web_search 精准检索相关主题"
    )
    return content[:cut].rstrip() + hint, True

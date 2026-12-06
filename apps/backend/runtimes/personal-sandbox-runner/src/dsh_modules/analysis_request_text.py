"""Separate trusted request text from transport attachment descriptions."""

import re

_ENVELOPE_HEADER_RE = re.compile(
    r'^【(?:当前轮次用户上传附件|历史会话参考附件|当前会话有效附件清单|当前上下文聚焦文档'
    r'|本轮附件\s+[^\n】]+\s*提取文本预览)】\s*[:：]',
    re.M,
)

_ATTACHMENT_LIST_HEADER_RE = re.compile(
    r'^【(?:当前轮次用户上传附件|当前会话有效附件清单|当前上下文聚焦文档)】\s*[:：]\s*([^（\n]+)',
    re.M,
)


def has_attachment_envelope(prompt: str) -> bool:
    """Return True when prompt begins with a broker-injected attachment envelope."""
    text = str(prompt or '').lstrip()
    return bool(_ENVELOPE_HEADER_RE.match(text))


def attachment_header_filenames(prompt: str) -> list[str]:
    """Extract filenames from anchored attachment header lines without scanning preview bodies."""
    text = str(prompt or '')
    if not has_attachment_envelope(text):
        return []
    names: list[str] = []
    for match in _ATTACHMENT_LIST_HEADER_RE.finditer(text):
        for part in match.group(1).split(','):
            cleaned = part.strip()
            if cleaned and '.' in cleaned and cleaned not in names:
                names.append(cleaned)
    return names


def user_instruction(prompt):
    """Extract only the trusted user instruction when wrapped in a broker attachment envelope."""
    text = str(prompt or '').strip()
    # Only unwrap the broker's anchored envelope. A quoted “用户指令” inside
    # an ordinary request is user content and must not discard preceding text.
    if _ENVELOPE_HEADER_RE.match(text):
        markers = list(re.finditer(r'(?:^|\n)用户指令\s*[:：]\s*', text))
        if markers:
            # Extracted attachment previews precede the broker's final request
            # marker; a marker inside a preview must not become user intent.
            return text[markers[-1].end():].strip()
    return text

"""Bounded final-summary input, independent of the full tool-selection conversation."""
import json


def _format_tool_call_summary(tool_calls):
    items = []
    for tc in (tool_calls or [])[:4]:
        if not isinstance(tc, dict):
            continue
        fn = tc.get('function') if isinstance(tc.get('function'), dict) else {}
        name = fn.get('name') or tc.get('name') or 'unknown'
        args = str(fn.get('arguments') or tc.get('arguments') or '').strip()
        if len(args) > 300:
            args = args[:300] + '...'
        items.append(f'{name}({args})' if args else str(name))
    return '; '.join(items)


def _extract_user_attachment_status(messages, max_chars=800):
    """Extract only attachment preflight/status lines from user messages (never system prompts)."""
    lines = []
    for msg in reversed(messages or []):
        if msg.get('role') != 'user':
            continue
        content = msg.get('content')
        if isinstance(content, list):
            text = '\n'.join(str(p.get('text') or '') for p in content if isinstance(p, dict) and p.get('type') == 'text')
        else:
            text = str(content or '')
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if line and any(tag in line for tag in (
                '【当前会话有效附件清单】', '【当前轮次用户上传附件】', '【附件读取', 'PDF附件[', '[Attached File Content', 'scanned_pdf'
            )):
                lines.append(line[:250])
        if lines:
            break
    if not lines:
        return ''
    return '附件与预检状态：\n' + '\n'.join(lines)[:max_chars]


def build_summary_messages(prompt, messages, evidence=None, max_chars=18000, system_instruction=None):
    records = []
    seen_vision_files = set()
    unique_success = []
    for receipt in reversed(evidence or []):
        if not getattr(receipt, 'is_success', False):
            continue
        prov = getattr(receipt, 'provenance', None) or {}
        tool_name = prov.get('tool')
        fpath = prov.get('file_path')
        if tool_name == 'vision_inspect' and fpath:
            dedup_key = (fpath, str(prov.get('page') or ''), str(prov.get('crop_box') or ''))
            if dedup_key in seen_vision_files:
                continue
            seen_vision_files.add(dedup_key)
        unique_success.append(receipt)
        if len(unique_success) >= 8:
            break
    unique_success.reverse()

    for receipt in unique_success:
        data = getattr(receipt, 'data', None)
        if isinstance(data, dict):
            selected = {k: data[k] for k in ('status', 'summary', 'rows', 'warnings', 'reconciliations',
                        'published_file', 'evidence_id', 'amount_unit', 'coverage') if k in data}
            text = json.dumps(selected or data, ensure_ascii=False, default=str)
        else:
            text = str(data or '')
        records.append(text[:6000])

    only_failed_evidence = not records and bool(evidence)
    if not records:
        att_status = _extract_user_attachment_status(messages)
        if att_status:
            records.append(att_status)
        for m in (messages or [])[-8:]:
            role = m.get('role')
            if role == 'assistant':
                call_summary = _format_tool_call_summary(m.get('tool_calls'))
                content = str(m.get('content') or '').strip()
                parts = []
                if call_summary:
                    parts.append(f'[发起工具调用] {call_summary}')
                if content:
                    parts.append(content[:2000])
                if parts:
                    records.append('\n'.join(parts))
            elif role == 'tool' and m.get('content'):
                records.append(f"[工具返回] {str(m.get('content'))[:3000]}")
    context = '\n\n'.join(records)[-max_chars:]

    if system_instruction:
        sys_content = system_instruction
    elif only_failed_evidence:
        sys_content = (
            '工具执行均未成功返回可用数据。请严格对照工具调用命令与报错原文如实说明失败环节'
            '（严禁将命令执行/依赖安装错误误判为原附件损坏，严禁编造未采集的数据或输出长篇通用计算模板）。'
        )
    else:
        sys_content = (
            '请根据已执行结果面向用户给出清晰、专业、完整的最终交付答复：'
            '说明任务完成情况、核心成果与关键内容摘要，并给出实用的使用或检查建议。'
            '严禁忽略完成成果仅输出警告，严禁生硬堆砌底层技术指令。'
        )

    return [
        {'role': 'system', 'content': sys_content},
        {'role': 'user', 'content': '用户要求：' + str(prompt)[:3000] + '\n已执行结果（可能为节选）：\n' + context},
    ]

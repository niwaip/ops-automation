"""
Context budgeting and text truncation utilities for DeepSeek Harness (dsh).
Safely manages token and character allocations across history, files, and tool outputs.
"""

import json
from typing import List, Dict, Any, Optional, Tuple


class ContextBudget:
    """Manages context clipping and sliding-window budgeting."""

    @staticmethod
    def clip_text(text: str, max_chars: int, suffix: str = "\n...[内容已截断]") -> str:
        """Clips text to max_chars and appends suffix if truncated."""
        if not text:
            return ""
        text_str = str(text)
        if len(text_str) <= max_chars:
            return text_str
        return text_str[:max_chars] + suffix

    @classmethod
    def clip_attachment(cls, content: str, max_chars: int = 24000) -> str:
        """Clips file attachment text with explicit coverage truncation warning."""
        if not content or len(content) <= max_chars:
            return content
        suffix = (
            f"\n\n[⚠️ 附件文本超过预算限制 ({max_chars} 字符) 已截断]\n"
            "⚠️ [工作表覆盖度提醒: 抽样/截断 (当前展示仅保留部分数据，未覆盖全表！)]\n"
            "💡 [审计与全量统计硬性约束]: 严禁仅凭此截断片段断言全表查重、勾稽或极值结论，必须使用确定性核算工具加载原件处理完整业务范围；不能把抽样当作已核算结果！"
        )
        return content[:max_chars] + suffix

    @classmethod
    def clip_skill(cls, skill_content: str, max_chars: int = 12000) -> str:
        """Clips injected skill guidance text."""
        return cls.clip_text(skill_content, max_chars, suffix="\n...[⚠️ 技能规范超出预算已安全截断]")

    @classmethod
    def clip_tool_result(cls, result: str, max_chars: int = 24000) -> str:
        """Clips execution result of tools to prevent context blowup."""
        suffix = (
            f"\n...[⚠️ 工具输出超过 {max_chars} 字符已自动截断，被截断的后半部分不可见。"
            "严禁猜测或补全被截断的数据；💡 建议：缩小查询范围（如精确指定 --row/--slots 或 grep/head/tail）或写入文件后分片读取]"
        )
        return cls.clip_text(result, max_chars, suffix=suffix)

    @classmethod
    def compact_assistant_history(cls, content: str) -> str:
        """
        Compacts verbose technical verification details and evidence blocks in previous assistant messages
        before feeding them back as multi-turn context. Prevents context bloat and Few-shot evidence hallucination.
        """
        if not content:
            return ""
        import re
        # 将历史中前序轮次的 <details>...</details> 证据块折叠为简洁的业务标记
        compacted = re.sub(
            r'<details>[\s\S]*?</details>',
            '\n<!-- [前序轮次已核验明细与技术凭证已折叠] -->\n',
            content
        )
        return compacted

    @staticmethod
    def _estimate_messages_chars(messages: List[Dict[str, Any]]) -> int:
        total = 0
        for msg in messages:
            if not isinstance(msg, dict):
                continue
            content = msg.get("content")
            if isinstance(content, str):
                total += len(content)
            elif content is not None:
                total += len(str(content))
            if msg.get("tool_calls"):
                total += len(json.dumps(msg["tool_calls"], ensure_ascii=False))
        return total

    @classmethod
    def compact_active_loop_messages(
        cls,
        messages: List[Dict[str, Any]],
        min_chars_to_compact: int = 2500,
        max_total_chars: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """
        Compacts verbose historical tool outputs (such as massive read_file slices) within the current
        ReAct agent loop in-place, while strictly preserving tool_call_id contract for Function Calling API.
        When max_total_chars is provided, compaction only triggers once total active context exceeds the budget
        and stops as soon as the context fits again, avoiding premature loss of earlier structured tool facts.
        """
        if not messages or len(messages) <= 3:
            return messages

        total_chars = cls._estimate_messages_chars(messages) if max_total_chars and max_total_chars > 0 else None
        if total_chars is not None and total_chars <= max_total_chars:
            return messages

        # 找到最后一条 assistant 消息的索引。最后一条 assistant 之后追加的工具回包属于当前轮次，必须完整保留
        last_assistant_idx = max(
            (i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "assistant"),
            default=-1
        )
        if last_assistant_idx < 0:
            return messages

        for idx, msg in enumerate(messages):
            if total_chars is not None and total_chars <= max_total_chars:
                break
            if not isinstance(msg, dict) or msg.get("role") != "tool":
                continue
            # 仅折叠最后一条 assistant 消息之前的旧轮次工具回包（即非当前轮次的旧回包）
            if idx >= last_assistant_idx:
                continue

            content = msg.get("content")
            if not isinstance(content, str) or len(content) <= min_chars_to_compact:
                continue

            orig_len = len(content)
            first_line = content.split("\n", 1)[0].strip()

            # 针对大文件切片的专有结构化语义桩
            if any(k in first_line for k in ("切片", "提取文本", "内容提取")):
                stub = (
                    f"{first_line}\n"
                    f"[✅ 前序切片正文已完成分析并归档。为控制多轮长文档上下文预算，原始 {orig_len} 字符已安全折叠。"
                    f"如需再次核验细节，可指定行号重新调用 read_file]"
                )
            else:
                header = first_line[:120] if len(first_line) > 120 else first_line
                stub = (
                    f"{header}\n"
                    f"[⚠️ 前序工具输出（原始 {orig_len} 字符）已为控制上下文预算折叠；"
                    f"具体明细数值已不在当前上下文中，若需引用其中数据必须重新调用工具查询，严禁凭记忆估算或编造。]"
                )

            msg["content"] = stub
            if total_chars is not None:
                total_chars -= (orig_len - len(stub))

        return messages

    @classmethod
    def budget_history(
        cls,
        existing_history: List[Dict[str, Any]],
        max_total_chars: int = 16000,
        max_item_chars: int = 4000
    ) -> Tuple[List[Dict[str, Any]], int]:
        """
        Applies a reverse sliding window over conversation history.
        Preserves most recent interactions up to max_total_chars.
        Guarantees contiguous history turns and atomic pairing of assistant tool_calls with tool responses.
        Returns: (budgeted_history_list_in_chronological_order, dropped_count)
        """
        # 1. 将历史记录按逻辑轮次打包成原子块（例如单个普通消息，或含有 tool_calls 的 assistant + 后续 tool 响应组）
        blocks: List[List[Dict[str, Any]]] = []
        i = 0
        n = len(existing_history)
        while i < n:
            msg = existing_history[i]
            if not isinstance(msg, dict):
                i += 1
                continue
            role = msg.get("role")
            if role not in ["user", "assistant", "tool"]:
                i += 1
                continue

            if role == "assistant" and msg.get("tool_calls"):
                block = [msg]
                i += 1
                while i < n and isinstance(existing_history[i], dict) and existing_history[i].get("role") == "tool":
                    block.append(existing_history[i])
                    i += 1
                blocks.append(block)
            else:
                blocks.append([msg])
                i += 1

        budgeted_history: List[Dict[str, Any]] = []
        used_chars = 0
        dropped_count = 0

        # 2. 逆向遍历原子块（由最新到最旧），一旦超出预算立即 break，杜绝非连续跳跃保留
        for block_idx in range(len(blocks) - 1, -1, -1):
            block = blocks[block_idx]
            prepared_items = []
            block_chars = 0

            for h in block:
                role = h.get("role")
                content = h.get("content") or ""
                content_str = str(content)
                if role == "assistant":
                    content_str = cls.compact_assistant_history(content_str)
                if len(content_str) > max_item_chars:
                    # 双端保留策略：保留头部前情 (约 30%) 与尾部最终结论/修正 (约 60%)，中间插入系统注释省略标记
                    # 严禁使用口语化自然语言省略句，防止模型在多轮对话中将其作为少样本模式产生偷懒截断复读
                    head_chars = min(1200, int(max_item_chars * 0.3))
                    tail_chars = min(2500, max_item_chars - head_chars - 100)
                    if tail_chars > 0 and len(content_str) > head_chars + tail_chars:
                        content_str = (
                            content_str[:head_chars]
                            + "\n\n<!-- [CONTEXT_BUDGET: Earlier middle content of this previous message was omitted to fit context window] -->\n\n"
                            + content_str[-tail_chars:]
                        )
                    else:
                        content_str = (
                            content_str[:max_item_chars]
                            + "\n\n<!-- [CONTEXT_BUDGET: Message tail truncated to fit context window] -->"
                        )
                block_chars += len(content_str)

                item: Dict[str, Any] = {"role": role, "content": content_str}
                if role == "tool" and h.get("tool_call_id"):
                    item["tool_call_id"] = h["tool_call_id"]
                if role == "assistant" and h.get("tool_calls"):
                    item["tool_calls"] = h["tool_calls"]
                    block_chars += len(json.dumps(h["tool_calls"], ensure_ascii=False))
                prepared_items.append(item)

            if used_chars + block_chars > max_total_chars:
                for old_idx in range(block_idx, -1, -1):
                    dropped_count += len(blocks[old_idx])
                break

            used_chars += block_chars
            budgeted_history = prepared_items + budgeted_history

        return budgeted_history, dropped_count

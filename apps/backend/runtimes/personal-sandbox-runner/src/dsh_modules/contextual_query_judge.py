"""
LLM as a Judge for Contextual Query Reformulation and Elliptical Disambiguation.
Replaces brittle keyword regexes with LLM semantic judgment to resolve
pronouns and multi-turn conversational dependencies into self-contained search queries.
"""

import os
import re
import json
import time
import tempfile
import hashlib
import logging
from pathlib import Path
from typing import Optional, List, Dict, Any

logger = logging.getLogger(__name__)


class ContextualQueryJudge:
    """Dedicated LLM-based Judge for multi-turn query resolution."""

    _PRIMARY_CACHE_DIR = Path("/workspace/.cache/contextual_query_judge")
    _FALLBACK_CACHE_DIR = Path(tempfile.gettempdir()) / "dsh_contextual_query_judge_cache"

    @classmethod
    def _resolve_cache_dir(cls) -> Path:
        for p in (cls._PRIMARY_CACHE_DIR, cls._FALLBACK_CACHE_DIR):
            try:
                p.mkdir(parents=True, exist_ok=True)
                return p
            except OSError:
                continue
        return cls._FALLBACK_CACHE_DIR

    @classmethod
    def _cache_path(cls, query: str, history_summary: str, model: Optional[str] = None) -> Path:
        cache_dir = cls._resolve_cache_dir()
        key_data = {
            "query": query.strip(),
            "history_summary": history_summary.strip(),
            "model": model or "default"
        }
        digest = hashlib.sha256(json.dumps(key_data, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
        return cache_dir / f"{digest}.json"

    @classmethod
    def should_trigger(cls, query: str, history: Optional[List[Dict[str, Any]]]) -> bool:
        """
        Determines whether the query needs LLM arbitration for context dependency.
        Triggers when there is conversation history and the current prompt is concise or dependent.
        """
        if not history or not query or not query.strip():
            return False
        q = query.strip()
        if q.startswith("/"):
            return False
        if len(q) > 80:
            return False
        return True

    @classmethod
    def _summarize_history(cls, history: List[Dict[str, Any]], max_turns: int = 2) -> str:
        """Extracts the most recent conversation rounds for arbitration context."""
        recent = history[-max_turns * 2:]
        lines = []
        for h in recent:
            role = h.get("role", "")
            content = str(h.get("content", "")).strip()
            # 截断单条过长内容，提取核心前缀
            snippet = content[:150].replace("\n", " ")
            if role in ("user", "assistant") and snippet:
                lines.append(f"{role.upper()}: {snippet}")
        return "\n".join(lines)

    @classmethod
    def resolve_query(
        cls,
        query: str,
        history: Optional[List[Dict[str, Any]]],
        model: Optional[str] = None,
        deadline: Optional[float] = None
    ) -> str:
        """
        Arbitrates multi-turn query dependency using LLM as a Judge.
        Returns the self-contained reformulated query, or fallback.
        """
        if not cls.should_trigger(query, history):
            return query

        history_summary = cls._summarize_history(history or [])
        if not history_summary:
            return query

        # 1. 缓存快查 (0ms)
        cache_file = cls._cache_path(query, history_summary, model)
        if cache_file.exists():
            try:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and "resolved_query" in cached:
                    return str(cached["resolved_query"])
            except Exception as e:
                logger.warning("Failed to read contextual query cache: %s", e)

        # 2. 检查连通性
        try:
            from .analysis_synthesis import _can_reach_proxy
            if not _can_reach_proxy():
                return cls._heuristic_fallback(query, history or [])
        except Exception:
            return cls._heuristic_fallback(query, history or [])

        # 3. 构造微型 Judge Prompt
        try:
            from .llm import call_model_proxy
            from .runtime_policy import RuntimePolicy

            system_prompt = (
                "你是一个对话上下文与实体补全裁判 (Contextual Query Reformulation Judge)。\n"
                "用户在多轮对话中输入了当前指令，请结合历史对话分析：\n"
                "1. 当前指令是否依赖上文的实体、主题或待补全的任务槽位？（例如“联网查询”、“怎么安装”、“它的价格呢”、“支持Ubuntu吗”，或上文要求创建提醒/待办、助手反问时间或内容后本轮补充“今天晚上23点15分，内容是xxx”）\n"
                "2. 若依赖，请重写为一个自包含、明确目标实体或完整意图的查询（例如把针对 Ego Lite 的“联网查询”重写为“Ego Lite 联网查询”；把“怎么安装”重写为“Ego Lite 安装教程”；把补充提醒时间/内容的回复重写为“创建提醒：今天晚上23点15分，内容是xxx”）。\n"
                "3. 若不依赖（例如用户提出了全新独立话题如“北京今天天气”），直接返回原指令。\n"
                "严格单行输出纯 JSON，禁止包含任何 Markdown 或解释：\n"
                '{"is_followup": true, "resolved_query": "重写后的完整查询"}'
            )

            user_prompt = (
                f"【最近对话记录】:\n{history_summary}\n\n"
                f"【当前用户输入】: {query}\n\n"
                "JSON:"
            )

            judge_deadline = min(deadline, time.monotonic() + 3.5) if deadline is not None else time.monotonic() + 3.5
            judge_policy = RuntimePolicy.from_env()
            judge_policy.thinking = False
            judge_policy.reasoning_effort = None
            judge_policy.model_max_retries = 0

            res = call_model_proxy(
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt}
                ],
                model=model or "default",
                timeout=4,
                deadline=judge_deadline,
                policy=judge_policy,
                stream_deltas=False,
                purpose="contextual_query_judge"
            )

            raw_text = (res.get("content") or "").strip() if isinstance(res, dict) else str(res or "").strip()
            # 容错提取 JSON
            clean_text = re.sub(r'^```(?:json)?\s*', '', raw_text, flags=re.I)
            clean_text = re.sub(r'\s*```$', '', clean_text)
            match = re.search(r'\{[^{}]*\}', clean_text)
            if match:
                parsed = json.loads(match.group(0), strict=False)
                resolved = str(parsed.get("resolved_query", query)).strip()
                if resolved:
                    try:
                        cache_file.write_text(json.dumps({
                            "is_followup": bool(parsed.get("is_followup")),
                            "resolved_query": resolved
                        }, ensure_ascii=False), encoding="utf-8")
                    except Exception as e:
                        logger.warning("Failed to write contextual query cache: %s", e)
                    return resolved

        except Exception as e:
            logger.warning("ContextualQueryJudge invocation failed: %s, using fallback", e)

        return cls._heuristic_fallback(query, history or [])

    @classmethod
    def _heuristic_fallback(cls, query: str, history: List[Dict[str, Any]]) -> str:
        """Lightweight non-keyword-accumulating fallback when LLM judge is unavailable."""
        if not history:
            return query

        # 如果输入已经较长或包含独立完整句子（> 20字），不做机械拼接
        if len(query.strip()) > 20:
            return query

        last_entity = None
        for h in reversed(history):
            content = str(h.get("content", "")).strip()
            bold = re.search(r'\*\*([a-zA-Z0-9_\-\.\s]{2,40})\*\*', content)
            if bold:
                last_entity = bold.group(1).strip()
                break
            if h.get("role") == "user" and len(content) >= 2:
                # 简单去除“是什么/怎么用”等通用问句后缀
                clean_c = re.sub(r'(?:是?什么|是啥|怎么用|如何用|介绍一下|简介)[？?]?$', '', content).strip()
                if clean_c and len(clean_c) <= 25:
                    last_entity = clean_c
                    break

        if last_entity and last_entity.lower() not in query.lower():
            # 动作性短语或代词追问拼接实体
            if any(k in query for k in ["联网", "搜索", "查", "怎么", "如何", "支持", "价格", "对比", "它", "这个", "该"]):
                return f"{last_entity} {query.strip()}"

        return query

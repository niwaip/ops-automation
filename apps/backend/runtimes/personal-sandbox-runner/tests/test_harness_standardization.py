import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

RUNNER_SRC = Path(__file__).resolve().parents[1] / "src"
if str(RUNNER_SRC) not in sys.path:
    sys.path.insert(0, str(RUNNER_SRC))

from dsh_modules.contextual_query_judge import ContextualQueryJudge
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_dispatch import dispatch_tool_calls
from dsh_modules.tool_specs import collect_seen_web_urls, deduplicate_web_search_text
from dsh_modules.web_tools import perform_web_search


class TestHarnessStandardization(unittest.TestCase):
    def test_structured_web_search_preserves_compare_and_year(self):
        captured = {}

        def fake_platform(query, **kwargs):
            captured["query"] = query
            return "ok"

        with patch("dsh_modules.web_tools.perform_platform_web_search", side_effect=fake_platform):
            res = perform_web_search("OpenAI Skydive 开源替代 对比 2026", structured=True)

        self.assertEqual(res, "ok")
        self.assertEqual(captured["query"], "OpenAI Skydive 开源替代 对比 2026")

    def test_contextual_judge_fallback_is_fail_open(self):
        history = [
            {"role": "user", "content": "skydive类似的开源工具有哪些"},
            {"role": "assistant", "content": "推荐 **Cilium Hubble** 等网络工具。"},
        ]
        resolved = ContextualQueryJudge._heuristic_fallback("怎么对比它们", history)
        self.assertEqual(resolved, "怎么对比它们")

    def test_contextual_judge_passes_max_tokens_and_respects_disable_flag(self):
        history = [{"role": "user", "content": "上一轮问题"}, {"role": "assistant", "content": "上一轮回答"}]
        with patch.dict("os.environ", {"DSH_ENABLE_CONTEXTUAL_QUERY_JUDGE": "false"}):
            self.assertEqual(ContextualQueryJudge.resolve_query("对比一下", history), "对比一下")

        captured = {}

        def fake_call_model_proxy(**kwargs):
            captured.update(kwargs)
            return {"content": '{"is_followup": false, "resolved_query": "对比一下"}'}

        with tempfile.TemporaryDirectory() as tmpdir, patch.dict(
            "os.environ",
            {
                "DSH_ENABLE_CONTEXTUAL_QUERY_JUDGE": "true",
                "DSH_AUX_JUDGE_MAX_TOKENS": "96",
                "DSH_AUX_JUDGE_TIMEOUT_S": "6",
                "DSH_CONTEXTUAL_QUERY_CACHE_DIR": tmpdir,
            },
        ), patch(
            "dsh_modules.analysis_synthesis._can_reach_proxy", return_value=True
        ), patch(
            "dsh_modules.llm.call_model_proxy", side_effect=fake_call_model_proxy
        ):
            out = ContextualQueryJudge.resolve_query("对比一下", history)

        self.assertEqual(out, "对比一下")
        self.assertEqual(captured["max_tokens"], 96)
        self.assertEqual(captured["timeout"], 6)
        self.assertFalse(captured["stream_deltas"])

    def test_auxiliary_model_failure_does_not_pollute_round_finish_reasons(self):
        telemetry = TelemetryStats()
        telemetry.record_model_failure(
            call_id="aux-1",
            purpose="contextual_query_judge",
            model="default",
            total_ms=3510.0,
            code="MODEL_REQUEST_TIMEOUT",
        )
        telemetry.record_llm_response(
            {
                "call_id": "main-1",
                "model": "default",
                "total_ms": 1200.0,
                "finish_reason": "stop",
                "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120},
                "content": "完成",
            },
            is_first_round=True,
            purpose="tool_loop",
        )
        metrics = json.loads(telemetry.to_metrics_json())
        self.assertEqual(metrics["roundFinishReasons"], ["stop"])
        self.assertEqual(metrics["finishReason"], "stop")
        self.assertFalse(metrics["tokenUsageComplete"])
        self.assertTrue(metrics["mainTokenUsageComplete"])
        self.assertEqual(len(metrics["auxiliaryFailures"]), 1)
        self.assertEqual(metrics["auxiliaryFailures"][0]["purpose"], "contextual_query_judge")

    def test_parallel_read_only_dispatch_preserves_order_and_dedups_urls(self):
        telemetry = TelemetryStats()
        checkpoints = []
        telemetry.checkpoint = lambda event, data: checkpoints.append((event, data))
        policy = RuntimePolicy(max_parallel_read_tools=4, max_web_search_result_chars=6000)
        messages = []
        barrier = threading.Barrier(2, timeout=2.0)

        def fake_execute(name, params, deadline=None):
            barrier.wait()  # Would deadlock/timeout if executed serially!
            q = params["query"]
            if q == "q1":
                return (
                    "【平台联网检索｜来源: tavily】\n\n"
                    "查询覆盖：q1\n\n"
                    "1. [Freefall](https://github.com/walidboulanouar/freefall?utm_source=test)\n    First snippet."
                )
            return (
                "【平台联网检索｜来源: tavily】\n\n"
                "查询覆盖：q2\n\n"
                "1. [Freefall](https://github.com/walidboulanouar/freefall/)\n    Duplicate snippet that should collapse.\n\n"
                "2. [OpenSkydive](https://github.com/rikinshah787/open-skydive)\n    Second unique snippet."
            )

        calls = [
            {"id": "call_1", "function": {"name": "web_search", "arguments": json.dumps({"query": "q1"})}},
            {"id": "call_2", "function": {"name": "web_search", "arguments": json.dumps({"query": "q2"})}},
        ]
        history = []
        dispatch_tool_calls(
            calls,
            round_idx=0,
            messages=messages,
            telemetry=telemetry,
            policy=policy,
            executed_calls_history=history,
            outbound_files=[],
            deadline=None,
            is_guide_intent=False,
            last_user_prompt="test",
            execution_evidence=[],
            execute_fn=fake_execute,
            error_fn=lambda r: False,
            preview_fn=lambda x, max_chars=80: str(x)[:max_chars],
        )

        self.assertEqual([m["tool_call_id"] for m in messages], ["call_1", "call_2"])
        self.assertIn("[已召回，见上文]", messages[1]["content"])
        self.assertNotIn("Duplicate snippet that should collapse.", messages[1]["content"])
        self.assertIn("Second unique snippet.", messages[1]["content"])

        # Re-invoking q1 in round 1 must emit a tool_completed checkpoint for loop_intercepted
        checkpoints.clear()
        dispatch_tool_calls(
            [calls[0]],
            round_idx=1,
            messages=messages,
            telemetry=telemetry,
            policy=policy,
            executed_calls_history=history,
            outbound_files=[],
            deadline=None,
            is_guide_intent=False,
            last_user_prompt="test",
            execution_evidence=[],
            execute_fn=fake_execute,
            error_fn=lambda r: False,
            preview_fn=lambda x, max_chars=80: str(x)[:max_chars],
        )
        self.assertTrue(any(e == "tool_completed" and d.get("status") == "loop_intercepted" for e, d in checkpoints))

    def test_url_dedup_helper(self):
        seen = collect_seen_web_urls([
            {"role": "tool", "content": "1. [A](https://example.com/item/?utm_medium=social)"}
        ])
        out, count = deduplicate_web_search_text(
            "【平台联网检索｜来源: tavily】\n\n"
            "1. [A](https://example.com/item)\n    dup body\n\n"
            "2. [B](https://example.com/other)\n    fresh body",
            seen,
        )
        self.assertEqual(count, 1)
        self.assertIn("[已召回，见上文]", out)
        self.assertIn("fresh body", out)


if __name__ == "__main__":
    unittest.main()

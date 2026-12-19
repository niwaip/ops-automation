"""Generic contract tests for prefetch provenance, facet coverage, and loop deduplication."""

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from dsh_modules.prompt_builder import build_user_turn
from dsh_modules.retrieval_policy import RetrievalPlan
from dsh_modules.retrieval_workflow import _missing_facets, retrieve_context
from dsh_modules.tool_result import ToolResult
from dsh_modules.tool_specs import format_tool_call_signature, seed_executed_calls_history
from dsh_modules.web_tools import perform_multi_web_search_detailed


class TestPrefetchProvenanceContract(unittest.TestCase):
    def test_seed_executed_calls_history_works_for_any_tool(self):
        receipts = [
            ToolResult.success(
                "data",
                provenance={"tool": "stock_quote", "params": {"symbol": "AAPL"}, "phase": "prefetch"},
            ),
            ToolResult.success(
                "dup",
                provenance={"tool": "stock_quote", "params": {"symbol": "AAPL"}, "phase": "prefetch"},
            ),
            ToolResult.error("boom", provenance={"tool": "fetch_page", "params": {"url": "https://a.example"}}),
            ToolResult.success("no params", provenance={"tool": "scan_knowledge"}),
            ToolResult.success(
                "ok",
                provenance={"tool": "fetch_page", "params": {"url": "https://b.example"}, "phase": "prefetch"},
            ),
        ]
        seeded = seed_executed_calls_history(receipts)
        self.assertEqual(
            seeded,
            [
                format_tool_call_signature("stock_quote", {"symbol": "AAPL"}),
                format_tool_call_signature("fetch_page", {"url": "https://b.example"}),
            ],
        )

    def test_missing_facets_skips_supplement_for_any_structured_vertical_receipt(self):
        plan = RetrievalPlan(web_allowed=True, prefetch_web=True, personal_allowed=False, reason="test", deployment=False)
        vertical_receipt = ToolResult.success(
            "AAPL: 210.5",
            provenance={"tool": "stock_quote", "params": {"symbol": "AAPL"}, "structured_vertical": True},
        )
        normal_receipt = ToolResult.success(
            "plain text without url",
            provenance={"tool": "web_search", "params": {"query": "x"}, "structured_vertical": False},
        )
        self.assertEqual(_missing_facets(plan, [], web_receipts=[vertical_receipt]), [])
        self.assertEqual(_missing_facets(plan, [], web_receipts=[normal_receipt]), ["relevant_web_evidence"])

        deploy_plan = RetrievalPlan(web_allowed=True, prefetch_web=True, personal_allowed=False, reason="test", deployment=True)
        self.assertEqual(_missing_facets(deploy_plan, [], web_receipts=[vertical_receipt]), ["relevant_web_evidence"])

    def test_retrieve_context_does_not_supplement_when_structured_vertical_succeeds(self):
        skill = SimpleNamespace(
            is_knowledge_intent=False,
            is_inspect_intent=False,
            is_generate_intent=False,
            requires_execution=False,
            skill_id=None,
            is_search_intent=True,
        )
        receipt = ToolResult.success(
            "【上海 实时权威气象与多日预报 (Shanghai)】:\n- 明天: 0.6°C ~ 6.8°C",
            provenance={
                "tool": "weather",
                "params": {"city": "上海"},
                "phase": "prefetch",
                "structured_vertical": True,
            },
        )
        telemetry = Mock()
        with patch("dsh_modules.tools.scan_personal_knowledge", return_value=""), \
             patch("dsh_modules.web_tools.perform_multi_web_search_detailed", return_value=receipt) as detailed, \
             patch("dsh_modules.web_tools.enrich_search_context_with_pages", side_effect=lambda c, **kw: c):
            ctx = retrieve_context(
                "上海明天的天气",
                skill,
                existing_history=[],
                session_files=[],
                web_available=True,
                weather_intent=True,
                deadline=None,
                telemetry=telemetry,
            )
        detailed.assert_called_once()
        self.assertEqual(len(ctx.web_receipts), 1)
        self.assertEqual(ctx.web_receipts[0].provenance["tool"], "weather")
        coverage = next(c.args[2] for c in telemetry.record_guard.call_args_list if c.args[0] == "retrieval_coverage")
        self.assertFalse(coverage["supplementUsed"])

    def test_perform_multi_web_search_detailed_reports_real_weather_provenance(self):
        with patch(
            "dsh_modules.web_tools.fetch_weather_detailed",
            return_value=("【北京 实时权威气象与多日预报 (Beijing)】\n- 晴", "北京", True),
        ):
            receipt = perform_multi_web_search_detailed("北京明天天气")
        self.assertTrue(receipt.is_success)
        self.assertEqual(receipt.provenance["tool"], "weather")
        self.assertEqual(receipt.provenance["params"], {"city": "北京"})
        self.assertTrue(receipt.provenance["structured_vertical"])

    def test_prompt_builder_renders_generic_prefetched_calls_header(self):
        turn = build_user_turn(
            prompt="查一下 AAPL 股价",
            search_context="AAPL: 210.5",
            prefetched_calls=[{"tool": "stock_quote", "params": {"symbol": "AAPL"}}],
            available_tool_names=["stock_quote", "web_search"],
        )
        self.assertIn('stock_quote({"symbol": "AAPL"})', turn)
        self.assertIn("请勿重复调用相同工具与参数", turn)

    def test_agent_loop_intercepts_duplicate_call_seeded_from_initial_evidence(self):
        from dsh_modules.agent_loop import run_agent_loop
        from dsh_modules.runtime_policy import RuntimePolicy

        initial = [
            ToolResult.success(
                "cached quote",
                provenance={"tool": "weather", "params": {"city": "上海"}, "phase": "prefetch"},
            )
        ]
        responses = [
            {
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "weather", "arguments": '{"city": "上海"}'},
                    }
                ],
                "finish_reason": "tool_calls",
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            },
            {
                "content": "上海明天毛毛雨 0.6°C ~ 6.8°C。",
                "tool_calls": [],
                "finish_reason": "stop",
                "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
            },
        ]
        tools = [
            {
                "type": "function",
                "function": {
                    "name": "weather",
                    "description": "Get weather",
                    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
                },
            }
        ]
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=responses), \
             patch("dsh_modules.tools.execute_tool") as exec_tool:
            res = run_agent_loop(
                [{"role": "user", "content": "上海明天的天气"}],
                model="default",
                policy=RuntimePolicy(max_rounds=2),
                max_rounds=2,
                tools=tools,
                initial_execution_evidence=initial,
                user_prompt="上海明天的天气",
            )
        exec_tool.assert_not_called()
        self.assertIn("上海明天", res.final_text)


if __name__ == "__main__":
    unittest.main()

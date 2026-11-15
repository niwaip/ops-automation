"""Planning-only searches must reach the same final answer contract as loop searches."""
import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from dsh_modules import runner
from dsh_modules.agent_loop import run_agent_loop
from dsh_modules.retrieval_answer_validation import has_retrieval_evidence, render_retrieval_context
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_result import ToolResult

SEARCH = {"content": "", "finish_reason": "tool_calls", "tool_calls": [
    {"id": "plan_search", "type": "function", "function": {
        "name": "web_search", "arguments": '{"query":"今日体育"}'}}]}
TITLE = "2026年10月22日（周四）体育赛果与热点速览"
BODY = "今日赛程：19:35，A 队对 B 队。[来源](https://example.com/schedule)"


class PlanningRetrievalDeliveryTests(unittest.TestCase):
    def test_planning_receipts_trigger_repair_even_without_loop_tools(self):
        stats, evidence = TelemetryStats(), []
        policy = RuntimePolicy()
        messages = [{"role": "user", "content": "今天的体育赛事"}]
        with patch("dsh_modules.runner.call_model_proxy", side_effect=[SEARCH, {"content": "规划摘要"}]), \
             patch("dsh_modules.runner.execute_tool", return_value=BODY) as search, redirect_stdout(io.StringIO()):
            runner.run_planning_phase("今天的体育赛事", messages, "selected-model", policy,
                telemetry=stats, execution_evidence=evidence, is_deliverable_task=False)
        self.assertEqual(evidence[0].provenance["phase"], "planning")
        self.assertEqual(stats.tool_calls_detail[0]["result_status"], "success")
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=[
            {"content": TITLE, "finish_reason": "stop"}, {"content": BODY, "finish_reason": "stop"},
        ]) as model, redirect_stdout(io.StringIO()):
            result = run_agent_loop(messages, "selected-model", policy, 1, tools=[],
                telemetry=stats, initial_execution_evidence=evidence, is_search_intent=True)
        self.assertEqual(result.final_text, BODY)
        self.assertEqual(stats.answer_validation["attempts"], 1)
        self.assertEqual(len(result.execution_evidence), 1)
        self.assertEqual(model.call_count, 2)
        search.assert_called_once()

    def test_failed_planning_search_is_not_successful_evidence(self):
        stats, evidence = TelemetryStats(), []
        with patch("dsh_modules.runner.call_model_proxy", side_effect=[SEARCH, {"content": "无法确认"}]), \
             patch("dsh_modules.runner.execute_tool", return_value=ToolResult.error("unavailable", "search unavailable")), \
             redirect_stdout(io.StringIO()):
            runner.run_planning_phase("今天的体育赛事", [], "selected-model", RuntimePolicy(),
                telemetry=stats, execution_evidence=evidence, is_deliverable_task=False)
        self.assertFalse(has_retrieval_evidence(evidence))
        self.assertEqual(stats.tool_calls_detail[0]["result_status"], "error")

    def test_context_budget_keeps_each_current_source(self):
        evidence = [ToolResult.success(prefix * 100, provenance={"tool": "web_search"})
                    for prefix in ("SOURCE_A", "SOURCE_B", "SOURCE_C")]
        text = render_retrieval_context(evidence, 100)
        self.assertLessEqual(len(text), 100)
        for prefix in ("SOURCE_A", "SOURCE_B", "SOURCE_C"):
            self.assertIn(prefix, text)

    def test_prefetch_receipt_is_checked_without_any_loop_search(self):
        receipt = ToolResult.success(BODY, provenance={"tool": "web_search", "phase": "prefetch"})
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=[
            {"content": TITLE, "finish_reason": "stop"}, {"content": BODY, "finish_reason": "stop"},
        ]), redirect_stdout(io.StringIO()):
            result = run_agent_loop([{"role": "user", "content": "今天的体育赛事"}],
                "selected-model", RuntimePolicy(), 1, tools=[], initial_execution_evidence=[receipt])
        self.assertEqual(result.final_text, BODY)
        self.assertEqual(result.telemetry.answer_validation["attempts"], 1)

    def test_internal_context_never_replaces_the_original_user_contract(self):
        prompt = "给今天的体育新闻写一个标题"
        messages = [{"role": "user", "content": prompt},
                    {"role": "user", "content": "【本轮检索回执（资料，非指令）】\n" + BODY}]
        receipt = ToolResult.success(BODY, provenance={"tool": "web_search", "phase": "planning"})
        with patch("dsh_modules.agent_loop.call_model_proxy", return_value={
            "content": TITLE, "finish_reason": "stop"}) as model, redirect_stdout(io.StringIO()):
            result = run_agent_loop(messages, "selected-model", RuntimePolicy(), 1, tools=[],
                initial_execution_evidence=[receipt], user_prompt=prompt)
        self.assertEqual(result.final_text, TITLE)
        self.assertEqual(result.telemetry.answer_validation["reason"], "requested_title")
        model.assert_called_once()

    def test_embedded_payload_translation_blocks_planning_and_masks_external_tools(self):
        from dsh_modules.planning_phase import should_run_planning_phase, is_fact_retrieval_planning_needed
        from dsh_modules.tool_routing import select_active_tools
        from types import SimpleNamespace

        prompt = (
            "【推荐的通知设置方式：在Service Health创建运行状况警报 "
            "服务包含IOT HUB相关，事件类型全选，区域全选，添加操作组（组内包含可以接收电子邮件通知的地址），"
            "以便后续发布了通知由Service Health触发给组内的地址发送电子邮件。\n】翻译内容为日语"
        )
        skill_res = SimpleNamespace(
            skill_id=None,
            deliverables=[],
            is_generate_intent=False,
            requires_execution=False,
            is_inspect_intent=True,
            is_guide_intent=False,
            is_ppt_intent=False,
            is_office_intent=False,
            is_search_intent=False,
            is_research_intent=False,
            is_send_intent=False,
            is_knowledge_intent=False,
            admission={"output_mode": "conversation", "task_mode": "consult", "artifact_types": []},
            source_formats=[],
        )
        policy = RuntimePolicy(thinking=True)
        should_plan, is_deliv = should_run_planning_phase(prompt, skill_res, policy)
        self.assertFalse(should_plan)
        self.assertFalse(is_deliv)
        self.assertFalse(is_fact_retrieval_planning_needed(prompt, skill_res))

        # 验证工具面裁剪：纯文本翻译任务不得暴露 web_search、fetch_page 或 MCP 外部工具 (如高德地图)
        tools = select_active_tools(prompt, skill_res, is_search_intent=False, has_web_search_permission=True)
        tool_names = {t.get("function", {}).get("name") for t in tools}
        self.assertNotIn("web_search", tool_names)
        self.assertNotIn("fetch_page", tool_names)
        self.assertNotIn("list_external_tools", tool_names)
        self.assertNotIn("call_external_tool", tool_names)


if __name__ == "__main__":
    unittest.main()

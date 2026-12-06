"""
Unit tests for DeepSeek Harness (dsh) core modules.
"""

import unittest
from unittest.mock import patch
import sys
from pathlib import Path

# Add src to sys.path
src_dir = Path(__file__).resolve().parent.parent / "src"
if str(src_dir) not in sys.path:
    sys.path.insert(0, str(src_dir))

import os
import json
import subprocess
import time
import tempfile

from dsh_modules.config import VERSION
from dsh_modules.tools import (
    CITY_PINYIN, normalize_search_query, extract_query_freshness, decompose_search_queries,
    perform_multi_web_search, execute_tool, SANDBOX_TOOLS,
    get_sandbox_tools, perform_web_search, fetch_weather, fetch_page, inspect_image, read_workspace_file
)
from dsh_modules.web_tools import is_safe_web_url, perform_platform_web_search, enrich_search_context_with_pages
from dsh_modules.llm import parse_tool_calls, clean_output, extract_bare_json_tool_calls, is_promising_action, call_model_proxy
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.skill_router import SkillRouter
from dsh_modules.context_budget import ContextBudget
from dsh_modules.prompt_builder import build_system_prompt, build_user_turn
from dsh_modules.runner import (
    _run_planning_phase,
    _emit_search_evidence_fallback,
    _emit_tool_result_recovery,
)
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.agent_loop import (
    run_agent_loop, sanitize_preview, auto_heal_unexecuted_file_writes,
    detect_missing_claimed_artifacts, _finalize_agent_text, _extract_last_user_prompt
)
from dsh_modules.artifact_exporter import ArtifactExporter



class TestDshCoreModules(unittest.TestCase):

    def test_cli_accepts_session_files_argument(self):
        dsh_bin = Path(__file__).resolve().parent.parent / "bin" / "dsh"
        result = subprocess.run(
            [sys.executable, str(dsh_bin), "run", "附件是什么", "--files", "a.jpg,b.pdf", "--timeout", "1"],
            capture_output=True,
            text=True,
            env={**os.environ, "DSH_PROXY_URL": "http://127.0.0.1:1"},
            timeout=5,
        )
        self.assertNotIn("unrecognized arguments: --files", result.stderr)

    def test_planning_phase_allows_only_readonly_web_search_tools(self):
        """规划阶段使用思考模型进行深度规划架构设计，只允许只读联网检索工具，严禁任何副作用工具"""
        policy = RuntimePolicy(thinking=True, reasoning_effort="high")
        captured_kwargs = {}

        def mock_call(messages, model, **kwargs):
            captured_kwargs.update(kwargs)
            return {"content": "# 设计规划\n1. 结构\n2. 样式"}

        with patch("dsh_modules.runner.call_model_proxy", side_effect=mock_call):
            plan = _run_planning_phase("生成一页的html报告", [{"role": "user", "content": "生成报告"}], "default", policy, has_web_search_permission=True)

        self.assertIsNotNone(plan)
        self.assertIn("设计规划", plan)
        tools = captured_kwargs.get("tools")
        self.assertIsNotNone(tools)
        tool_names = [t["function"]["name"] for t in tools]
        self.assertEqual(set(tool_names), {"web_search", "fetch_page"})
        self.assertNotIn("bash", tool_names)
        self.assertNotIn("write_markdown", tool_names)
        self.assertTrue(captured_kwargs.get("policy").thinking)
        self.assertEqual(captured_kwargs.get("policy").reasoning_effort, "high")

    def test_planning_phase_without_web_permission_has_no_tools(self):
        """未赋予联网权限时，规划阶段不携带任何工具"""
        policy = RuntimePolicy(thinking=True, reasoning_effort="high")
        captured_kwargs = {}

        def mock_call(messages, model, **kwargs):
            captured_kwargs.update(kwargs)
            return {"content": "# 设计规划\n1. 结构\n2. 样式"}

        with patch("dsh_modules.runner.call_model_proxy", side_effect=mock_call):
            plan = _run_planning_phase("生成一页的html报告", [{"role": "user", "content": "生成报告"}], "default", policy, has_web_search_permission=False)

        self.assertIsNotNone(plan)
        self.assertIsNone(captured_kwargs.get("tools"))

    def test_planning_phase_executes_search_and_grounds_plan(self):
        """规划阶段模型调用 web_search 检索事实，系统执行工具并将结果回填给模型完成最终规划"""
        policy = RuntimePolicy(thinking=True, reasoning_effort="high")
        call_count = 0
        executed_tools = []

        def mock_call(messages, model, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                # 第一轮模型要求搜索事实
                return {
                    "content": "正在检索 deepseek harness 插件生态事实...",
                    "tool_calls": [
                        {
                            "id": "call_search_1",
                            "type": "function",
                            "function": {
                                "name": "web_search",
                                "arguments": '{"query": "deepseek-harness plugins"}'
                            }
                        }
                    ]
                }
            else:
                # 第二轮模型结合搜索结果产出完整规划
                return {"content": "# 基于官方插件生态的架构规划\n1. 集成 dsh-web\n2. 接入 OpenViking Memory"}

        def mock_execute_tool(name, params, **kwargs):
            executed_tools.append((name, params))
            return "已查到官方流行插件: dsh-web, OpenViking Memory Bundle, dsh-browser"

        with patch("dsh_modules.runner.call_model_proxy", side_effect=mock_call), \
             patch("dsh_modules.runner.execute_tool", side_effect=mock_execute_tool):
            plan = _run_planning_phase(
                "制作展示 deepseek harness 插件的看板",
                [{"role": "user", "content": "制作看板"}],
                "default",
                policy,
                has_web_search_permission=True
            )

        self.assertIsNotNone(plan)
        self.assertIn("基于官方插件生态的架构规划", plan)
        self.assertEqual(len(executed_tools), 1)
        self.assertEqual(executed_tools[0][0], "web_search")
        self.assertEqual(executed_tools[0][1], {"query": "deepseek-harness plugins"})
        self.assertEqual(call_count, 2)

    def test_tool_calling_phase_strictly_disables_thinking(self):
        """工具调用阶段（传入 tools）必须严格关闭思考，确保参数准确与执行高效"""
        from dsh_modules.llm import call_model_proxy
        captured_payload = {}

        class MockResp:
            def __enter__(self):
                return iter([b'data: {"choices":[{"delta":{"content":"ok"}}]}\n', b'data: [DONE]\n'])
            def __exit__(self, *args):
                pass

        def fake_urlopen(request, **_kwargs):
            captured_payload.update(json.loads(request.data.decode("utf-8")))
            return MockResp()

        policy = RuntimePolicy(thinking=True, reasoning_effort="high")
        tools = [{"type": "function", "function": {"name": "bash"}}]
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            call_model_proxy([{"role": "user", "content": "test"}], tools=tools, policy=policy)

        self.assertFalse(captured_payload.get("thinking"))
        self.assertNotIn("reasoning_effort", captured_payload)

    def test_detect_missing_claimed_artifacts_rejects_historical_other_task_file(self):
        """验证已存在但属于历史任务的 index.html 不会被误判为本轮已成功生成"""
        with tempfile.TemporaryDirectory() as tmp_dir:
            old_file = Path(tmp_dir) / "index.html"
            old_file.write_text("<html>old task</html>", encoding="utf-8")
            os.utime(str(old_file), (1000.0, 1000.0))

            with patch("dsh_modules.agent_loop.WORKSPACE_DIR", tmp_dir):
                # 本轮任务在 2000.0 开始，模型声称已生成 index.html
                missing = detect_missing_claimed_artifacts(
                    "已生成文件 /workspace/index.html 请查看",
                    is_generate_intent=True,
                    turn_start_time=2000.0,
                )
                self.assertIn("index.html", missing)

    def test_version_format(self):
        self.assertTrue(VERSION.startswith("1.3.0"))

    def test_normalize_search_query(self):
        self.assertEqual(normalize_search_query("帮我查一下天气"), "天气")
        self.assertEqual(normalize_search_query("搜索 deepseek 最新新闻"), "deepseek 最新新闻")
        self.assertEqual(normalize_search_query("查询上海"), "上海")
        self.assertEqual(normalize_search_query("调研关于他qwen 3.8 27b"), "qwen 3.8 27b")
        self.assertEqual(normalize_search_query("调研关于他qwen 3.8 27b 最近30天的"), "qwen 3.8 27b")
        self.assertEqual(normalize_search_query("查看关于它的技术方案"), "技术方案")

    def test_extract_query_freshness(self):
        self.assertEqual(extract_query_freshness("调研关于他qwen 3.8 27b 最近30天的"), "month")
        self.assertEqual(extract_query_freshness("查看近7天动态"), "week")
        self.assertEqual(extract_query_freshness("今天最新新闻"), "day")
        self.assertIsNone(extract_query_freshness("普通查询"))

    def test_decompose_latest_plugin_search_into_general_facets(self):
        queries = decompose_search_queries("查看 deepseek harness 最新的插件")
        self.assertEqual(len(queries), 3)
        self.assertIn("deepseek harness", queries[0].lower())
        self.assertIn("plugins extensions registry", queries[1].lower())
        self.assertIn("official documentation github releases", queries[2].lower())

    def test_multi_search_deduplicates_urls_and_warns_against_false_absence(self):
        responses = [
            "[Official](https://example.com/a)\nA",
            "[Official duplicate](https://example.com/a)\n[Plugin](https://example.com/b)",
            "",
        ]
        with patch("dsh_modules.web_tools.perform_platform_web_search", return_value=""), \
             patch("dsh_modules.web_tools.perform_web_search", side_effect=responses):
            result = perform_multi_web_search("Example 最新插件")
        self.assertEqual(result.count("https://example.com/a"), 1)
        self.assertIn("https://example.com/b", result)
        self.assertIn("单次空结果不代表目标不存在", result)

    def test_multi_search_prefers_platform_structured_gateway(self):
        with patch("dsh_modules.web_tools.perform_platform_web_search", return_value="platform evidence") as gateway, \
             patch("dsh_modules.web_tools.perform_web_search") as fallback:
            result = perform_multi_web_search("DeepSeek harness 最新插件")
        self.assertEqual(result, "platform evidence")
        self.assertEqual(gateway.call_args.kwargs["source_policy"], "official-first")
        fallback.assert_not_called()

    def test_weibo_hot_search_uses_vertical_source_before_platform_gateway(self):
        hot_list = "【微博实时热搜榜最新排行】:\n1. 示例热搜 (热度值: 123)"
        with patch("dsh_modules.web_tools.perform_web_search", return_value=hot_list) as vertical, \
             patch("dsh_modules.web_tools.perform_platform_web_search") as platform:
            result = perform_multi_web_search("查看今天微博热点")
        self.assertEqual(result, hot_list)
        self.assertFalse(vertical.call_args.kwargs["use_platform"])
        platform.assert_not_called()

    def test_weibo_hot_search_detects_reversed_word_order(self):
        hot_list = "【微博实时热搜榜最新排行】:\n1. 示例"
        with patch("dsh_modules.web_tools.perform_web_search", return_value=hot_list) as vertical:
            result = perform_multi_web_search("热搜榜看微博")
        self.assertEqual(result, hot_list)
        vertical.assert_called_once()

    def test_platform_search_returns_empty_so_no_key_fallback_can_run(self):
        with patch("dsh_modules.web_tools.urllib.request.urlopen", side_effect=OSError("offline")):
            self.assertEqual(perform_platform_web_search("test"), "")

    def test_search_context_enrichment_fetches_ranked_pages_in_parallel(self):
        context = (
            "[Community](https://github.com/topics/deepseek-harness-plugin)\nTopic\n"
            "[Official](https://github.com/deepseek-ai/deepseek-harness)\nRepo\n"
            "[Awesome](https://github.com/example/awesome-deepseek-harness-plugins)\nList"
        )
        with patch("dsh_modules.web_tools.fetch_page", side_effect=lambda url, *_args: f"CONTENT {url}") as fetch:
            enriched = enrich_search_context_with_pages(context, max_pages=2)
        self.assertIn("高价值页面正文抓取", enriched)
        self.assertIn("CONTENT https://github.com/deepseek-ai/deepseek-harness", enriched)
        self.assertIn("CONTENT https://github.com/example/awesome-deepseek-harness-plugins", enriched)
        self.assertEqual(fetch.call_count, 2)

    def test_search_evidence_fallback_only_returns_retrieved_links(self):
        context = (
            "[Official repo](https://github.com/deepseek-ai/deepseek-harness)\n"
            "Official repository\n\n"
            "[Releases](https://github.com/deepseek-ai/deepseek-harness/releases)\n"
            "Release notes"
        )
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            _emit_search_evidence_fallback("latest plugins", context, [], None, policy)
        final_text = emit.call_args.args[0]
        self.assertIn("github.com/deepseek-ai/deepseek-harness", final_text)
        self.assertIn("github.com/deepseek-ai/deepseek-harness/releases", final_text)
        self.assertIn("[官方]", final_text)
        self.assertIn("不包含模型记忆补写", final_text)

    def test_direct_evidence_adds_canonical_releases_link_for_official_repo(self):
        context = "[Official repo](https://github.com/deepseek-ai/deepseek-harness)\nOfficial repository"
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            _emit_search_evidence_fallback("latest plugins", context, [], None, policy, model_failed=False)
        final_text = emit.call_args.args[0]
        self.assertIn("https://github.com/deepseek-ai/deepseek-harness/releases", final_text)
        self.assertIn("官方版本与发布记录", final_text)


    def test_direct_evidence_prioritizes_official_repo_and_releases(self):
        context = (
            "[Community](https://github.com/topics/deepseek-harness)\nCommunity list\n\n"
            "[Releases](https://github.com/deepseek-ai/deepseek-harness/releases)\nRelease notes\n\n"
            "[Official repo](https://github.com/deepseek-ai/deepseek-harness)\nOfficial repository"
        )
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            _emit_search_evidence_fallback("latest plugins", context, [], None, policy, model_failed=False)
        final_text = emit.call_args.args[0]
        self.assertLess(final_text.index("Official repo"), final_text.index("Releases"))
        self.assertLess(final_text.index("Releases"), final_text.index("Community"))
        self.assertNotIn("连接中断", final_text)

    def test_search_evidence_fallback_general_query(self):
        context = (
            "[Python Docs](https://docs.python.org/3/whatsnew/3.13.html)\nWhat's new in Python 3.13\n\n"
            "[Blog Post](https://medium.com/@user/python-features)\nBlog post overview"
        )
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            _emit_search_evidence_fallback("python 3.13 features", context, [], None, policy, model_failed=True)
        final_text = emit.call_args.args[0]
        self.assertIn("权威来源", final_text)
        self.assertIn("Python Docs", final_text)
        self.assertNotIn("DeepSeek Harness Releases", final_text)

    def test_search_evidence_fallback_preserves_plain_text_context(self):
        context = "【微博实时热搜榜最新排行】:\n1. 热搜词条一 (热度值: 1000)\n2. 热搜词条二 (热度值: 800)"
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            _emit_search_evidence_fallback("查看今天微博的热点", context, [], None, policy, model_failed=True)
        final_text = emit.call_args.args[0]
        self.assertIn("【微博实时热搜榜最新排行】", final_text)
        self.assertIn("热搜词条一", final_text)
        self.assertNotIn("未能提取可引用链接", final_text)
        self.assertIn("请以各平台实时来源页面为准", final_text)

    def test_emit_tool_result_recovery_weather(self):
        messages = [
            {"role": "user", "content": "查看上海的天气"},
            {"role": "assistant", "content": "正在查询天气"},
            {
                "role": "tool",
                "name": "weather",
                "content": "【上海 实时权威气象与多日预报】\n当前气温: 24°C，晴，湿度: 60%\n未来三天天气预报良好。"
            }
        ]
        policy = RuntimePolicy()
        with patch("dsh_modules.runner.TelemetryStats.emit_final_output") as emit:
            recovered = _emit_tool_result_recovery(messages, "查看上海的天气", [], None, policy)
        self.assertTrue(recovered)
        final_text = emit.call_args.args[0]
        self.assertIn("实时天气与气象预报", final_text)
        self.assertIn("当前气温: 24°C", final_text)
        self.assertIn("上游大模型在整理排版阶段连接中断", final_text)

    def test_city_pinyin_mapping(self):
        self.assertEqual(CITY_PINYIN.get("上海"), "Shanghai")
        self.assertEqual(CITY_PINYIN.get("北京"), "Beijing")
        self.assertEqual(CITY_PINYIN.get("广州"), "Guangzhou")

    def test_parse_tool_calls_json(self):
        raw = '下面是调用：<tool_call>{"name": "weather", "arguments": {"city": "上海"}}</tool_call>'
        calls = parse_tool_calls(raw)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["name"], "weather")
        self.assertEqual(calls[0]["params"].get("city"), "上海")

    def test_parse_tool_calls_bare_json(self):
        raw = '好的，我来执行：\n{"name": "fetch_page", "parameters": {"url": "https://example.com"}}\n'
        calls = parse_tool_calls(raw)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["name"], "fetch_page")
        self.assertEqual(calls[0]["params"].get("url"), "https://example.com")

    def test_parse_tool_calls_dsml_double_pipe(self):
        raw = (
            '<｜｜DSML｜｜ calls> '
            '<｜｜DSML｜｜ invoke name="web_search"> '
            '<｜｜DSML｜｜ parameter name="arguments" string="false">{"query": "2026年AI人工智能最新发展 大模型 进展"}</｜｜DSML｜｜ parameter> '
            '</｜｜DSML｜｜ invoke> '
            '<｜｜DSML｜｜ invoke name="web_search"> '
            '<｜｜DSML｜｜ parameter name="arguments" string="false">{"query": "AI industry latest developments September 2026 frontier models"}</｜｜DSML｜｜ parameter> '
            '</｜｜DSML｜｜ invoke> '
            '</｜｜DSML｜｜ calls>'
        )
        calls = parse_tool_calls(raw)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["name"], "web_search")
        self.assertEqual(calls[0]["params"].get("query"), "2026年AI人工智能最新发展 大模型 进展")
        self.assertEqual(calls[1]["name"], "web_search")
        self.assertEqual(calls[1]["params"].get("query"), "AI industry latest developments September 2026 frontier models")

    def test_clean_output(self):
        raw = (
            "这是回答正文。\n"
            "<tool_call>{\"name\": \"weather\", \"arguments\": {\"city\": \"上海\"}}</tool_call>\n"
            "```json\n```\n"
            "这是回答结论。"
        )
        cleaned = clean_output(raw)
        self.assertNotIn("<tool_call>", cleaned)
        self.assertIn("这是回答正文。", cleaned)
        self.assertIn("这是回答结论。", cleaned)

    def test_clean_output_dsml(self):
        raw = (
            '<｜｜DSML｜｜ calls> '
            '<｜｜DSML｜｜ invoke name="web_search"> '
            '<｜｜DSML｜｜ parameter name="arguments" string="false">{"query": "2026年AI人工智能最新发展 大模型 进展"}</｜｜DSML｜｜ parameter> '
            '</｜｜DSML｜｜ invoke> '
            '</｜｜DSML｜｜ calls>'
        )
        cleaned = clean_output(raw)
        self.assertEqual(cleaned, "")

    def test_parse_tool_calls_xml(self):
        # 验证各类 XML 格式工具调用的提取与参数映射
        raw_self_closing = '<read_skill skill_name="web-prototype"/>'
        calls1 = parse_tool_calls(raw_self_closing)
        self.assertEqual(len(calls1), 1)
        self.assertEqual(calls1[0]["name"], "read_skill")
        self.assertEqual(calls1[0]["params"].get("skill_name"), "web-prototype")

        raw_bash_attr = '<bash cmd="ls -la /workspace"/>'
        calls2 = parse_tool_calls(raw_bash_attr)
        self.assertEqual(len(calls2), 1)
        self.assertEqual(calls2[0]["name"], "bash")
        self.assertEqual(calls2[0]["params"].get("cmd"), "ls -la /workspace")

        raw_paired = '<read_skill>pdf</read_skill>'
        calls3 = parse_tool_calls(raw_paired)
        self.assertEqual(len(calls3), 1)
        self.assertEqual(calls3[0]["name"], "read_skill")
        self.assertEqual(calls3[0]["params"].get("skill_name"), "pdf")

        raw_nested = '<invoke name="bash"><parameter name="cmd">pwd</parameter></invoke>'
        calls4 = parse_tool_calls(raw_nested)
        self.assertEqual(len(calls4), 1)
        self.assertEqual(calls4[0]["name"], "bash")
        self.assertEqual(calls4[0]["params"].get("cmd"), "pwd")

    def test_clean_output_xml(self):
        raw = '正在准备执行：<read_skill skill_name="web-prototype"/> 完成。'
        cleaned = clean_output(raw)
        self.assertNotIn('<read_skill', cleaned)
        self.assertIn('正在准备执行：', cleaned)
        self.assertIn('完成。', cleaned)

    def test_execute_tool_fallback(self):
        res = execute_tool("unknown_test_tool", {"foo": "bar"})
        self.assertIn("未识别工具名称", res)

    def test_is_promising_action(self):
        # 常见行动口头承诺/待继续探索垫话（漏掉 tool_call 标签）
        self.assertTrue(is_promising_action("微博页面需要登录，我换用更精确的关键词组合来搜索这个热搜话题的具体内容。"))
        self.assertTrue(is_promising_action("我换用更精确的关键词组合来搜索这个热搜话题的具体内容。"))
        self.assertTrue(is_promising_action("页面需要登录，我换用其他关键词重新搜索。"))
        self.assertTrue(is_promising_action("好的，我来查一下。"))
        self.assertTrue(is_promising_action("接下来我搜索一下10天不吃糖的具体健康影响。"))

        # 真正已完成的最终内容或普通回答
        self.assertFalse(is_promising_action("10天不吃糖身体的变化主要体现在血糖稳定、食欲减弱以及精神状态的改善。"))
        self.assertFalse(is_promising_action("处理完成"))
        self.assertFalse(is_promising_action(""))

    def test_parse_tool_calls_image_gen(self):
        raw = '<tool_call>{"name": "image_gen", "arguments": {"prompt": "cyberpunk neon cat", "aspect_ratio": "16:9"}}</tool_call>'
        calls = parse_tool_calls(raw)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["name"], "image_gen")
        self.assertEqual(calls[0]["params"].get("prompt"), "cyberpunk neon cat")
        self.assertEqual(calls[0]["params"].get("aspect_ratio"), "16:9")

    def test_sandbox_tools_schema_completeness(self):
        """AC-1: 验证 SANDBOX_TOOLS 包含完整工具集及受控 Markdown/JSON 写入能力"""
        tool_names = [t["function"]["name"] for t in SANDBOX_TOOLS]
        self.assertGreaterEqual(len(tool_names), 28)
        expected_tools = (
            "plan_spreadsheet_update", "execute_spreadsheet_update", "get_spreadsheet_update_status",
            "inspect_spreadsheet_structure", "analyze_spreadsheet", "report_informational_spreadsheet",
            "compare_spreadsheet_columns", "vision_inspect", "image_gen", "patch_file", "weather",
            "web_search", "fetch_page", "read_file", "bash", "scan_knowledge", "read_skill",
            "send_file", "create_reminders", "update_reminder", "delete_reminder", "write_markdown",
            "render_pdf", "inspect_pdf_page", "render_docx", "write_json",
        )
        for name in expected_tools:
            self.assertIn(name, tool_names)

        # 检查 read_file 是否支持 start_line 与 end_line 切片
        rf_tool = next(t for t in SANDBOX_TOOLS if t["function"]["name"] == "read_file")
        self.assertIn("start_line", rf_tool["function"]["parameters"]["properties"])
        self.assertIn("end_line", rf_tool["function"]["parameters"]["properties"])

        # 检查 vision_inspect 结构
        vi_tool = next(t for t in SANDBOX_TOOLS if t["function"]["name"] == "vision_inspect")
        self.assertIn("file_path", vi_tool["function"]["parameters"]["properties"])
        self.assertEqual(vi_tool["function"]["parameters"]["required"], ["file_path"])

        # 检查 image_gen 结构
        ig_tool = next(t for t in SANDBOX_TOOLS if t["function"]["name"] == "image_gen")
        self.assertIn("prompt", ig_tool["function"]["parameters"]["properties"])
        self.assertEqual(ig_tool["function"]["parameters"]["required"], ["prompt"])

    def test_fetch_page_ssrf_blocking(self):
        """验证 fetch_page 与 is_safe_web_url 针对私网 IP、元数据地址与内网域名的拦截"""
        # 回环地址
        res_loopback = fetch_page("http://127.0.0.1:8080")
        self.assertIn("【安全拦截】", res_loopback)

        # 云元数据地址 (AWS/GCP/Alibaba/Azure)
        res_metadata = fetch_page("http://169.254.169.254/latest/meta-data/")
        self.assertIn("【安全拦截】", res_metadata)

        # localhost 保留域名
        res_localhost = fetch_page("http://localhost:3000")
        self.assertIn("【安全拦截】", res_localhost)

        # is_safe_web_url 单元校验
        safe, _ = is_safe_web_url("http://10.0.0.1/admin")
        self.assertFalse(safe)
        safe, _ = is_safe_web_url("http://172.18.0.2/health")
        self.assertFalse(safe)
        safe, _ = is_safe_web_url("http://192.168.1.1/")
        self.assertFalse(safe)
        safe, _ = is_safe_web_url("http://ops-session-broker:3002/user-sandboxes")
        self.assertFalse(safe)

    def test_runtime_policy_defaults_and_overrides(self):
        """AC-3: 验证 RuntimePolicy 默认策略配置与环境变量覆盖机制"""
        import os
        policy = RuntimePolicy()
        self.assertEqual(policy.max_rounds, 3)
        self.assertEqual(policy.max_history_chars, 16000)
        self.assertEqual(policy.max_tool_result_chars, 24000)
        self.assertEqual(policy.max_active_loop_chars, 80000)

        # 动态轮数测试
        self.assertEqual(policy.determine_max_rounds("今天天气如何"), 2)
        self.assertEqual(policy.determine_max_rounds("普通任务"), 3)
        self.assertEqual(policy.determine_max_rounds("复杂原型设计", is_design_or_ppt=True), 4)
        self.assertEqual(policy.determine_max_rounds("查询上海一周的天气，并且生成一页的pdf", is_office=True), 5)
        self.assertEqual(policy.determine_max_rounds("查询上海一周的天气，并且生成一页的pdf"), 5)

        # 环境变量重载测试
        os.environ["DSH_MAX_ROUNDS"] = "5"
        os.environ["DSH_MAX_HISTORY_CHARS"] = "8000"
        try:
            custom_policy = RuntimePolicy.from_env()
            self.assertEqual(custom_policy.max_rounds, 5)
            self.assertEqual(custom_policy.max_history_chars, 8000)
        finally:
            del os.environ["DSH_MAX_ROUNDS"]
            del os.environ["DSH_MAX_HISTORY_CHARS"]

    def test_context_budget_sliding_window(self):
        """AC-3: 验证 ContextBudget 历史滑动窗口裁剪与截断安全保护"""
        # 工具输出超长截断测试
        long_result = "x" * 5000
        clipped = ContextBudget.clip_tool_result(long_result, max_chars=3000)
        self.assertTrue(len(clipped) < 3200)
        self.assertIn("自动截断", clipped)

        # 历史滑动窗口裁剪测试
        history = [
            {"role": "user", "content": "第一轮提问 " + "A" * 1500},
            {"role": "assistant", "content": "第一轮回答 " + "B" * 1500},
            {"role": "user", "content": "第二轮提问 " + "C" * 800},
            {"role": "assistant", "content": "第二轮回答 " + "D" * 800},
        ]
        budgeted, dropped_count = ContextBudget.budget_history(history, max_total_chars=2000, max_item_chars=1000)
        self.assertTrue(dropped_count > 0)
        # 应保留最近的轮次
        self.assertTrue(any("第二轮回答" in h["content"] for h in budgeted))
        self.assertFalse(any("第一轮提问" in h["content"] for h in budgeted))

    def test_prompt_builder_clean_system_prompt(self):
        """AC-1 & AC-5: 验证 PromptBuilder 产出纯净 System Prompt，绝无手写 XML 工具格式"""
        sys_prompt = build_system_prompt("/test/workspace", "/test/knowledge")
        self.assertIn("/test/workspace", sys_prompt)
        self.assertIn("/test/knowledge", sys_prompt)
        # 绝无手写工具调用标签诱导
        self.assertNotIn("<tool_call>", sys_prompt)
        self.assertNotIn("```json", sys_prompt)
        self.assertNotIn("<tool_calls>", sys_prompt)

        user_turn = build_user_turn(
            prompt="帮我分析代码",
            session_files=["main.py"],
            timestamp_str="2026年09月19日 15:00:00 星期六 (Asia/Shanghai)"
        )
        self.assertIn("[User Request]:\n帮我分析代码", user_turn)
        self.assertIn("main.py", user_turn)
        self.assertTrue(user_turn.strip().endswith("(Asia/Shanghai)"))

    def test_telemetry_stats_recording(self):
        """AC-2: 验证 TelemetryStats 遥测指标收集与序列化"""
        telemetry = TelemetryStats()
        telemetry.record_llm_response({
            "total_ms": 500,
            "ttft_ms": 120,
            "usage": {"prompt_tokens": 100, "completion_tokens": 50},
            "finish_reason": "stop"
        }, is_first_round=True)
        telemetry.record_tool_call()

        metrics_json = telemetry.to_metrics_json()
        import json
        data = json.loads(metrics_json)
        self.assertEqual(data["ttftMs"], 120)
        self.assertEqual(data["durationMs"], 500.0)
        self.assertEqual(data["toolCallsCount"], 1)
        self.assertEqual(data["tokens"]["prompt_tokens"], 100)

    def test_agent_loop_mocked_execution(self):
        """AC-2: 验证 agent_loop 处理工具调用以及最终回答组装"""
        from unittest.mock import patch

        messages = [
            {"role": "system", "content": "You are dsh"},
            {"role": "user", "content": "查一下上海天气"}
        ]
        policy = RuntimePolicy()

        # 模拟第 1 轮返回 tool_calls，第 2 轮返回最终总结
        mock_responses = [
            {
                "content": "正在为您查询上海天气",
                "tool_calls": [
                    {
                        "id": "call_123",
                        "type": "function",
                        "function": {
                            "name": "weather",
                            "arguments": '{"city": "上海"}'
                        }
                    }
                ],
                "total_ms": 300,
                "ttft_ms": 100,
                "usage": {"prompt_tokens": 50, "completion_tokens": 20},
                "finish_reason": "tool_calls"
            },
            {
                "content": "上海今天多云转晴，气温适宜。",
                "tool_calls": [],
                "total_ms": 250,
                "ttft_ms": 80,
                "usage": {"prompt_tokens": 80, "completion_tokens": 30},
                "finish_reason": "stop"
            }
        ]

        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=mock_responses):
            result = run_agent_loop(messages, "deepseek-chat", policy, max_rounds=3)

            self.assertEqual(result.final_text, "上海今天多云转晴，气温适宜。")
            self.assertEqual(result.telemetry.tool_invocations, 1)
            # 确认 messages 中记录了 assistant tool_calls 与 tool 回传
            self.assertTrue(any(m.get("role") == "tool" and m.get("tool_call_id") == "call_123" for m in result.messages))

    def test_context_budget_atomic_tool_pairing(self):
        """验证含有 tool_calls 的 assistant 消息与对应 tool 回包成组保留或成组丢弃"""
        history = [
            {"role": "user", "content": "查天气"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "weather", "arguments": "{}"}}]
            },
            {"role": "tool", "tool_call_id": "c1", "content": "晴天25度"},
            {"role": "assistant", "content": "今天晴天25度"},
            {"role": "user", "content": "明天呢"}
        ]
        # 足够容纳所有消息
        budgeted, dropped = ContextBudget.budget_history(history, max_total_chars=1000)
        self.assertEqual(dropped, 0)
        self.assertEqual(len(budgeted), 5)

        # 预算只够保留最后两条 (明天呢 + 今天晴天25度)
        budgeted_small, dropped_small = ContextBudget.budget_history(history, max_total_chars=20)
        # 应成组丢弃前面的 user+assistant+tool，绝不留单丁 tool 或单丁 assistant(tool_calls)
        has_tool = any(m.get("role") == "tool" for m in budgeted_small)
        has_tool_call = any(m.get("role") == "assistant" and m.get("tool_calls") for m in budgeted_small)
        self.assertEqual(has_tool, has_tool_call)

    def test_context_budget_contiguous_break(self):
        """验证预算不足时立即 break，杜绝跨越非连续丢弃导致的语义断层"""
        history = [
            {"role": "user", "content": "早期短消息"},
            {"role": "assistant", "content": "中间非常非常非常非常非常非常非常非常非常长的一段回复" * 20},
            {"role": "user", "content": "最新短提问"}
        ]
        # 限制预算为 100 字符，即使“早期短消息”可以塞入，也绝不能跳过中间长消息单独保留
        budgeted, dropped = ContextBudget.budget_history(history, max_total_chars=100)
        self.assertEqual(len(budgeted), 1)
        self.assertEqual(budgeted[0]["content"], "最新短提问")
        self.assertEqual(dropped, 2)

    def test_telemetry_token_accumulation(self):
        """验证 TelemetryStats 在多轮中对 token 进行累加而非覆盖"""
        stats = TelemetryStats()
        stats.record_llm_response({
            "total_ms": 200,
            "ttft_ms": 100,
            "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}
        }, is_first_round=True)
        stats.record_llm_response({
            "total_ms": 300,
            "ttft_ms": 80,
            "usage": {"prompt_tokens": 120, "completion_tokens": 60, "total_tokens": 180}
        }, is_first_round=False)

        self.assertEqual(stats.tokens["prompt_tokens"], 220)
        self.assertEqual(stats.tokens["completion_tokens"], 110)
        self.assertEqual(stats.tokens["total_tokens"], 330)
        self.assertEqual(stats.ttft_ms, 100)
        self.assertEqual(stats.total_ms, 500)

        stats.set_wall_clock_duration(850.5)
        metrics = stats.to_metrics_json()
        self.assertIn('"durationMs": 850.5', metrics)
        self.assertIn('"llmDurationMs": 500.0', metrics)

    def test_prompt_builder_model_identity(self):
        """验证模型身份去硬编码，支持动态传入真实模型架构"""
        # 默认不传模型名
        prompt_default = build_system_prompt("/workspace", "/knowledge")
        self.assertNotIn("You are DeepSeek Harness", prompt_default)
        self.assertIn("intelligent AI assistant", prompt_default)

        # 传入具体的平台模型名（例如 qwen36-35b-a3b）
        prompt_qwen = build_system_prompt("/workspace", "/knowledge", model_name="qwen36-35b-a3b")
        self.assertIn("qwen36-35b-a3b", prompt_qwen)
        self.assertIn("never falsely claim to be DeepSeek", prompt_qwen)

    def test_sanitize_preview(self):
        """验证日志脱敏函数安全遮盖 API 密钥与敏感参数"""
        raw = "cmd: curl -H 'Authorization: Bearer sk-ant-api03-abcdef123456789' password=mysecretpassword123"
        sanitized = sanitize_preview(raw, max_chars=120)
        self.assertNotIn("sk-ant-api03-abcdef123456789", sanitized)
        self.assertNotIn("mysecretpassword123", sanitized)
        self.assertIn("****", sanitized)

    def test_prompt_builder_model_display_name_and_uuid(self):
        """验证传递 model_display_name 与 UUID 时生成真实的模型身份描述"""
        prompt_with_display = build_system_prompt(
            "/workspace", "/knowledge",
            model_name="d13e0d30-b30f-48db-876a-3507d727a3c3",
            model_display_name="qwen36-35b-a3b"
        )
        self.assertIn("qwen36-35b-a3b", prompt_with_display)
        self.assertNotIn("Your underlying model runtime is d13e0d30", prompt_with_display)

        prompt_uuid_only = build_system_prompt(
            "/workspace", "/knowledge",
            model_name="d13e0d30-b30f-48db-876a-3507d727a3c3"
        )
        self.assertIn("endpoint binding: d13e0d30-b30f-48db-876a-3507d727a3c3", prompt_uuid_only)
        self.assertNotIn("Your underlying model architecture is d13e0d30", prompt_uuid_only)

    def test_monotonic_deadline_timeout(self):
        """验证任务总截止时间硬限制：当 deadline 超时时立即抛出 TimeoutError"""
        past_deadline = time.monotonic() - 1.0
        with self.assertRaises(TimeoutError):
            call_model_proxy([{"role": "user", "content": "hi"}], deadline=past_deadline)

    def test_tool_calls_accounted_in_context_budget(self):
        """验证 assistant 消息中 tool_calls 的参数大小被正确计入 block_chars 预算"""
        huge_args = "x" * 2000
        history = [
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "run_code", "arguments": json.dumps({"code": huge_args})}
                    }
                ]
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "ok"}
        ]
        budgeted, dropped = ContextBudget.budget_history(history, max_total_chars=1000, max_item_chars=3000)
        self.assertEqual(len(budgeted), 0)
        self.assertEqual(dropped, 2)

    def test_agent_loop_telemetry_records_all_calls(self):
        """验证 agent_loop 中各种分支（文件发送补答、强制总结）都会被计入遥测"""
        policy = RuntimePolicy(max_rounds=3, single_request_timeout=10, total_task_timeout=30)
        mock_res_tool = {
            "content": "",
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "send_file", "arguments": '{"path": "a.txt"}'}}],
            "usage": {"total_tokens": 50},
            "total_ms": 100,
            "ttft_ms": 50
        }
        mock_res_final = {
            "content": "文件已发送给您",
            "tool_calls": [],
            "usage": {"total_tokens": 30},
            "total_ms": 150,
            "ttft_ms": 40
        }
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=[mock_res_tool, mock_res_final]):
            with patch("dsh_modules.agent_loop.execute_tool", return_value="<<<DSH_OUTBOUND_FILE:a.txt>>>"):
                res = run_agent_loop([{"role": "user", "content": "发我文件"}], "default", policy, max_rounds=2)
                self.assertEqual(res.telemetry.llm_invocations, 2)
                self.assertEqual(res.telemetry.tokens["total_tokens"], 80)

    def test_realtime_delta_streaming(self):
        """验证 call_model_proxy 流式接收时实时向 stdout 刷新 <<<DSH_DELTA:...>>>"""
        import io
        fake_sse_lines = [
            b'data: {"choices": [{"delta": {"content": "\xe4\xbd\xa0\xe5\xa5\xbd"}}]}\n',
            b'data: {"choices": [{"delta": {"content": "\xe4\xb8\x96\xe7\x95\x8c"}}]}\n',
            b'data: [DONE]\n'
        ]
        class MockResponse:
            def __enter__(self):
                return iter(fake_sse_lines)
            def __exit__(self, *args):
                pass

        captured_stdout = io.StringIO()
        with patch("urllib.request.urlopen", return_value=MockResponse()):
            with patch("sys.stdout", captured_stdout):
                res = call_model_proxy([{"role": "user", "content": "hi"}])
                self.assertEqual(res["content"], "你好世界")
                output = captured_stdout.getvalue()
                self.assertIn('<<<DSH_DELTA:"你好">>>', output)
                self.assertIn('<<<DSH_DELTA:"世界">>>', output)

    def test_tool_calling_round_suppresses_delta_streaming(self):
        """验证工具调用轮次不会泄漏草稿；DELTA_RESET 统一由 agent loop 发出"""
        import io
        captured_payload = {}
        chunk_data = {
            "choices": [{
                "delta": {
                    "content": "我需要使用 bash 工具：\ncat > /workspace/index.html << 'EOF'\n",
                    "tool_calls": [{
                        "index": 0,
                        "function": {"name": "bash", "arguments": '{"cmd": "ls"}'}
                    }]
                }
            }]
        }
        fake_sse_lines = [
            f"data: {json.dumps(chunk_data)}\n".encode("utf-8"),
            b"data: [DONE]\n"
        ]
        class MockResponse:
            def __enter__(self):
                return iter(fake_sse_lines)
            def __exit__(self, *args):
                pass

        captured_stdout = io.StringIO()
        def fake_urlopen(request, **_kwargs):
            captured_payload.update(json.loads(request.data.decode("utf-8")))
            return MockResponse()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            with patch("sys.stdout", captured_stdout):
                res = call_model_proxy(
                    [{"role": "user", "content": "生成游戏"}],
                    tools=[{"type": "function", "function": {"name": "bash"}}]
                )
                output = captured_stdout.getvalue()
                self.assertEqual(len(res["tool_calls"]), 1)
                self.assertEqual(res["tool_calls"][0]["function"]["name"], "bash")
                # 严禁向 stdout 泄漏内部垫话和 cat > 脚本
                self.assertNotIn('<<<DSH_DELTA:"我需要使用 bash 工具', output)
                self.assertNotIn('cat > /workspace/index.html', output)
                # 避免模型层与 agent loop 重复发送 reset
                self.assertNotIn('<<<DSH_DELTA_RESET>>>', output)
                self.assertEqual(captured_payload.get("stream_visibility"), "internal")

    def test_search_grounded_synthesis_requests_longer_proxy_window(self):
        fake_sse_lines = [b'data: {"choices": [{"delta": {"content": "ok"}}]}\n', b'data: [DONE]\n']
        captured_payload = {}

        class MockResponse:
            def __enter__(self):
                return iter(fake_sse_lines)
            def __exit__(self, *args):
                pass

        def fake_urlopen(request, **_kwargs):
            captured_payload.update(json.loads(request.data.decode("utf-8")))
            return MockResponse()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            call_model_proxy([
                {"role": "user", "content": "[Live Retrieved Information]:\n[Repo](https://github.com/example/repo)"}
            ])

        self.assertEqual(captured_payload.get("request_context"), "web_search_synthesis")


    def test_execute_tool_deadline(self):
        """验证 execute_tool 在截止时间已过时抛出 TimeoutError"""
        past_deadline = time.monotonic() - 1.0
        with self.assertRaises(TimeoutError):
            execute_tool("bash", {"command": "ls"}, deadline=past_deadline)

    def test_agent_loop_deadline_raises_timeout(self):
        """验证 agent_loop 在截止时间已过时不吞没超时异常，不伪造成功返回"""
        policy = RuntimePolicy(max_rounds=3, single_request_timeout=10, total_task_timeout=30)
        past_deadline = time.monotonic() - 1.0
        with self.assertRaises(TimeoutError):
            run_agent_loop([{"role": "user", "content": "hi"}], "default", policy, max_rounds=2, deadline=past_deadline)

    def test_agent_loop_dead_loop_interception(self):
        """验证 agent_loop 检测到完全相同的工具调用反复执行时触发死循环拦截"""
        policy = RuntimePolicy(max_rounds=5, single_request_timeout=10, total_task_timeout=30)
        mock_tool_step = {
            "content": "",
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "read_skill", "arguments": '{"skill_name": "ppt"}'}}],
            "usage": {"total_tokens": 10},
            "total_ms": 50,
            "ttft_ms": 20
        }
        mock_final_step = {
            "content": "检测到重复调用后总结",
            "tool_calls": [],
            "usage": {"total_tokens": 10},
            "total_ms": 50,
            "ttft_ms": 20
        }
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=[mock_tool_step, mock_tool_step, mock_final_step]):
            with patch("dsh_modules.agent_loop.execute_tool", return_value="skill content") as mock_exec:
                res = run_agent_loop([{"role": "user", "content": "做ppt"}], "default", policy, max_rounds=5)
                # 第一次调用正常执行 execute_tool，第二次被拦截，不再调用 execute_tool
                self.assertEqual(mock_exec.call_count, 1)
                # messages 中应该收到死循环拦截提示
                has_warning = any("已调用过且参数完全一致" in m.get("content", "") for m in res.messages if m.get("role") == "tool")
                self.assertTrue(has_warning)

    def test_agent_loop_dynamic_round_extension(self):
        """验证 agent_loop 当断言守卫触发时能动态扩充轮次，而非被 python for-in-range 不变性提前终止"""
        policy = RuntimePolicy(max_rounds=1, single_request_timeout=10, total_task_timeout=30)
        # Round 0: claims to generate report.pdf but no physical file exists and no tool called
        mock_step_claim = {
            "content": "已为您生成并输出了 《report.pdf》，请查收。",
            "tool_calls": [],
            "usage": {"total_tokens": 10},
            "total_ms": 50,
            "ttft_ms": 20
        }
        # Round 1: Model was nudged by assertion guard and calls bash
        mock_step_tool = {
            "content": "",
            "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "bash", "arguments": '{"cmd": "touch /workspace/report.pdf"}'}}],
            "usage": {"total_tokens": 10},
            "total_ms": 50,
            "ttft_ms": 20
        }
        # Round 2: Model finishes
        mock_step_final = {
            "content": "任务已顺利完成，分析结果已就绪。",
            "tool_calls": [],
            "usage": {"total_tokens": 10},
            "total_ms": 50,
            "ttft_ms": 20
        }
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=[mock_step_claim, mock_step_tool, mock_step_final]) as mock_call:
            with patch("dsh_modules.agent_loop.execute_tool", return_value="created") as mock_exec:
                res = run_agent_loop(
                    [{"role": "user", "content": "生成一份报告"}],
                    "default",
                    policy,
                    max_rounds=1, # Initial max_rounds is 1!
                    is_generate_intent=True
                )
                # It should have dynamically extended and executed more than 1 call
                self.assertGreaterEqual(mock_call.call_count, 2)
                # Verify guard prompt was injected into messages
                has_guard = any("【系统产物物理断言拦截】" in str(m.get("content", "")) for m in res.messages)
                self.assertTrue(has_guard)

    def test_network_tool_weather_deadline_enforcement(self):
        """验证网络工具 (weather) 在总 deadline 超时时抛出 TimeoutError，杜绝吞没超时或返回伪成功"""
        def slow_urlopen(*args, **kwargs):
            time.sleep(0.05)
            class MockResp:
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    pass
                def read(self):
                    return json.dumps({
                        "weather": [],
                        "current_condition": [{"temp_C": "20", "FeelsLikeC": "20", "humidity": "50", "windspeedKmph": "10", "weatherDesc": [{"value": "晴"}]}]
                    }).encode("utf-8")
            return MockResp()

        deadline = time.monotonic() + 0.010  # 10ms deadline
        with patch("urllib.request.urlopen", side_effect=slow_urlopen):
            with self.assertRaises(TimeoutError):
                execute_tool("weather", {"city": "上海"}, deadline=deadline)

    def test_network_tool_search_deadline_enforcement(self):
        """验证 web_search 在超时时不返回空字符串或伪造结果，而是抛出 TimeoutError"""
        def slow_urlopen(*args, **kwargs):
            time.sleep(0.05)
            class MockResp:
                def __enter__(self):
                    return self
                def __exit__(self, *a):
                    pass
                def read(self):
                    return b"<html><body>test</body></html>"
            return MockResp()

        deadline = time.monotonic() + 0.010
        with patch("urllib.request.urlopen", side_effect=slow_urlopen):
            with self.assertRaises(TimeoutError):
                perform_web_search("天气", deadline=deadline)

    def test_image_gen_no_hardcoded_model_identity(self):
        """验证生图降级提示中去除了硬编码的 Gemini 身份，使用中立能力提示"""
        with patch("pathlib.Path.exists", return_value=False):
            out = execute_tool("image_gen", {"prompt": "绘制一幅画"})
            self.assertNotIn("Gemini", out)
            self.assertIn("多模态视觉理解能力", out)

    def test_resolve_model_display_name_from_proxy(self):
        """验证传递 UUID 时能从模型代理中动态解析出友好模型名称"""
        from dsh_modules.runner import resolve_model_display_name
        # 1. 显式给出名称时不发起请求
        self.assertEqual(resolve_model_display_name("uuid-1234", "qwen-35b"), "qwen-35b")

        # 2. 模拟从 /models 端点获取模型列表
        mock_payload = json.dumps({
            "object": "list",
            "data": [
                {"id": "d13e0d30-87b9-4e87-b96a-d8b1b3cf78af", "name": "qwen36-35b-a3b"}
            ]
        }).encode("utf-8")

        class MockResp:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self): return mock_payload

        with patch("urllib.request.urlopen", return_value=MockResp()):
            resolved = resolve_model_display_name("d13e0d30-87b9-4e87-b96a-d8b1b3cf78af", None)
            self.assertEqual(resolved, "qwen36-35b-a3b")

    def test_bash_structured_failure_and_self_healing(self):
        """验证 bash 执行失败时返回结构化退出码、STDERR 与自愈提示"""
        # 1. 模拟缺失模块错误
        res_pkg = execute_tool("bash", {"cmd": "python3 -c 'import non_existent_pkg_xyz'"})
        self.assertIn("命令执行失败，退出码 1", res_pkg)
        self.assertIn("STDERR:", res_pkg)
        self.assertIn("ModuleNotFoundError", res_pkg)
        self.assertIn("系统自愈提示", res_pkg)
        self.assertTrue("pip install" in res_pkg or "安装依赖" in res_pkg)

        # 2. 模拟文件不存在错误
        res_fnf = execute_tool("bash", {"cmd": "cat nonexistent_file_98765.txt"})
        self.assertIn("命令执行失败，退出码 1", res_fnf)
        self.assertIn("系统自愈提示", res_fnf)
        self.assertIn("ls -la", res_fnf)

        # 3. 模拟语法错误
        res_syn = execute_tool("bash", {"cmd": "python3 -c 'def broken(:'"})
        self.assertIn("命令执行失败", res_syn)
        self.assertIn("SyntaxError", res_syn)
        self.assertIn("语法错误", res_syn)

    def test_read_workspace_file_line_slicing(self):
        """验证 read_file 支持按行切片读取大文件并附带行号标记"""
        with tempfile.TemporaryDirectory() as tmpdir:
            test_file = Path(tmpdir) / "sample_multiline.txt"
            lines = [f"This is line {i}" for i in range(1, 51)]
            test_file.write_text("\n".join(lines), encoding="utf-8")

            res_slice = execute_tool("read_file", {
                "file_path": str(test_file),
                "start_line": 10,
                "end_line": 15
            })
            self.assertIn("第 10 至 15 行", res_slice)
            self.assertIn("共 50 行", res_slice)
            self.assertIn("L10: This is line 10", res_slice)
            self.assertIn("L15: This is line 15", res_slice)
            self.assertNotIn("L9: ", res_slice)
            self.assertNotIn("L16: ", res_slice)

    def test_read_file_safe_line_truncation_with_next_start_hint(self):
        """验证 read_file 在超出单次字符限制时不会截断行中间，且返回诚实请求范围和接力指引"""
        with tempfile.TemporaryDirectory() as tmpdir:
            test_file = Path(tmpdir) / "large_document.txt"
            # 每行 100 字符，生成 400 行 = 40,000 字符，超出 30,000 字符上限
            lines = [f"Line {i:03d} - " + ("x" * 85) for i in range(1, 401)]
            test_file.write_text("\n".join(lines), encoding="utf-8")

            res = execute_tool("read_file", {
                "file_path": str(test_file),
                "start_line": 1,
                "end_line": 400
            })
            self.assertIn("请求范围: 第 1 至 400 行", res)
            self.assertIn("实际展示: 第 1 至", res)
            self.assertIn("单次字符上限截断提醒", res)
            self.assertIn("接力读取建议", res)
            self.assertIn("start_line=", res)
            # 确认最后输出的行号是完整的，无破坏半行
            self.assertIn("L1: Line 001", res)
            self.assertNotIn("L400: ", res)

    def test_read_file_document_outline_on_unsliced_large_document(self):
        """验证无切片参数读取超长大文档时，自动提取并展示章节结构索引与接力建议"""
        with tempfile.TemporaryDirectory() as tmpdir:
            test_file = Path(tmpdir) / "paper_with_outline.md"
            doc_lines = [
                "# System Architecture Overview",
                "Abstract",
                "This paper discusses dynamic component composition.",
                "1. Introduction",
                "Background details here...",
                *["Normal body paragraph content..." * 5 for _ in range(500)],
                "2. Mathematical Formulation",
                "Formulations here...",
                *["Mathematical equations and proofs..." * 5 for _ in range(500)],
                "References"
            ]
            test_file.write_text("\n".join(doc_lines), encoding="utf-8")

            res = execute_tool("read_file", {
                "file_path": str(test_file)
            })
            self.assertIn("长文档截断提醒", res)
            self.assertIn("文档核心结构索引", res)
            self.assertIn("Introduction", res)
            self.assertIn("Mathematical Formulation", res)
            self.assertIn("接力读取建议", res)

    def test_patch_workspace_file(self):
        """验证 patch_file 工具的精准局部匹配与原子替换"""
        with tempfile.TemporaryDirectory() as tmpdir:
            test_file = Path(tmpdir) / "config.yaml"
            test_file.write_text("server:\n  host: 127.0.0.1\n  port: 8080\n", encoding="utf-8")

            # 1. 成功精准替换
            res_ok = execute_tool("patch_file", {
                "file_path": str(test_file),
                "target_text": "port: 8080",
                "replacement_text": "port: 9090"
            })
            self.assertIn("已成功精准修改落盘", res_ok)
            new_content = test_file.read_text(encoding="utf-8")
            self.assertIn("port: 9090", new_content)
            self.assertNotIn("port: 8080", new_content)

            # 2. 目标文本不存在时的自愈提示
            res_miss = execute_tool("patch_file", {
                "file_path": str(test_file),
                "target_text": "non_existent_key: 123",
                "replacement_text": "foo: bar"
            })
            self.assertIn("替换失败：在文件", res_miss)
            self.assertIn("未找到目标文本", res_miss)
            self.assertIn("read_file", res_miss)

    def test_web_search_freshness_filtering_and_schema(self):
        """验证 web_search 工具支持 freshness 参数，且参数 Schema 定义完整"""
        ws_tool = next(t for t in SANDBOX_TOOLS if t["function"]["name"] == "web_search")
        props = ws_tool["function"]["parameters"]["properties"]
        self.assertIn("freshness", props)
        self.assertEqual(props["freshness"]["enum"], ["day", "week", "month", "year"])

        # 验证 execute_tool 派发接受 freshness 参数
        res = execute_tool("web_search", {"query": "上海天气", "freshness": "day"})
        self.assertTrue(isinstance(res, str))

    def test_dsh_doctor_diagnostics(self):
        """验证 dsh doctor 环境自检诊断器能够输出完整分类的健康清单"""
        from dsh_modules.doctor import run_doctor_checks, check_python_modules, check_system_binaries
        is_healthy, checks = run_doctor_checks()
        self.assertIsInstance(is_healthy, bool)
        self.assertIsInstance(checks, list)
        self.assertGreater(len(checks), 10)

        categories = {c["category"] for c in checks}
        self.assertIn("Python 核心依赖", categories)
        self.assertIn("系统命令引擎", categories)
        self.assertIn("沙箱路径挂载", categories)
        self.assertIn("通信与网络通道", categories)

        for c in checks:
            self.assertIn(c["status"], ["PASS", "WARN", "FAIL"])
            self.assertTrue(len(c["name"]) > 0)
            self.assertTrue(len(c["detail"]) > 0)

    def test_scan_personal_knowledge_does_not_read_local_symlinks(self):
        """Personal knowledge is read by authenticated node ID, never sandbox directory traversal."""
        from dsh_modules.file_tools import scan_personal_knowledge
        with patch("dsh_modules.personal_knowledge_search._request", return_value={
                "source": "personal_workspace", "documents": [], "matchedCount": 0}), \
             patch.object(Path, "glob", side_effect=AssertionError("local scan")):
            self.assertEqual(scan_personal_knowledge(auto_match_only=True), "")

    def test_send_workspace_file_rejects_directory_and_special(self):
        """[P2] 验证交付物外发协议拒绝目录、未指定文件及特殊文件"""
        from dsh_modules.file_tools import send_workspace_file
        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_ws = Path(tmp_dir) / "workspace"
            tmp_ws.mkdir()

            sub_dir = tmp_ws / "reports_folder"
            sub_dir.mkdir()

            with patch("dsh_modules.config.WORKSPACE_DIR", str(tmp_ws)):
                # 尝试直接外发目录
                res_dir = send_workspace_file(str(sub_dir))
                self.assertIn("发送失败", res_dir)
                self.assertIn("不是普通文件", res_dir)
                self.assertNotIn("<<<DSH_OUTBOUND_FILE:", res_dir)

                # 尝试外发根工作区目录
                res_ws = send_workspace_file(str(tmp_ws))
                self.assertIn("发送失败", res_ws)
                self.assertIn("不是普通文件", res_ws)

                # 正常文件允许外发
                valid_file = tmp_ws / "report.pdf"
                valid_file.write_bytes(b"%PDF-1.4 test")
                res_file = send_workspace_file(str(valid_file))
                self.assertIn("<<<DSH_OUTBOUND_FILE:", res_file)
                self.assertIn("report.pdf", res_file)

    def test_image_gen_plugin_path_traversal_defense(self):
        """[P1] 验证生图插件严格拦截输入参考图与输出路径的越界逃逸与目录穿越"""
        plugin_path = Path(__file__).resolve().parent.parent / "plugins" / "image_gen.py"
        import importlib.util
        spec = importlib.util.spec_from_file_location("image_gen_plugin", str(plugin_path))
        ig_plugin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ig_plugin)

        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_ws = Path(tmp_dir) / "workspace"
            tmp_ws.mkdir()
            with patch.dict(os.environ, {"WORKSPACE": str(tmp_ws)}):
                with patch("dsh_modules.config.WORKSPACE_DIR", str(tmp_ws)):
                    # 1. 尝试将输出路径穿越至 /etc/cron.d 或系统目录
                    res_out_traversal = ig_plugin.generate_image({
                        "prompt": "一只可爱的猫",
                        "output_filename": "../../etc/cron.d/hack.png"
                    })
                    self.assertIn("【系统拦截】图片输出路径非法", res_out_traversal)

                    res_abs_traversal = ig_plugin.generate_image({
                        "prompt": "一只可爱的猫",
                        "output_filename": "/etc/shadow"
                    })
                    self.assertIn("【系统拦截】图片输出路径非法", res_abs_traversal)

                    # 2. 尝试使用逃出沙箱的绝对/相对路径作为输入参考图
                    res_in_traversal = ig_plugin.generate_image({
                        "prompt": "基于参考图重绘",
                        "input_image": "/etc/hosts"
                    })
                    self.assertIn("指定的参考图片不存在或访问被拒绝", res_in_traversal)

    def test_universal_code_guard_and_action_intents(self):
        """验证通用执行闭环：非显式索要代码任务严禁输出代码，动作/排查任务不会被误判为代码查看"""
        from dsh_modules.agent_loop import is_explicit_code_request, detect_unexecuted_script_leak, auto_heal_unexecuted_file_writes

        # 1. 动作性与故障排查指令必须判定为 False（需要执行而非向用户展示代码）
        action_queries = [
            "生成一个网页的贪吃蛇游戏",
            "做个五子棋对战游戏",
            "开始后，游戏就停了",
            "改一下代码",
            "帮我修一下代码报错",
            "优化代码性能并保存",
            "把数据整理成excel",
            "生成一页html的报告",
            "做个大屏原型",
            "代码运行失败了排查下"
        ]
        for q in action_queries:
            self.assertFalse(is_explicit_code_request(q), f"Failed for {q}")

        # 2. 显式索要/查看代码指令判定为 True
        code_queries = [
            "查看代码",
            "看下代码",
            "看一下代码",
            "显示代码",
            "输出代码",
            "代码怎么写",
            "示例代码",
            "给我看下生成pdf的python代码",
            "查看源码",
            "show code",
            "view code"
        ]
        for q in code_queries:
            self.assertTrue(is_explicit_code_request(q), f"Failed for {q}")

        # 3. 验证未执行脚本与伪命令泄露检测 (包括 write_file, cat >, heredoc, html)
        leak_write_file = "```\nwrite_file << 'EOF' /workspace/index.html\n<!DOCTYPE html>\n<html><body>Snake</body></html>\nEOF\n```"
        self.assertTrue(detect_unexecuted_script_leak(leak_write_file))

        leak_cat_heredoc = "```bash\ncat > /workspace/index.html << 'EOF'\n<!DOCTYPE html>\n<html><body>Snake</body></html>\nEOF\n```"
        self.assertTrue(detect_unexecuted_script_leak(leak_cat_heredoc))

        leak_raw_write_file = "write_file << 'EOF' /workspace/index.html\n<!DOCTYPE html>\n<html><body>Snake</body></html>\nEOF"
        self.assertTrue(detect_unexecuted_script_leak(leak_raw_write_file))

        leak_html_block = "```html\n<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head><title>Test</title></head>\n<body><div>App</div></body>\n</html>\n```"
        self.assertTrue(detect_unexecuted_script_leak(leak_html_block))

    def test_auto_heal_unexecuted_file_writes(self):
        """验证自愈机制：自动提取未执行的 write_file/cat 写入命令并落盘物理文件，清除聊天中的长篇源码"""
        from dsh_modules.agent_loop import auto_heal_unexecuted_file_writes

        with tempfile.TemporaryDirectory() as tmp_dir:
            raw_text = (
                "确认需求，正在为您生成贪吃蛇游戏：\n\n"
                "```\n"
                "write_file << 'EOF' /workspace/index.html\n"
                "<!DOCTYPE html>\n"
                "<html lang=\"zh-CN\">\n"
                "<head><title>贪吃蛇</title></head>\n"
                "<body><canvas id=\"game\"></canvas></body>\n"
                "</html>\n"
                "EOF\n"
                "```\n\n"
                "文件已生成完毕。"
            )
            cleaned_text, written = auto_heal_unexecuted_file_writes(raw_text, tmp_dir)
            self.assertEqual(len(written), 1)
            target_file = Path(written[0])
            self.assertTrue(target_file.exists())
            self.assertEqual(target_file.name, "index.html")
            content = target_file.read_text(encoding="utf-8")
            self.assertIn("<title>贪吃蛇</title>", content)
            # 确认聊天正文中不再残留 write_file 或裸源码
            self.assertNotIn("write_file", cleaned_text)
    def test_snake_game_skill_routing_and_tool_preservation(self):
        """验证贪吃蛇等网页小游戏正确识别为物理产物生成意图，不被误剪裁工具"""
        from dsh_modules.skill_router import SkillRouter
        prompt = "生成一个网页版的贪吃蛇游戏"
        res = SkillRouter.route(prompt, [])
        self.assertTrue(res.is_generate_intent)
        # 验证在此意图下，沙箱不会被收敛为只读检索工具，完整保留 bash
        from dsh_modules.tools import get_sandbox_tools
        from dsh_modules.deliverable_contract import requests_markdown_artifact
        wants_md = requests_markdown_artifact(prompt)
        self.assertFalse(wants_md)
        is_pure_search = res.is_search_intent and not res.is_generate_intent and not res.requires_execution
        self.assertFalse(is_pure_search)

    def test_missing_claimed_artifacts_sanitizes_sentence_prefixes(self):
        """验证带命令回显的句子中提取文件名时不会将句子前缀错当成文件名"""
        fake_shell = (
            'chmod +x /workspace/ctx.sh\n'
            'echo "✅ /workspace/ctx.sh created and made executable"\n'
            'echo "📜 File content: Snake game server script"\n'
            'echo "🚀 Run with: ./workspace/ctx.sh"'
        )
        missing = detect_missing_claimed_artifacts(fake_shell, is_generate_intent=True)
        self.assertEqual(missing, ["ctx.sh"])

    def test_finalize_agent_text_blocks_unexecuted_fake_shell_leak(self):
        """验证当模型输出未执行的伪造 shell 脚本回显且未能自愈时，拒绝向用户泄漏裸脚本"""
        fake_shell = (
            "```bash\n"
            "chmod +x /workspace/ctx.sh\n"
            'echo "✅ /workspace/ctx.sh created and made executable"\n'
            'echo "📜 File content: Snake game server script"\n'
            'echo "🚀 Run with: ./workspace/ctx.sh"\n'
            "```"
        )
        messages = [
            {"role": "user", "content": "生成一个网页版的贪吃蛇游戏"},
            {"role": "assistant", "content": fake_shell}
        ]
        telemetry = TelemetryStats()
        policy = RuntimePolicy()
        final_text, healed = _finalize_agent_text(
            reply_text=fake_shell,
            messages=messages,
            model="mock",
            policy=policy,
            deadline=None,
            is_guide_intent=False,
            has_bash=True,
            executed_calls_history=[],
            was_token_truncated=False,
            telemetry=telemetry,
            last_user_prompt="生成一个网页版的贪吃蛇游戏"
        )
        self.assertEqual(len(healed), 0)
        self.assertNotIn("chmod +x", final_text)
        self.assertIn("⚠️ 沙箱运行正常，但上游模型未返回有效回复内容", final_text)


    def test_finalize_agent_text_preserves_valid_html_deliverable(self):
        """验证当模型输出完整的 HTML 交付物时，_finalize_agent_text 保留源码供导出器落盘，不被脚本泄漏守卫误清空"""
        html_code = (
            "这里是为您制作的单页天气报告：\n\n"
            "```html\n"
            "<!DOCTYPE html>\n"
            "<html lang=\"zh-CN\">\n"
            "<head><title>上海天气报告</title></head>\n"
            "<body><h1>上海天气报告</h1><p>当前气温 26°C，阵雨</p></body>\n"
            "</html>\n"
            "```"
        )
        messages = [
            {"role": "user", "content": "生成一页的html报告"},
            {"role": "assistant", "content": html_code}
        ]
        telemetry = TelemetryStats()
        policy = RuntimePolicy()
        final_text, healed = _finalize_agent_text(
            reply_text=html_code,
            messages=messages,
            model="mock",
            policy=policy,
            deadline=None,
            is_guide_intent=False,
            executed_calls_history=[],
            was_token_truncated=False,
            telemetry=telemetry,
            last_user_prompt="生成一页的html报告"
        )
        self.assertIn("```html", final_text)
        self.assertIn("上海天气报告", final_text)
        self.assertNotIn("上游模型未返回有效回复内容", final_text)

    def test_export_html_recovers_from_session_history_on_hollow_claim(self):
        """验证当模型给出空 bash 代码块与口头虚假交付时，ArtifactExporter 利用会话历史恢复编译单页 HTML"""
        hollow_reply = "```bash\n\n```\n\n文件已成功写入 `/workspace/index.html`。"
        history = [
            {"role": "user", "content": "查看上海的天气"},
            {
                "role": "assistant",
                "content": "根据实时气象数据，上海当前天气状况如下：\n\n**☀️ 上海实时天气 (2026-09-27 18:46)**\n- **气温**：26°C（体感 30°C）\n- **状况**：阵雨\n- **湿度**：91%\n\n未来三天持续降雨。"
            }
        ]
        with tempfile.TemporaryDirectory() as tmp_ws:
            final_text, exported = ArtifactExporter.export_html(
                final_text=clean_output(hollow_reply),
                is_ppt_intent=False,
                workspace_dir=tmp_ws,
                prompt="生成一页的html报告",
                history=history
            )
            self.assertEqual(len(exported), 1)
            out_file = Path(exported[0])
            self.assertTrue(out_file.exists())
            self.assertEqual(out_file.name, "index.html")
            content = out_file.read_text(encoding="utf-8")
            self.assertIn("<!doctype html>", content.lower())
            self.assertIn("上海实时天气", content)
            self.assertIn("26°C", content)
            # 确认最终回复被挂载了交互预览卡片与注入的 HTML 源码
            self.assertIn("✨ **交互式页面已生成完毕！**", final_text)
            self.assertIn("```html", final_text)
            self.assertNotIn("```bash", final_text)

    def test_clean_output_strips_empty_command_blocks(self):
        """验证 clean_output 彻底清除模型输出的空 bash / sh / json 代码块"""
        raw = "```bash\n\n```\n\n文件已准备就绪。"
        cleaned = clean_output(raw)
        self.assertNotIn("```bash", cleaned)
        self.assertIn("文件已准备就绪。", cleaned)

    def test_extract_last_user_prompt_ignores_injected_phase_and_guard_messages(self):
        """验证 _extract_last_user_prompt 跳过系统注入的阶段过渡与守卫消息，准确提取用户原始请求"""
        messages = [
            {"role": "user", "content": "[User Request]:\n帮我生成一个word文档\n\n[Loaded Design Skill]..."},
            {"role": "assistant", "content": "【方案规划】\n# 规划方案：企业报告"},
            {"role": "user", "content": "【执行与代码落盘阶段】：方案规划已完成。请严格按照上述规划方案实施落盘。\n落盘方式：调用 bash 工具运行 Python 脚本..."},
        ]
        extracted = _extract_last_user_prompt(messages)
        self.assertEqual(extracted, "帮我生成一个word文档")

        # 同样跳过守卫提示
        messages_with_guard = [
            {"role": "user", "content": "[User Request]:\n生成季度数据分析表.xlsx\n\n---"},
            {"role": "assistant", "content": "正在处理..."},
            {"role": "user", "content": "【系统交付物检查】：用户要求生成 .xlsx 文件..."},
        ]
        self.assertEqual(_extract_last_user_prompt(messages_with_guard), "生成季度数据分析表.xlsx")

    def test_finalize_agent_text_word_report_never_falls_back_to_html(self):
        """验证当用户要求生成 Word 报告（带有'报告'关键字）且上游模型中断时，绝不错误降级为 HTML 报告"""
        with tempfile.TemporaryDirectory() as tmp_ws:
            with patch("dsh_modules.agent_loop.WORKSPACE_DIR", tmp_ws):
                messages = [
                    {"role": "user", "content": "帮我生成一个销售数据分析报告，导出为word"},
                    {"role": "assistant", "content": "【方案规划】\n# 销售报告规划"},
                    {"role": "user", "content": "【执行与代码落盘阶段】：方案规划已完成。"}
                ]
                policy = RuntimePolicy()
                telemetry = TelemetryStats()
                final_text, healed = _finalize_agent_text(
                    reply_text="",  # 模拟上游模型连接异常中断返回空
                    messages=messages,
                    model="default",
                    policy=policy,
                    deadline=None,
                    is_guide_intent=False,
                    executed_calls_history=["bash"],
                    was_token_truncated=False,
                    telemetry=telemetry,
                    last_user_prompt="帮我生成一个销售数据分析报告，导出为word",
                    expected_deliverables=[".docx"]
                )
                # 必须输出真实诊断报告，严禁伪造单页 HTML 报告
                self.assertNotIn("✨ **单页 HTML 报告已由系统基于会话内容自动整理生成！**", final_text)
                self.assertNotIn("```html", final_text)
                self.assertIn("⚠️ 沙箱已成功调用工具", final_text)
                self.assertFalse(any(f.endswith(".html") for f in healed))
                self.assertFalse((Path(tmp_ws) / "index.html").exists())

    def test_finalize_agent_text_html_request_properly_falls_back_to_html(self):
        """验证当用户确为单页/HTML需求且正文缺失时，允许正常触发 HTML 报告恢复"""
        with tempfile.TemporaryDirectory() as tmp_ws:
            with patch("dsh_modules.agent_loop.WORKSPACE_DIR", tmp_ws):
                messages = [
                    {"role": "user", "content": "生成一页的html数据看板"},
                    {
                        "role": "assistant",
                        "content": (
                            "【方案规划】\n# 核心运营数据看板\n"
                            "以下为根据最新经营分析提炼的核心关键指标概览：\n"
                            "- 日活跃用户 (DAU): 120,000 (+12% YoY)\n"
                            "- 月总交易额 (GMV): $2,450,000\n"
                            "- 转化漏斗转化率: 3.85%\n"
                            "- 客户满意度评分: 4.9/5.0\n"
                        )
                    }
                ]
                policy = RuntimePolicy()
                telemetry = TelemetryStats()
                final_text, healed = _finalize_agent_text(
                    reply_text="",
                    messages=messages,
                    model="default",
                    policy=policy,
                    deadline=None,
                    is_guide_intent=False,
                    executed_calls_history=[],
                    was_token_truncated=False,
                    telemetry=telemetry,
                    last_user_prompt="生成一页的html数据看板",
                    expected_deliverables=[".html"]
                )
                self.assertIn("✨ **单页 HTML 报告已由系统基于会话内容自动整理生成！**", final_text)
                self.assertIn("```html", final_text)
                self.assertTrue((Path(tmp_ws) / "index.html").exists())

    def test_artifact_exporter_excludes_word_excel_pdf_reports_from_html_intent(self):
        """验证包含'报告'关键字的 Word/Excel/PDF 请求不会被 ArtifactExporter 误判为 HTML 意图"""
        with tempfile.TemporaryDirectory() as tmp_ws:
            # 制造一个历史遗留的 index.html
            old_html = Path(tmp_ws) / "index.html"
            old_html.write_text("<!DOCTYPE html><html><body>Old</body></html>", encoding="utf-8")
            
            # 用户要求的是 word 报告
            cleaned, files = ArtifactExporter.export_html(
                final_text="Word 报告处理中...",
                is_ppt_intent=False,
                workspace_dir=tmp_ws,
                prompt="生成年度审查报告.docx",
                is_design_intent=False
            )
            # 绝不能把历史 index.html 注入进卡片
            self.assertEqual(len(files), 0)
            self.assertNotIn("✨ **交互式页面已生成完毕！**", cleaned)
            self.assertNotIn("<!DOCTYPE html>", cleaned)

    def test_is_promising_action_catches_file_generation_promises(self):
        """验证 is_promising_action 能准确拦截'我将使用更稳健的方式直接生成文件'等未调工具的口头承诺"""
        from dsh_modules.llm import is_promising_action
        promise_text = (
            "# 执行结果\n\n"
            "`python-docx` 在处理未定义样式的文档时，在某些环境中 `doc.styles['Normal']` 可能为 `None`。"
            "为了确保证性，我将使用更稳健的方式初始化文档并直接生成文件。"
        )
        self.assertTrue(is_promising_action(promise_text))

        other_promises = [
            "好的，我重新生成docx文件。",
            "为了确保格式正确，我将直接生成Word文档并保存。",
            "我来重新编写脚本并直接创建文档。"
        ]
        for p in other_promises:
            self.assertTrue(is_promising_action(p), f"Failed for {p}")

    def test_bash_rfonts_attribute_error_self_healing_diag(self):
        """验证当 bash 执行脚本遇到 docx rFonts/rPr AttributeError 时返回针对性系统自愈提示"""
        from dsh_modules.tools import execute_tool
        with tempfile.TemporaryDirectory() as tmp_dir:
            test_py = Path(tmp_dir) / "err_doc.py"
            test_py.write_text(
                "import sys\n"
                "sys.stderr.write(\"AttributeError: 'NoneType' object has no attribute 'rFonts'\\n\")\n"
                "sys.exit(1)\n",
                encoding="utf-8"
            )
            with patch.dict(os.environ, {"WORKSPACE": tmp_dir}):
                with patch("dsh_modules.config.WORKSPACE_DIR", tmp_dir):
                    res = execute_tool("bash", {"cmd": f"python3 {test_py}"})
                    self.assertIn("[命令执行失败，退出码 1]", res)
                    self.assertIn("系统自愈提示", res)
                    self.assertIn("doc.styles['Normal'].element.rPr.rFonts", res)
                    self.assertIn("font.name", res)

    def test_compact_active_loop_messages_preserves_protocol_and_stubs_old_tools(self):
        """验证 ReAct 循环中前序轮次的大工具切片被折叠，保留当前轮次切片，严格保全 tool_call_id"""
        large_slice_1 = "切片 lines 1-200 / 共 4000 行:\n" + ("Paragraph content line\n" * 200)
        large_slice_2 = "切片 lines 201-400 / 共 4000 行:\n" + ("New Paragraph content line\n" * 200)
        short_result = "Short output 123"

        messages = [
            {"role": "user", "content": "分析这篇超长论文"},
            {
                "role": "assistant",
                "content": "正在读取前 200 行...",
                "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "read_file"}}]
            },
            {
                "role": "tool",
                "tool_call_id": "call_1",
                "name": "read_file",
                "content": large_slice_1
            },
            {
                "role": "assistant",
                "content": "分析完前 200 行，继续读取第 201-400 行...",
                "tool_calls": [{"id": "call_2", "type": "function", "function": {"name": "read_file"}}]
            },
            {
                "role": "tool",
                "tool_call_id": "call_2",
                "name": "read_file",
                "content": large_slice_2
            }
        ]

        # 执行就地折叠
        compacted = ContextBudget.compact_active_loop_messages(messages, min_chars_to_compact=1000)

        # 1. 结构和消息总数保持完全一致
        self.assertEqual(len(compacted), 5)

        # 2. 验证第一个 tool（历史轮次）：tool_call_id 完整保留，正文被折叠为语义桩
        self.assertEqual(compacted[2]["tool_call_id"], "call_1")
        self.assertIn("切片 lines 1-200", compacted[2]["content"])
        self.assertIn("前序切片正文已完成分析并归档", compacted[2]["content"])
        self.assertIn(str(len(large_slice_1)), compacted[2]["content"])
        self.assertLess(len(compacted[2]["content"]), 300)

        # 3. 验证第二个 tool（当前轮次，在最后的 assistant 之后）：必须完整保留，绝不提前折叠
        self.assertEqual(compacted[4]["tool_call_id"], "call_2")
        self.assertEqual(compacted[4]["content"], large_slice_2)
        self.assertGreater(len(compacted[4]["content"]), 1000)

    def test_compact_active_loop_messages_respects_total_budget_threshold(self):
        """验证当总活跃上下文未超出 max_total_chars 时，前序结构化工具回包不会被过早折叠"""
        tool_payload_1 = '{"status":"ok","facts":[{"row_path":"2.5L 24/6/3 L/O","value":3992}]}' + (" " * 4000)
        tool_payload_2 = '{"status":"ok","facts":[{"row_path":"2.0L 24/3/8 L/O","value":56135}]}' + (" " * 4000)
        messages = [
            {"role": "user", "content": "对比两款车型"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "bash"}}]},
            {"role": "tool", "tool_call_id": "c1", "name": "bash", "content": tool_payload_1},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c2", "type": "function", "function": {"name": "bash"}}]},
            {"role": "tool", "tool_call_id": "c2", "name": "bash", "content": tool_payload_2},
        ]
        # 预算充足（80000 > ~8200），前序 tool 回包必须原样保留
        ContextBudget.compact_active_loop_messages(messages, min_chars_to_compact=2500, max_total_chars=80000)
        self.assertEqual(messages[2]["content"], tool_payload_1)
        self.assertEqual(messages[4]["content"], tool_payload_2)

        # 预算收紧至 6000 时，仅折叠最早的 tool_payload_1，且文案明确禁止编造
        ContextBudget.compact_active_loop_messages(messages, min_chars_to_compact=2500, max_total_chars=6000)
        self.assertIn("严禁凭记忆估算或编造", messages[2]["content"])
        self.assertEqual(messages[4]["content"], tool_payload_2)


if __name__ == "__main__":
    unittest.main()

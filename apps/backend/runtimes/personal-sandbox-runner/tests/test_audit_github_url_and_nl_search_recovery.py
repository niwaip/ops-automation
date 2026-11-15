import json
import sys
import unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from dsh_modules.web_page_enrichment import normalize_github_fetch_url
from dsh_modules.search_query_plan import build_search_queries
from dsh_modules.action_protocol import is_internal_plan_output, recover_text_tool_calls
from dsh_modules.retrieval_answer_validation import assess_retrieval_answer


class TestGithubUrlAndNlSearchRecovery(unittest.TestCase):
    def test_normalize_github_fetch_url(self):
        repo_url = "https://github.com/ItsNerisma/pi-livecraft"
        raw_repo = normalize_github_fetch_url(repo_url)
        self.assertEqual(raw_repo, "https://raw.githubusercontent.com/ItsNerisma/pi-livecraft/HEAD/README.md")

        blob_url = "https://github.com/sebastienservouze/pi-livecraft/blob/main/docs/HOW-TO-CONVERSATION-ACTION.md"
        raw_blob = normalize_github_fetch_url(blob_url)
        self.assertEqual(raw_blob, "https://raw.githubusercontent.com/sebastienservouze/pi-livecraft/main/docs/HOW-TO-CONVERSATION-ACTION.md")

        non_gh = "https://example.com/page"
        self.assertIsNone(normalize_github_fetch_url(non_gh))

    def test_build_search_queries_for_github(self):
        prompt = "查看和归纳 https://github.com/ItsNerisma/pi-livecraft"
        queries = build_search_queries(prompt, max_queries=3)
        self.assertTrue(any('"ItsNerisma/pi-livecraft" site:github.com' in q for q in queries))

    def test_internal_plan_detection(self):
        plan_text = (
            "- 核心意图：归纳 `ItsNerisma/pi-livecraft` 是什么、能做什么、文档与使用方式。\n"
            "- 事实状态：首轮抓取返回的页面内容几乎全部是 GitHub 导航页/误触拦截页，未出现项目源码、README、功能说明或文档正文；缺失足以回答的官方材料。\n"
            "- 补充动作：立即发起补充检索，提取核心实体关键词进行二次验证与资料获取。\n\n"
            "我将调用 `web_search` 进行补充检索：\n"
            "- 关键词：`\"pi-livecraft\" \"pi-livecraft\" site:github.com`、`\"ItsNerisma\" pi-livecraft documentation`、`\"pi-livecraft\" React Vite Pi worker`\n\n"
            "补充检索完成后，我将基于获取到的有效资料给出结构化归纳；若仍无证据，则明确说明无法确认并给出下一步建议。"
        )
        self.assertTrue(is_internal_plan_output(plan_text))

        retry_text = (
            "我将调用 `web_search` 进行补充检索：\n"
            "- 关键词：`\"pi-livecraft\" \"sebastienservouze\" site:github.com`、`\"pi-livecraft\" React Vite Pi worker`、`\"pi-livecraft\" documentation`\n\n"
            "补充检索完成后，我将基于获取到的有效资料给出结构化归纳；若仍无证据，则明确说明无法确认并给出下一步建议。"
        )
        self.assertTrue(is_internal_plan_output(retry_text))

    def test_recover_natural_language_web_search(self):
        retry_text = (
            "我将调用 `web_search` 进行补充检索：\n"
            "- 关键词：`\"pi-livecraft\" \"sebastienservouze\" site:github.com`、`\"pi-livecraft\" React Vite Pi worker`、`\"pi-livecraft\" documentation`\n\n"
            "补充检索完成后，我将基于获取到的有效资料给出结构化归纳；若仍无证据，则明确说明无法确认并给出下一步建议。"
        )
        calls = recover_text_tool_calls(retry_text, round_idx=1)
        self.assertGreater(len(calls), 0)
        self.assertEqual(calls[0]["function"]["name"], "web_search")
        args = json.loads(calls[0]["function"]["arguments"])
        self.assertEqual(args["query"], '"pi-livecraft" "sebastienservouze" site:github.com')

    def test_assess_retrieval_answer_rejects_internal_plan(self):
        plan_text = (
            "我将调用 `web_search` 进行补充检索：\n"
            "- 关键词：`\"pi-livecraft\" \"sebastienservouze\" site:github.com`\n\n"
            "补充检索完成后，我将基于获取到的有效资料给出结构化归纳；若仍无证据，则明确说明无法确认并给出下一步建议。"
        )
        assessment = assess_retrieval_answer(plan_text, "查看和归纳 https://github.com/ItsNerisma/pi-livecraft")
        self.assertEqual(assessment.status, "incomplete")
        self.assertIn(assessment.reason, ("internal_plan", "dangling_plan_promise"))

    def test_pre_retrieval_direct_url_fetch(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from dsh_modules.retrieval_workflow import retrieve_context
        from dsh_modules.telemetry import TelemetryStats

        skill = SimpleNamespace(
            is_search_intent=True,
            is_knowledge_intent=False,
            is_inspect_intent=False,
            is_generate_intent=False,
            requires_execution=False,
            skill_id=None,
            disclosure_steps=0
        )
        tel = TelemetryStats()
        mock_readme = "# Pi Livecraft\nLivecraft is a live-editable React UI for Pi."
        with patch("dsh_modules.tools.fetch_page", return_value=mock_readme) as mock_fetch, \
             patch("dsh_modules.tools.perform_multi_web_search", return_value=""):
            ctx = retrieve_context(
                "查看和归纳 https://github.com/ItsNerisma/pi-livecraft",
                skill,
                existing_history=[],
                session_files=[],
                web_available=True,
                weather_intent=False,
                deadline=None,
                telemetry=tel
            )
            mock_fetch.assert_called_once()
            self.assertIn("https://github.com/ItsNerisma/pi-livecraft", mock_fetch.call_args[0][0])
            self.assertIn("Pi Livecraft", ctx.web)
            self.assertTrue(any(call["name"] == "fetch_page" for call in tel.tool_calls_detail))


if __name__ == "__main__":
    unittest.main()

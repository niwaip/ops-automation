"""Tests for decoupled skill tool policies, read-only PDF fast path, and zero-tool visual guards."""

import io
import json
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from dsh_modules import config as dsh_config
from dsh_modules.action_protocol import detect_fake_tool_transcript
from dsh_modules.agent_loop import run_agent_loop
from dsh_modules.completion_evaluator import evaluate_no_tool_turn
from dsh_modules.prompt_builder import build_system_prompt, build_user_turn
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.skill_admission import admit_skill
from dsh_modules.skill_router import SemanticSkillMatcher, SkillRouter
from dsh_modules.skill_tool_policy import resolve_skill_policy, validate_skill_tool_call
from dsh_modules.skills import get_available_skills
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_dispatch import dispatch_tool_calls
from dsh_modules.tool_result import ToolResult


class ScannedPdfAndSkillPolicyGuardTests(unittest.TestCase):
    def test_frontmatter_parses_generic_input_formats_and_vision_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            skill_dir = Path(tmp) / "custom-matrix-reader"
            skill_dir.mkdir()
            (skill_dir / "SKILL.md").write_text(
                "---\n"
                "name: custom-matrix-reader\n"
                "description: 解析嵌套网格 PDF 报表并导出汇总\n"
                "deliverables:\n  - '.xlsx'\n"
                "input_formats:\n  - '.pdf'\n"
                "requires_execution: true\n"
                "inspect_requires_execution: true\n"
                "pdf_vision_policy: sliced_only\n"
                "---\n# Body\n",
                encoding="utf-8",
            )
            with patch.object(dsh_config, "CUSTOM_SKILL_DIR", tmp), patch.object(
                dsh_config, "SKILL_DIR", str(Path(tmp) / "empty_certified")
            ), patch("dsh_modules.mcp_skill_catalog.available_mcp_skills", return_value=[]):
                skills = get_available_skills()
                loaded = next(s for s in skills if s["id"] == "custom-matrix-reader")
                self.assertEqual(loaded["input_formats"], [".pdf"])
                self.assertTrue(loaded["inspect_requires_execution"])
                self.assertEqual(loaded["pdf_vision_policy"], "sliced_only")

                matcher = SemanticSkillMatcher(skills)
                scores = {sid: (sc, reasons) for sid, sc, reasons in matcher.match("请看表头汇总数值 pdf")}
                self.assertNotIn("missing_explicit_doc_cue", scores["custom-matrix-reader"][1])
                self.assertLess(scores["custom-matrix-reader"][0], SkillRouter.AFFINITY_THRESHOLD)

    def test_pdf_read_query_fast_paths_without_heavy_admission(self):
        prompt = "在表头的季度及半年度汇总栏中，2024年Q1和2024年上半年的生产、零售台数分别是多少？"
        files = ["sample.pdf"]
        with redirect_stdout(io.StringIO()):
            provisional = SkillRouter.route(prompt, files=files, load_skill_context=False)
        self.assertTrue(provisional.is_inspect_intent)
        self.assertFalse(provisional.is_generate_intent)
        self.assertFalse(provisional.requires_execution)

        def fail_if_called(*args, **kwargs):
            raise AssertionError("Pure read PDF query should hit fast-path without LLM admission")

        telemetry = TelemetryStats()
        with patch("dsh_modules.semantic_decision.call_model_proxy", side_effect=fail_if_called), redirect_stdout(io.StringIO()):
            admitted = admit_skill(
                prompt, [], files, provisional, "default", None, telemetry, time.monotonic() + 10
            )
        self.assertFalse(admitted.requires_execution)

    def test_sliced_only_policy_blocks_fullpage_pdf_vision_but_allows_png_or_crop(self):
        policy = {"id": "any-skill", "pdf_vision_policy": "sliced_only"}
        blocked = validate_skill_tool_call("vision_inspect", {"file_path": "/workspace/report.pdf", "page": "1"}, policy)
        self.assertIsNotNone(blocked)
        self.assertEqual(blocked.error_code, "skill_vision_policy_violation")

        self.assertIsNone(
            validate_skill_tool_call(
                "vision_inspect",
                {"file_path": "/workspace/report.pdf", "page": 1, "crop_box": [0.1, 0.1, 0.9, 0.3]},
                policy,
            )
        )
        self.assertIsNone(
            validate_skill_tool_call(
                "vision_inspect",
                {"file_path": "/workspace/.report-analyst/_decompose/report/page_1_summary_box.png"},
                policy,
            )
        )
        self.assertIsNone(
            validate_skill_tool_call("vision_inspect", {"file_path": "/workspace/report.pdf", "page": "1"}, {})
        )
        # Blocks full-page raster bypass (e.g. page_1.png) and oversized crop_box (>30% area)
        blocked_png = validate_skill_tool_call("vision_inspect", {"file_path": "/workspace/page_1.png"}, policy)
        self.assertIsNotNone(blocked_png)
        self.assertEqual(blocked_png.error_code, "skill_vision_policy_violation")
        blocked_large_crop = validate_skill_tool_call(
            "vision_inspect",
            {"file_path": "/workspace/page_1.png", "crop_box": [0.0, 0.05, 0.96, 0.65]},
            policy,
        )
        self.assertIsNotNone(blocked_large_crop)
        self.assertEqual(blocked_large_crop.error_code, "skill_vision_policy_violation")

    def test_dispatch_enforces_skill_vision_policy_before_execution(self):
        executed = []
        messages = []
        evidence = []
        telemetry = TelemetryStats()
        policy = RuntimePolicy()

        def fake_exec(name, params, deadline=None):
            executed.append((name, params))
            return "ok"

        tool_calls = [{
            "id": "call_1",
            "type": "function",
            "function": {"name": "vision_inspect", "arguments": json.dumps({"file_path": "/workspace/a.pdf", "page": "1"})},
        }]
        dispatch_tool_calls(
            structured_calls=tool_calls,
            round_idx=0,
            messages=messages,
            telemetry=telemetry,
            policy=policy,
            executed_calls_history=[],
            outbound_files=[],
            deadline=None,
            is_guide_intent=False,
            execution_evidence=evidence,
            allowed_tool_names=["bash", "vision_inspect"],
            active_skill_policy={"id": "any-sliced-skill", "pdf_vision_policy": "sliced_only"},
            execute_fn=fake_exec,
            error_fn=lambda r: False,
            preview_fn=lambda s, max_chars=80: s[:max_chars],
        )
        self.assertEqual(executed, [])
        self.assertEqual(len(evidence), 1)
        self.assertEqual(evidence[0].error_code, "skill_vision_policy_violation")

    def test_fake_tool_transcript_and_unread_visual_pdf_guards(self):
        fake_reply = (
            "我需要先读取PDF文件内容以获取数据。\n\n"
            "[Available Tools]\npdf: 支持从PDF文档提取内容；\nread_file: 读取本地文件；\n\n"
            "[调用工具]\n使用 read_file 读取 PDF 文件内容。\n\n"
            "[工具返回]\n| 指标 | 2024年Q1 |\n|---|---|\n| 生产台数 | **需要读取具体数值** |"
        )
        self.assertTrue(detect_fake_tool_transcript(fake_reply))
        tools = [{"type": "function", "function": {"name": "vision_inspect", "parameters": {"type": "object"}}}]

        decision = evaluate_no_tool_turn(
            reply_text=fake_reply,
            last_user_prompt="2024年Q1生产台数是多少",
            round_idx=0,
            max_rounds=3,
            start_ts=time.time(),
            executed_calls_history=[],
            tools=tools,
            execution_evidence=[],
        )
        self.assertEqual(decision.action, "continue")
        self.assertEqual(decision.category, "fake_tool_transcript")

        plain_guess = "2024年Q1生产台数请查看原表。"
        decision_pdf = evaluate_no_tool_turn(
            reply_text=plain_guess,
            last_user_prompt="2024年Q1生产台数是多少",
            round_idx=0,
            max_rounds=3,
            start_ts=time.time(),
            executed_calls_history=[],
            tools=tools,
            execution_evidence=[],
            attachment_profiles=[{"file_name": "scan.pdf", "vision_required": True, "unread_pages": [1]}],
            session_files=["scan.pdf"],
        )
        self.assertEqual(decision_pdf.action, "continue")
        self.assertEqual(decision_pdf.category, "unread_visual_pdf")

    def test_agent_loop_forces_tool_choice_after_unread_visual_pdf_intercept(self):
        calls = []

        def fake_proxy(messages, model, tools=None, tool_choice=None, **kwargs):
            calls.append(tool_choice)
            if len(calls) == 1:
                return {"content": "需要读取具体数值", "tool_calls": [], "finish_reason": "stop", "usage": {}}
            if len(calls) == 2:
                return {
                    "content": "",
                    "tool_calls": [{
                        "id": "tc_vis_1",
                        "type": "function",
                        "function": {"name": "vision_inspect", "arguments": json.dumps({"file_path": "/workspace/scan.pdf", "page": "1"})},
                    }],
                    "finish_reason": "tool_calls",
                    "usage": {},
                }
            return {"content": "生产台数为 134,098。", "tool_calls": [], "finish_reason": "stop", "usage": {}}

        tools = [{"type": "function", "function": {"name": "vision_inspect", "parameters": {"type": "object"}}}]
        messages = [{"role": "system", "content": "sys"}, {"role": "user", "content": "Q1是多少"}]
        with patch("dsh_modules.agent_loop.call_model_proxy", side_effect=fake_proxy), patch(
            "dsh_modules.agent_loop.execute_tool",
            return_value=ToolResult.success(data="ok", text="134,098", provenance={"tool": "vision_inspect"}),
        ), redirect_stdout(io.StringIO()):
            res = run_agent_loop(
                messages,
                "default",
                RuntimePolicy(),
                max_rounds=4,
                tools=tools,
                is_inspect_intent=True,
                user_prompt="Q1是多少",
                attachment_profiles=[{"file_name": "scan.pdf", "vision_required": True, "unread_pages": [1]}],
            )
        self.assertEqual(calls[1], "required")
        self.assertIn("134,098", res.final_text)

    def test_prompt_builder_catalog_toggle_and_workspace_attachment_path(self):
        sys_without = build_system_prompt("/workspace", "/knowledge", available_skills=[{"id": "x", "description": "d"}], include_skills_catalog=False)
        self.assertNotIn("Available Skills Catalog", sys_without)
        user_turn = build_user_turn("分析表头", session_files=["测试数据 1_脱敏.pdf"])
        self.assertIn("/workspace/测试数据 1_脱敏.pdf", user_turn)

    def test_structured_report_skill_declares_sliced_only_policy(self):
        policy = resolve_skill_policy("structured-report")
        self.assertEqual(policy.get("pdf_vision_policy"), "sliced_only")
        self.assertIn(".pdf", policy.get("input_formats") or [])

    def test_read_skill_resolves_skill_dir_and_legacy_path_on_migration(self):
        from dsh_modules.skills import read_skill
        with tempfile.TemporaryDirectory() as tmp:
            custom_root = Path(tmp) / "custom_skills"
            certified_root = Path(tmp) / "certified_skills"
            migrated = custom_root / "portable-report"
            (migrated / "scripts").mkdir(parents=True)
            (migrated / "scripts" / "cli.py").write_text("print('ok')\n", encoding="utf-8")
            (migrated / "SKILL.md").write_text(
                "---\n"
                "name: portable-report\n"
                "description: test migration\n"
                "execution_mode: tool_workflow\n"
                "requires_execution: true\n"
                "---\n"
                "Run: python3 {SKILL_DIR}/scripts/cli.py\n"
                f"Legacy: python3 {certified_root}/portable-report/scripts/cli.py\n",
                encoding="utf-8",
            )
            with patch.object(dsh_config, "CUSTOM_SKILL_DIR", str(custom_root)), \
                 patch.object(dsh_config, "SKILL_DIR", str(certified_root)), \
                 patch("dsh_modules.mcp_skill_catalog.available_mcp_skills", return_value=[]):
                skills = get_available_skills()
                loaded = next(s for s in skills if s["id"] == "portable-report")
                self.assertEqual(loaded["execution_mode"], "tool_workflow")
                body = read_skill("portable-report")
                expected_cli = f"{migrated}/scripts/cli.py"
                self.assertIn(f"Run: python3 {expected_cli}", body)
                self.assertIn(f"Legacy: python3 {expected_cli}", body)
                self.assertNotIn("{SKILL_DIR}", body)

        sr_policy = resolve_skill_policy("structured-report")
        self.assertEqual(sr_policy.get("execution_mode"), "tool_workflow")

    def test_sliced_only_guidance_and_error_include_cli_path_and_metric_contract_ignores_skill_doc(self):
        from dsh_modules.visual_reading_policy import reading_guidance
        from dsh_modules.analysis_contract import build_analysis_contract
        from dsh_modules.analysis_validation import validate_reply_against_contract

        g = reading_guidance(
            "分析", ["a.pdf"], [{"file_name": "a.pdf", "vision_required": True}],
            pdf_vision_policy="sliced_only",
            cli_script="/opt/dsh/skills/structured-report/scripts/report_cli.py",
        )
        self.assertIn("/opt/dsh/skills/structured-report/scripts/report_cli.py", g)
        self.assertNotIn("开放视觉读取", g)

        blocked = validate_skill_tool_call(
            "vision_inspect",
            {"file_path": "/workspace/a.pdf", "page": "1"},
            {"id": "structured-report", "pdf_vision_policy": "sliced_only", "cli_script": "/opt/dsh/skills/structured-report/scripts/report_cli.py"},
        )
        self.assertIsNotNone(blocked)
        self.assertIn("/opt/dsh/skills/structured-report/scripts/report_cli.py", blocked.error_message)

        prompt = "用structured-report 分析 现款ORVEX Gas 2024年1月至6月月度生产量和汇总列生产和销售总量各是多少？"
        missing_reply = "现款ORVEX Gas 的月度生产和销售数据缺失，无法直接回答具体数值。"
        skill_doc_receipt = ToolResult.success(
            data="【文本文件 (SKILL.md) 内容】: car_supply_demand（汽车月度供需送信表）：支持 14 槽位嵌套单元格（生产/订单/销售/在库）",
            text="【文本文件 (SKILL.md) 内容】: 支持 14 槽位嵌套单元格（生产/订单/销售/在库）",
            provenance={"tool": "read_file"},
        )
        res = validate_reply_against_contract(
            contract=build_analysis_contract(prompt),
            reply_text=missing_reply,
            round_idx=8,
            max_rounds=8,
            execution_evidence=[skill_doc_receipt],
        )
        self.assertFalse(res.is_pass)
        self.assertEqual(res.satisfied_metrics, [])

    def test_metric_contract_accepts_row_table_and_h1_summary_and_ignores_recovered_tool_error(self):
        from dsh_modules.analysis_contract import build_analysis_contract
        from dsh_modules.analysis_validation import (
            validate_reply_against_contract,
            build_contract_termination_warning,
        )

        prompt = (
            "用structured-report 分析 现款ORVEX Gas与现款ORVEX HV分别在什么时候打切？"
            "2024年1月至6月期间，现款ORVEX Gas的月度生产量是如何变化的？"
            "其“24年1月-24年6月”汇总列的生产和销售总量各是多少？"
        )
        reply = (
            "### 二、现款ORVEX Gas 2024年1月–6月月度生产量变化\n"
            "| 月份 | 月度生产量 | 环比变化 |\n"
            "|---|---|---|\n"
            "| 2024-01 | **34,165** | —（1月大生产） |\n"
            "| 2024-02 | **7,849** | ↓ |\n\n"
            "### 三、现款ORVEX Gas \"24年1月–24年6月\" 汇总列\n"
            "| 指标 | 汇总总量 | 说明 |\n"
            "|---|---|---|\n"
            "| **生产总量（H1）** | **89,978 台** | 24-H1 列 |\n"
            "| **销售总量（H1）** | **18,904 台** | 24-H1 列 |\n\n"
            "3. **Gas 24年1月–24年6月汇总：生产总量 89,978 台；销售总量 18,904 台。**"
        )
        contract = build_analysis_contract(prompt)
        res = validate_reply_against_contract(contract, reply, round_idx=10, max_rounds=12)
        self.assertTrue(res.is_pass, f"Expected pass, got missing={res.missing_metrics}, details={res.details}")
        self.assertEqual(set(res.satisfied_metrics), {"生产", "销售"})
        self.assertNotEqual(res.details["生产"].detected_value_text, "-01")
        self.assertIn("18904", res.details["销售"].detected_value_text or "")

        # Historical tool error followed by subsequent success must NOT claim "代码或工具执行过程中出现异常"
        partial_res = validate_reply_against_contract(contract, "生产总量 89,978 台。", round_idx=10, max_rounds=12)
        self.assertFalse(partial_res.is_pass)
        recovered_msgs = [
            {"role": "user", "content": prompt},
            {"role": "tool", "content": "[命令执行失败，退出码 1]\nSTDOUT:\nTraceback...\njson.decoder.JSONDecodeError"},
            {"role": "tool", "content": '{"status": "ok", "matched_count": 14}'},
        ]
        warn_recovered = build_contract_termination_warning(contract, partial_res, messages=recovered_msgs, is_budget_exhausted=False)
        self.assertNotIn("代码或工具执行过程中出现异常", warn_recovered)

        # Latest tool error MUST still be truthfully reported
        unrecovered_msgs = [
            {"role": "user", "content": prompt},
            {"role": "tool", "content": "[命令执行失败，退出码 1]\nSTDERR:\nValueError: bad json"},
        ]
        warn_unrecovered = build_contract_termination_warning(contract, partial_res, messages=unrecovered_msgs, is_budget_exhausted=False)
        self.assertIn("代码或工具执行过程中出现异常", warn_unrecovered)

    def test_fenced_bash_plan_leak_is_intercepted_even_after_round0_nudge(self):
        from dsh_modules.action_protocol import is_internal_plan_output

        leaked_reply = (
            '分诊返回 `next_action: extract_targeted`，且存在快照但未完全钩稽。'
            '我需要先对目标行"现款ORVEX Gas"和"现款ORVEX HV"执行靶向提取，获取完整的行名列表和各期数据。\n\n'
            '首先，获取完整可用行名列表（不指定目标月份）：\n\n'
            '```bash\n'
            'python3 /opt/dsh/skills/structured-report/scripts/report_cli.py --workspace /workspace extract "测试数据 1_脱敏.pdf" \\\n'
            ' --profile car_supply_demand --revision 0604 --row "现款ORVEX"\n'
            '```'
        )
        self.assertTrue(is_internal_plan_output(leaked_reply))
        tools = [{"type": "function", "function": {"name": "bash", "parameters": {"type": "object"}}}]
        decision = evaluate_no_tool_turn(
            reply_text=leaked_reply,
            last_user_prompt="用structured-report 分析 现款ORVEX Gas与现款ORVEX HV打切时间和2024年1-6月生产和销售总量？",
            round_idx=2,
            max_rounds=5,
            start_ts=time.time(),
            executed_calls_history=["bash:triage"],
            guard_nudges_count=1,
            tools=tools,
            execution_evidence=[],
            is_inspect_intent=True,
        )
        self.assertEqual(decision.action, "continue")
        self.assertEqual(decision.category, "internal_plan")


if __name__ == "__main__":
    unittest.main()

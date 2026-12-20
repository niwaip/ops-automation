"""
Unit tests for DeepSeek Harness (dsh) workspace tools, delivery guards, and context compaction.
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




class TestDshWorkspaceAndDelivery(unittest.TestCase):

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

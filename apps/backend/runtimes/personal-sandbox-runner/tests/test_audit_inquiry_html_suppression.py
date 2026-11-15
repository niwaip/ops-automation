import unittest
import tempfile
import os
from pathlib import Path

from dsh_modules.intent_contract import (
    is_inquiry_or_consultation,
    has_positive_generate_action,
)
from dsh_modules.skill_router import SkillRouter
from dsh_modules.artifact_exporter import ArtifactExporter
from dsh_modules.html_report_fallback import materialize_requested_html


class TestInquiryHtmlSuppression(unittest.TestCase):
    def test_is_inquiry_or_consultation(self):
        # 常见纯咨询/疑问提问（不应被当作产物生成指令）
        self.assertTrue(is_inquiry_or_consultation("前端页面支持认证吗？"))
        self.assertTrue(is_inquiry_or_consultation("前端页面支持认证吗"))
        self.assertTrue(is_inquiry_or_consultation("这个页面支持登录吗？"))
        self.assertTrue(is_inquiry_or_consultation("前端报错怎么解决？"))
        self.assertTrue(is_inquiry_or_consultation("pi-livecraft 是什么"))
        self.assertTrue(is_inquiry_or_consultation("如何启动前端服务？"))
        self.assertTrue(is_inquiry_or_consultation("docx 中怎么插入表格？"))

        # 具备正向生成动作的指令（不应判定为纯咨询）
        self.assertFalse(is_inquiry_or_consultation("帮我制作一个前端页面原型"))
        self.assertFalse(is_inquiry_or_consultation("生成一个五子棋网页小游戏"))
        self.assertFalse(is_inquiry_or_consultation("生成单页报告"))
        self.assertFalse(is_inquiry_or_consultation("生成采购说明.docx"))

    def test_skill_router_suppression_on_inquiry(self):
        router = SkillRouter()

        # 疑问句提问不应被误判为 frontend-design 物理产物技能
        res1 = router.route("前端页面支持认证吗？")
        self.assertIsNone(res1.skill_id)
        self.assertFalse(res1.is_design_intent)
        self.assertFalse(res1.is_generate_intent)

        res2 = router.route("docx 中怎么插入表格？")
        self.assertNotEqual(res2.skill_id, "docx")

        # 明确的设计指令仍应被正确识别
        res3 = router.route("帮我设计一个登录前端页面原型")
        self.assertIn(res3.skill_id, ["frontend-design", "web-prototype"])
        self.assertTrue(res3.is_design_intent)

    def test_artifact_exporter_skips_inquiry(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            sample_reply = (
                "根据已提供的项目正文，前端页面不支持认证。\n\n"
                "文中未提及任何登录、身份验证（Authentication）或访问控制模块。"
                "该前端定位为本地开发的 Web 交互界面，通过 Vite 运行在本地环境，直接与同机运行的 Pi 代理进程通信。"
            )

            # 调用 export_html，传入纯咨询问答
            augmented_text, exported_files = ArtifactExporter.export_html(
                final_text=sample_reply,
                is_ppt_intent=False,
                workspace_dir=tmpdir,
                is_design_intent=False,
                prompt="前端页面支持认证吗？",
                history=[{"role": "user", "content": "查看项目"}],
                is_generate_intent=False,
                output_mode="conversation"
            )

            # 严禁生成 index.html，严禁注入包装横幅
            self.assertEqual(len(exported_files), 0)
            self.assertNotIn("✨ **交互式页面已生成完毕！**", augmented_text)
            self.assertNotIn("```html", augmented_text)
            self.assertEqual(augmented_text, sample_reply)
            self.assertFalse((Path(tmpdir) / "index.html").exists())

    def test_materialize_requested_html_skips_inquiry(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            sample_reply = (
                "根据已提供的项目正文，前端页面不支持认证。\n\n"
                "文中未提及任何登录、身份验证（Authentication）或访问控制模块。"
                "该前端定位为本地开发的 Web 交互界面，通过 Vite 运行在本地环境，直接与同机运行的 Pi 代理进程通信。"
            )

            mat_path, mat_created = materialize_requested_html(
                prompt="前端页面支持认证吗？",
                final_text=sample_reply,
                workspace_dir=tmpdir,
                is_design_intent=False,
                is_ppt_intent=False,
                is_generate_intent=False,
                output_mode="conversation"
            )

            self.assertIsNone(mat_path)
            self.assertFalse(mat_created)


if __name__ == "__main__":
    unittest.main()

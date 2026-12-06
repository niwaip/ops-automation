from __future__ import annotations

import io
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import dsh_modules.config
from dsh_modules.agent_loop import _finalize_agent_text
from dsh_modules.domain_vision_profile import (
    list_domain_vision_profiles,
    load_domain_vision_profile,
    parse_domain_vision_profile,
    save_domain_vision_profile,
    validate_domain_vision_profile,
)
from dsh_modules.multi_pdf_zone_engine import extract_multi_pdf_zones
from dsh_modules.pdf_vision_crop import reset_vision_view_cache
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.skill_router import SkillRouter
from dsh_modules.skill_slash_registry import collect_declared_slash_commands
from dsh_modules.skills import get_available_skills
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_dispatch import dispatch_tool_calls
from dsh_modules.tool_result import ToolResult, is_tool_error
from dsh_modules.vision_honesty import (
    BLOCKED_HALLUCINATION_LINE,
    ILLEGIBLE_MARKER,
    audit_visual_honesty,
    validate_zone_output_against_profile,
)


def _make_scanned_pdf(dest: Path, width: int = 3200, height: int = 2200, shade: int = 240) -> None:
    img = Image.new("L", (width, height), shade)
    for x in range(width):
        for y in range(int(height * 0.08), int(height * 0.14)):
            img.putpixel((x, y), 60)
    for y in range(height):
        for x in range(int(width * 0.04), int(width * 0.16)):
            img.putpixel((x, y), 90)
    img.save(dest, format="PDF", resolution=300.0)


def _sample_profile_dict() -> dict:
    return {
        "schema_version": "1.0",
        "profile_id": "sample_monthly_supply_v1",
        "domain_name": "示例月度供需矩阵",
        "description": "用于验证通用多PDF分区提取协议的示例配置",
        "match_rules": {
            "filename_patterns": [r"supply_\d{6}"],
            "keyword_hints": ["供需", "supply"],
            "page_aspect_ratio": {"min": 1.1, "max": 2.0},
            "min_page_width": 1600,
            "period_patterns": [r"supply_(\d{6})"],
        },
        "layout": {
            "header_box": [0.0, 0.08, 1.0, 0.16],
            "stub_box": [0.0, 0.16, 0.18, 0.95],
        },
        "zones": [
            {
                "zone_id": "zone_left_summary",
                "title": "左区汇总指标",
                "crop_box": [0.18, 0.16, 0.58, 0.55],
                "page": 1,
                "priority": 1,
                "expected_columns": ["5月", "6月", "合计"],
                "expected_rows": ["系列A", "型号A1", "型号A2"],
            },
            {
                "zone_id": "zone_right_detail",
                "title": "右区明细指标",
                "crop_box": [0.58, 0.16, 0.98, 0.55],
                "page": 1,
                "priority": 2,
                "expected_columns": ["7月", "8月", "L/D"],
                "expected_rows": ["系列A", "型号A1", "型号A2"],
            },
        ],
        "dimensions": {
            "row_hierarchy": [
                {
                    "label": "系列A",
                    "children": [{"label": "型号A1"}, {"label": "型号A2"}],
                }
            ],
            "column_headers": ["5月", "6月", "7月", "8月", "合计", "L/D"],
            "sub_metrics": ["生产", "出货", "差值", "L/D"],
        },
        "validation_rules": {
            "allowed_units": ["台", "%", "天"],
            "forbidden_units": ["万元", "元/台", "¥"],
            "forbidden_unit_patterns": [r"\d+(?:\.\d+)?\s*(?:万元|元/台)"],
            "forbidden_concepts": ["单价", "毛利率", "成本价", "销售额"],
            "forbid_blank_cell_imputation": True,
            "forbid_calendar_fabrication": True,
            "require_source_provenance": True,
            "max_concurrency": 4,
        },
    }


class DomainMultiPdfAndSlashRegistryTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.workspace = Path(self.tmp_dir.name)
        self.orig_ws = dsh_modules.config.WORKSPACE_DIR
        self.orig_skill_dir = dsh_modules.config.SKILL_DIR
        self.orig_custom_skill_dir = dsh_modules.config.CUSTOM_SKILL_DIR
        dsh_modules.config.WORKSPACE_DIR = str(self.workspace)
        reset_vision_view_cache()
        self.env = patch.dict(os.environ, {"DSH_USER_REQUEST": "分析多份报表"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        dsh_modules.config.WORKSPACE_DIR = self.orig_ws
        dsh_modules.config.SKILL_DIR = self.orig_skill_dir
        dsh_modules.config.CUSTOM_SKILL_DIR = self.orig_custom_skill_dir
        reset_vision_view_cache()
        self.tmp_dir.cleanup()

    def test_profile_schema_validation_and_persistence(self):
        valid = _sample_profile_dict()
        ok, errs = validate_domain_vision_profile(valid)
        self.assertTrue(ok, errs)

        saved_path = save_domain_vision_profile(valid, workspace=str(self.workspace))
        self.assertTrue(saved_path.exists())
        loaded = load_domain_vision_profile("sample_monthly_supply_v1", workspace=str(self.workspace))
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(len(loaded.zones), 2)
        self.assertIn("型号A1", loaded.collect_prior_labels())
        self.assertEqual(len(list_domain_vision_profiles(workspace=str(self.workspace))), 1)

        invalid = {
            "schema_version": "1.0",
            "profile_id": "bad profile!",
            "domain_name": "",
            "zones": [
                {"zone_id": "z1", "title": "A", "crop_box": [0.5, 0.1, 0.4, 0.9]},
                {"zone_id": "z1", "title": "B", "crop_box": [0.1, 0.1, 0.9, 0.9]},
            ],
            "validation_rules": {"forbidden_unit_patterns": ["[unclosed"]},
        }
        ok_bad, bad_errs = validate_domain_vision_profile(invalid)
        self.assertFalse(ok_bad)
        self.assertTrue(any("profile_id" in e for e in bad_errs))
        self.assertTrue(any("crop_box" in e for e in bad_errs))
        self.assertTrue(any("重复" in e for e in bad_errs))
        self.assertTrue(any("正则" in e for e in bad_errs))

    def test_multi_pdf_concurrent_extraction_alignment_and_unknown_fallback(self):
        pdf_may = self.workspace / "supply_202505.pdf"
        pdf_jun = self.workspace / "supply_202506.pdf"
        pdf_unknown = self.workspace / "general_memo.pdf"
        _make_scanned_pdf(pdf_may, 3200, 2200, shade=245)
        _make_scanned_pdf(pdf_jun, 3200, 2200, shade=235)
        _make_scanned_pdf(pdf_unknown, 1800, 2600, shade=250)

        profile = parse_domain_vision_profile(_sample_profile_dict())
        save_domain_vision_profile(profile, workspace=str(self.workspace))

        active_threads = set()
        lock = threading.Lock()

        def fake_request(image_bytes, mime, prompt, model, **kwargs):
            with lock:
                active_threads.add(threading.get_ident())
            time.sleep(0.02)
            # Verify cropped high-detail transport
            self.assertEqual(kwargs.get("detail"), "high")
            tel = kwargs.get("telemetry")
            if "zone_left_summary" not in prompt and "zone_right_detail" not in prompt:
                usage_fb = {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}
                if tel is not None:
                    tel.record_llm_response(
                        {"model": "vision-high", "usage": usage_fb, "total_ms": 15.0, "finish_reason": "stop"},
                        purpose=kwargs.get("purpose", "vision_inspect"),
                    )
                return {
                    "model": "vision-high",
                    "choices": [{"finish_reason": "stop", "message": {"content": "通用文档摘要：年度备忘录"}}],
                    "usage": usage_fb,
                }
            if "supply_202505.pdf" in prompt and "zone_left_summary" in prompt:
                content = "| 型号 | 5月 |\n| 型号A1 | 100台 |\n| 型号A2 | 单价 15万元 |"
            elif "supply_202506.pdf" in prompt and "zone_left_summary" in prompt:
                content = "| 型号 | 6月 |\n| 型号A1 | 130台 |\n| 型号A2 | 90台 |"
            else:
                content = "| 型号 | 7月 |\n| 型号A1 | 110台 |"
            tel = kwargs.get("telemetry")
            usage = {"prompt_tokens": 200, "completion_tokens": 30, "total_tokens": 230}
            if tel is not None:
                tel.record_llm_response(
                    {"model": "vision-high", "usage": usage, "total_ms": 20.0, "finish_reason": "stop"},
                    purpose=kwargs.get("purpose", "pdf_zone_extract"),
                )
            return {
                "model": "vision-high",
                "choices": [{"finish_reason": "stop", "message": {"content": content}}],
                "usage": usage,
            }

        telemetry = TelemetryStats()
        with patch("dsh_modules.model_image_transport.request_image_completion", side_effect=fake_request):
            report = extract_multi_pdf_zones(
                ["supply_202505.pdf", "supply_202506.pdf", "general_memo.pdf"],
                profiles=[profile],
                max_concurrency=4,
                telemetry=telemetry,
                workspace=str(self.workspace),
            )

        # Controlled concurrency executed across multiple worker threads
        self.assertGreaterEqual(len(active_threads), 2)
        self.assertEqual(len(report.documents), 3)
        self.assertEqual(report.documents[0].mode, "domain_zoned")
        self.assertEqual(report.documents[0].period_label, "202505")
        self.assertEqual(report.documents[1].mode, "domain_zoned")
        self.assertEqual(report.documents[1].period_label, "202506")
        self.assertEqual(report.documents[2].mode, "generic_fallback")
        self.assertIn("年度备忘录", report.documents[2].fallback_text)

        # Cross-document alignment keeps zones and source files strictly isolated
        self.assertIn("zone_left_summary", report.aligned_by_zone)
        left_items = report.aligned_by_zone["zone_left_summary"]
        self.assertEqual([i.file_name for i in left_items], ["supply_202505.pdf", "supply_202506.pdf"])

        # Out-of-bounds unit hallucination in supply_202505 zone_left_summary was intercepted!
        may_left = left_items[0]
        self.assertTrue(may_left.violations["has_violations"])
        self.assertIn(BLOCKED_HALLUCINATION_LINE, may_left.sanitized_text)
        self.assertNotIn("15万元", may_left.sanitized_text)

        # Telemetry recorded all zone + fallback vision calls
        self.assertEqual(telemetry.llm_invocations, 5)

        rendered = report.render_text()
        self.assertIn("supply_202505.pdf", rendered)
        self.assertIn("supply_202506.pdf", rendered)
        self.assertIn("通用视觉回退", rendered)

    def test_tool_dispatch_pdf_zone_extract_and_expired_deadline(self):
        pdf_a = self.workspace / "supply_202505.pdf"
        _make_scanned_pdf(pdf_a, 3200, 2200)
        save_domain_vision_profile(_sample_profile_dict(), workspace=str(self.workspace))

        def fake_request(image_bytes, mime, prompt, model, **kwargs):
            return {
                "model": "vision-high",
                "choices": [{"finish_reason": "stop", "message": {"content": "| 型号A1 | 88台 |"}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 15, "total_tokens": 115},
            }

        from dsh_modules.tools import execute_tool

        telemetry = TelemetryStats()
        evidence = []
        messages = []
        with patch("dsh_modules.model_image_transport.request_image_completion", side_effect=fake_request):
            dispatch_tool_calls(
                structured_calls=[
                    {
                        "id": "call_zone_1",
                        "function": {
                            "name": "pdf_zone_extract",
                            "arguments": json.dumps({"file_paths": ["supply_202505.pdf"]}),
                        },
                    }
                ],
                round_idx=1,
                messages=messages,
                telemetry=telemetry,
                policy=RuntimePolicy.from_env(),
                executed_calls_history=[],
                outbound_files=[],
                deadline=None,
                is_guide_intent=False,
                execution_evidence=evidence,
                allowed_tool_names=["pdf_zone_extract"],
                execute_fn=execute_tool,
                error_fn=is_tool_error,
                preview_fn=lambda s, max_chars=80: s[:max_chars],
            )

        self.assertEqual(len(evidence), 1)
        self.assertFalse(is_tool_error(evidence[0]))
        self.assertIn("supply_202505.pdf", evidence[0].render_text())
        self.assertEqual(evidence[0].provenance["profile_id"], "sample_monthly_supply_v1")

        # Expired budget returns structured error instead of running vision calls
        reset_vision_view_cache()
        report_expired = extract_multi_pdf_zones(
            ["supply_202505.pdf"],
            deadline=time.monotonic() - 1.0,
            workspace=str(self.workspace),
        )
        self.assertTrue(report_expired.has_errors)
        self.assertEqual(report_expired.documents[0].zones[0].error_code, "vision_timeout_budget_exceeded")

    def test_bidirectional_anti_hallucination_validator(self):
        profile = parse_domain_vision_profile(_sample_profile_dict())

        # Direction 1: Prior dictionary label marked illegible in raw observation cannot be overwritten with concrete digits
        raw_obs = [f"| 型号A1 | 100台 |\n| 型号A2 | {ILLEGIBLE_MARKER} |"]
        draft_answer = (
            "供需分析结论：\n"
            "| 型号A1 | 100台 |\n"
            "| 型号A2 | 250台 |\n"
            "型号A2 空白处按先验自动补全为 250台，单价 12.5万元，毛利率 18%。"
        )
        ev = [
            ToolResult.success(
                data="ok",
                text=raw_obs[0],
                provenance={"tool": "pdf_zone_extract", "profile_id": "sample_monthly_supply_v1"},
            )
        ]
        audited, meta = audit_visual_honesty(draft_answer, ev, domain_profile=profile)
        self.assertTrue(meta["modified"])
        self.assertTrue(len(meta["unit_violations"]) >= 1)
        self.assertTrue(len(meta["prior_imputation_violations"]) >= 1)
        self.assertIn(BLOCKED_HALLUCINATION_LINE, audited)
        self.assertIn(ILLEGIBLE_MARKER, audited)
        self.assertNotIn("12.5万元", audited)
        self.assertIn("领域计量单位越界拦截", audited)
        self.assertIn("先验词典脑补拦截", audited)

        # Direction 2: Standalone zone validation intercepts forbidden units while keeping valid quantity rows intact
        zone_text = "| 型号A1 | 120台 |\n| 型号A1 | 成本价 8.8万元 |"
        sanitized, zmeta = validate_zone_output_against_profile(zone_text, profile)
        self.assertTrue(zmeta["has_violations"])
        self.assertIn("120台", sanitized)
        self.assertNotIn("8.8万元", sanitized)

    def test_declarative_slash_command_registry_and_fast_path_routing(self):
        custom_skills = self.workspace / "custom_skills"
        cert_skills = self.workspace / "cert_skills"
        pkg = custom_skills / "custom-matrix-analyzer"
        pkg.mkdir(parents=True)
        (pkg / "SKILL.md").write_text(
            "---\n"
            "name: custom-matrix-analyzer\n"
            "zh_name: \"自定义矩阵分析技能\"\n"
            "description: \"按领域模板解析并对比多期报表\"\n"
            "slash_commands:\n"
            "  - command: /matrixrun\n"
            "    aliases: [/mx, /矩阵分析]\n"
            "    title: 矩阵多期分析\n"
            "    description: 使用领域配置提取并对比多期扫描报表\n"
            "    placeholder_hint: 输入 /matrixrun 对比5月与6月数据\n"
            "    badge: 专项技能\n"
            "    intent: analyze\n"
            "    generative: false\n"
            "---\n\n"
            "# 自定义矩阵分析技能\n\n使用标准底座执行分区提取。\n",
            encoding="utf-8",
        )
        dsh_modules.config.CUSTOM_SKILL_DIR = str(custom_skills)
        dsh_modules.config.SKILL_DIR = str(cert_skills)

        skills = get_available_skills()
        declared = collect_declared_slash_commands(skills)
        cmds_by_name = {c["command"]: c for c in declared}
        self.assertIn("/matrixrun", cmds_by_name)
        self.assertEqual(cmds_by_name["/matrixrun"]["skill_id"], "custom-matrix-analyzer")
        self.assertIn("/mx", cmds_by_name["/matrixrun"]["aliases"])
        self.assertEqual(cmds_by_name["/matrixrun"]["placeholder_hint"], "输入 /matrixrun 对比5月与6月数据")

        # Fast-path routes both primary command and alias with zero hardcoded regexes
        res_main = SkillRouter.route("/matrixrun 对比5月与6月数据", available_skills=skills, load_skill_context=False)
        self.assertEqual(res_main.skill_id, "custom-matrix-analyzer")
        self.assertEqual(res_main.slash_command, "/matrixrun")
        self.assertTrue(res_main.is_inspect_intent)
        self.assertFalse(res_main.is_generate_intent)
        self.assertIn("fast_path:slash_command(/matrixrun)", res_main.matched_reasons)

        res_alias = SkillRouter.route("/mx 只看5月汇总", available_skills=skills, load_skill_context=False)
        self.assertEqual(res_alias.skill_id, "custom-matrix-analyzer")
        self.assertEqual(res_alias.slash_command, "/matrixrun")
        self.assertIn("fast_path:slash_command(/mx)", res_alias.matched_reasons)


if __name__ == "__main__":
    unittest.main()

from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

import dsh_modules.config
from dsh_modules.agent_loop import _finalize_agent_text
from dsh_modules.file_tools import inspect_image
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_dispatch import dispatch_tool_calls
from dsh_modules.tool_result import ToolResult, is_tool_error
from dsh_modules.tools import execute_tool


def _make_dense_single_image_pdf(dest: Path, width: int = 4964, height: int = 3510) -> None:
    """Creates a scanned PDF embedding one high-resolution grayscale image, mirroring real dense reports."""
    img = Image.new("L", (width, height), 255)
    # Paint distinct markers in header, left stub, and data quadrants so crops are verifiable
    for x in range(width):
        for y in range(int(height * 0.12), int(height * 0.14)):
            img.putpixel((x, y), 40)
    for y in range(height):
        for x in range(int(width * 0.08), int(width * 0.10)):
            img.putpixel((x, y), 80)
    img.save(dest, format="PDF", resolution=300.0)


class PdfVisionCropAndHonestyTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.workspace = Path(self.tmp_dir.name)
        dsh_modules.config.WORKSPACE_DIR = str(self.workspace)
        self.pdf_path = self.workspace / "dense_scan.pdf"
        _make_dense_single_image_pdf(self.pdf_path, 4964, 3510)
        self.env = patch.dict(os.environ, {"DSH_USER_REQUEST": "查看扫描件内容"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tmp_dir.cleanup()

    def test_dense_scanned_pdf_extracts_embedded_original_without_150dpi_downsampling(self):
        captured = {}

        def fake_request(image_bytes, mime, prompt, model, **kwargs):
            captured["image"] = Image.open(io.BytesIO(image_bytes))
            captured["detail"] = kwargs.get("detail")
            captured["prompt"] = prompt
            return {
                "model": "vision-high",
                "choices": [{"finish_reason": "stop", "message": {"content": "提取到原图数据"}}],
                "usage": {"prompt_tokens": 500, "completion_tokens": 40, "total_tokens": 540},
            }

        with patch("dsh_modules.model_image_transport.request_image_completion", side_effect=fake_request):
            res = inspect_image("dense_scan.pdf", prompt="请提取包含5L和10L的数据", page=1)

        self.assertIn("提取到原图数据", res)
        self.assertEqual(captured["detail"], "high")
        # Must NOT have been downsampled to 150 DPI (~1755px); dense high-res ceiling is 3200px
        self.assertGreaterEqual(max(captured["image"].size), 3000)
        self.assertIn("[模糊不可辨认]", captured["prompt"])

    def test_crop_with_pinned_header_and_stub_composes_aligned_slice(self):
        from dsh_modules.pdf_vision_crop import extract_pdf_page_image, crop_and_compose_region

        base_img = extract_pdf_page_image(self.pdf_path, 1, dpi=300)
        self.assertEqual(base_img.size, (4964, 3510))

        captured = {}

        def fake_request(image_bytes, mime, prompt, model, **kwargs):
            captured["image"] = Image.open(io.BytesIO(image_bytes))
            captured["detail"] = kwargs.get("detail")
            return {
                "model": "vision-high",
                "choices": [{"finish_reason": "stop", "message": {"content": "局部切片数据"}}],
                "usage": {"prompt_tokens": 200, "completion_tokens": 20, "total_tokens": 220},
            }

        crop_box = [0.10, 0.20, 0.50, 0.60]
        header_box = [0.0, 0.10, 1.0, 0.20]
        stub_box = [0.0, 0.20, 0.10, 1.0]

        composed = crop_and_compose_region(base_img, crop_box, header_box=header_box, stub_box=stub_box)
        expected_w = round(0.10 * 4964) + 2 + round(0.40 * 4964)
        expected_h = round(0.10 * 3510) + 2 + round(0.40 * 3510)
        self.assertEqual(composed.size, (expected_w, expected_h))

        with patch("dsh_modules.model_image_transport.request_image_completion", side_effect=fake_request):
            res = inspect_image(
                "dense_scan.pdf",
                prompt="提取左上区域",
                page=1,
                crop_box=crop_box,
                header_box=header_box,
                stub_box=stub_box,
            )

        self.assertIn("局部切片数据", res)
        self.assertEqual(captured["detail"], "high")
        self.assertEqual(captured["image"].size[0], min(2400, expected_w))

    def test_physical_view_cache_hits_across_rephrased_prompts_and_allows_distinct_crops(self):
        from dsh_modules.pdf_vision_crop import reset_vision_view_cache

        reset_vision_view_cache()
        calls = []

        def fake_request(image_bytes, mime, prompt, model, **kwargs):
            calls.append(prompt)
            return {
                "model": "vision-high",
                "choices": [{"finish_reason": "stop", "message": {"content": f"响应#{len(calls)}"}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110},
            }

        tracker = TelemetryStats()
        policy = RuntimePolicy.from_env()
        messages = [{"role": "user", "content": "看图"}]
        history_sigs = []

        with patch("dsh_modules.model_image_transport.request_image_completion", side_effect=fake_request):
            # Round 0: full page call #1
            dispatch_tool_calls(
                structured_calls=[{
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "vision_inspect", "arguments": json.dumps({"file_path": "dense_scan.pdf", "page": 1, "prompt": "提取整页内容"})},
                }],
                round_idx=0,
                messages=messages,
                telemetry=tracker,
                policy=policy,
                executed_calls_history=history_sigs,
                outbound_files=[],
                deadline=None,
                is_guide_intent=False,
                execute_fn=execute_tool,
                error_fn=is_tool_error,
                preview_fn=lambda s, max_chars=80: s[:max_chars],
            )
            # Round 1: rephrased prompt on SAME physical view (page=1, no crop) -> MUST hit cache!
            dispatch_tool_calls(
                structured_calls=[{
                    "id": "c2",
                    "type": "function",
                    "function": {"name": "vision_inspect", "arguments": json.dumps({"file_path": "dense_scan.pdf", "page": "1", "prompt": "换个问法再看一次整页，不要遗漏"})},
                }],
                round_idx=1,
                messages=messages,
                telemetry=tracker,
                policy=policy,
                executed_calls_history=history_sigs,
                outbound_files=[],
                deadline=None,
                is_guide_intent=False,
                execute_fn=execute_tool,
                error_fn=is_tool_error,
                preview_fn=lambda s, max_chars=80: s[:max_chars],
            )
            # Round 2: distinct crop_box -> MUST execute a new VLM call!
            dispatch_tool_calls(
                structured_calls=[{
                    "id": "c3",
                    "type": "function",
                    "function": {"name": "vision_inspect", "arguments": json.dumps({"file_path": "dense_scan.pdf", "page": 1, "crop_box": [0.1, 0.2, 0.5, 0.6], "prompt": "局部放大"})},
                }],
                round_idx=2,
                messages=messages,
                telemetry=tracker,
                policy=policy,
                executed_calls_history=history_sigs,
                outbound_files=[],
                deadline=None,
                is_guide_intent=False,
                execute_fn=execute_tool,
                error_fn=is_tool_error,
                preview_fn=lambda s, max_chars=80: s[:max_chars],
            )

        self.assertEqual(len(calls), 2)
        self.assertEqual(tracker.tool_calls_detail[1]["status"], "cached")
        self.assertIn("响应#1", messages[-2]["content"])

    def test_honesty_gate_catches_false_completeness_and_impossible_dates(self):
        from dsh_modules.vision_honesty import find_invalid_calendar_dates

        self.assertEqual(find_invalid_calendar_dates("版本 v6.31 与 6/30 对比 6/31 和 2月30日"), ["6/31", "2月30日"])

        evidence = [
            ToolResult.success(
                data="表头可见，部分单元格 [模糊不可辨认]",
                text="表头可见，部分单元格 [模糊不可辨认]",
                provenance={"tool": "vision_inspect"},
            )
        ]
        tracker = TelemetryStats()
        final_text, _ = _finalize_agent_text(
            "我已经完整查看并理解了该附件内容，内容完整清晰。预测区间包含 6/30 与 6/31。",
            [{"role": "user", "content": "查看附件内容"}],
            "default",
            RuntimePolicy.from_env(),
            None,
            False,
            [],
            False,
            tracker,
            last_user_prompt="查看附件内容",
            execution_evidence=evidence,
            is_inspect_intent=True,
        )

        self.assertNotIn("内容完整清晰", final_text)
        self.assertIn("模糊不可辨认", final_text)
        self.assertIn("6/31", final_text)
        self.assertIn("异常日期", final_text)


if __name__ == "__main__":
    unittest.main()

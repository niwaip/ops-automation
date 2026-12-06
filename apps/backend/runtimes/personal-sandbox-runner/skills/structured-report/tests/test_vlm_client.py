"""Unit tests for VLM client JSON validation and 1x retry via mock HTTP transport."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

import httpx
from PIL import Image
from pydantic import BaseModel

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from report_analyst.config import VlmConfig  # noqa: E402
from report_analyst.vlm_client import call_vlm_json  # noqa: E402


class _SampleOut(BaseModel):
    value: int


class VlmClientTests(unittest.TestCase):
    def test_retry_once_on_invalid_json(self):
        calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            calls["n"] += 1
            content = "not-json" if calls["n"] == 1 else '```json\n{"value": 42}\n```'
            return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

        img = Image.new("RGB", (64, 64), (255, 255, 255))
        cfg = VlmConfig(base_url="http://mock/v1", api_key="k", reasoning_model="m", ocr_model="m")
        out = call_vlm_json(img, "extract", _SampleOut, cfg=cfg, transport=httpx.MockTransport(handler))
        self.assertEqual(out.value, 42)
        self.assertEqual(calls["n"], 2)

    def test_raises_after_retry_exhausted(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"choices": [{"message": {"content": "{bad"}}]})

        img = Image.new("RGB", (64, 64), (255, 255, 255))
        cfg = VlmConfig(base_url="http://mock/v1", api_key="k", reasoning_model="m", ocr_model="m")
        with self.assertRaises(ValueError):
            call_vlm_json(img, "extract", _SampleOut, cfg=cfg, transport=httpx.MockTransport(handler))


if __name__ == "__main__":
    unittest.main()

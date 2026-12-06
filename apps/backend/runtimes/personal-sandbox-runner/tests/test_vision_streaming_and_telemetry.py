from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import MagicMock, patch

import dsh_modules.config
from dsh_modules.file_tools import inspect_image
from dsh_modules.model_image_transport import request_image_completion
from dsh_modules.telemetry import TelemetryStats
from dsh_modules.tool_dispatch import dispatch_tool_calls
from dsh_modules.tool_result import is_tool_error
from dsh_modules.tools import execute_tool
from dsh_modules.runtime_policy import RuntimePolicy


class _FakeSSEResponse:
    """Minimal SSE HTTP response double supporting readline() and read()."""

    def __init__(self, lines: list[bytes], content_type: str = "text/event-stream; charset=utf-8"):
        self._buf = io.BytesIO(b"".join(lines))
        self.headers = {"Content-Type": content_type}

    def readline(self, *args, **kwargs):
        return self._buf.readline(*args, **kwargs)

    def read(self, *args, **kwargs):
        return self._buf.read(*args, **kwargs)

    def __iter__(self):
        return self

    def __next__(self):
        line = self._buf.readline()
        if not line:
            raise StopIteration
        return line

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class VisionStreamingAndTelemetryTests(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.workspace = Path(self.tmp_dir.name)
        dsh_modules.config.WORKSPACE_DIR = str(self.workspace)
        self.img_path = self.workspace / "sample.png"
        from PIL import Image
        Image.new("RGB", (64, 64), (255, 255, 255)).save(self.img_path, format="PNG")

    def tearDown(self):
        self.tmp_dir.cleanup()

    def test_streaming_sse_aggregates_heartbeats_chunks_usage_and_records_telemetry(self):
        sse_lines = [
            b": heartbeat\n\n",
            b'data: {"id":"c1","model":"vision-pro","choices":[{"index":0,"delta":{"content":"\xe8\xa1\xa8\xe6\xa0\xbc\xe7\xac\xac\xe4\xb8\x80\xe9\x83\xa8\xe5\x88\x86 "},"finish_reason":null}]}\n\n',
            b": heartbeat\n\n",
            b'data: {"id":"c1","model":"vision-pro","choices":[{"index":0,"delta":{"content":"\xe4\xb8\x8e\xe7\xac\xac\xe4\xba\x8c\xe9\x83\xa8\xe5\x88\x86"},"finish_reason":"stop"}],"usage":{"prompt_tokens":320,"completion_tokens":45,"total_tokens":365}}\n\n',
            b"data: [DONE]\n\n",
        ]
        tracker = TelemetryStats()
        with patch("urllib.request.urlopen", return_value=_FakeSSEResponse(sse_lines)) as mock_open:
            resp = request_image_completion(
                self.img_path.read_bytes(),
                "image/png",
                "提取内容",
                "default",
                telemetry=tracker,
                purpose="image_inspection",
            )

        sent_payload = json.loads(mock_open.call_args.args[0].data.decode("utf-8"))
        self.assertTrue(sent_payload["stream"])
        self.assertEqual(sent_payload.get("stream_visibility"), "internal")
        self.assertEqual(resp["model"], "vision-pro")
        self.assertEqual(resp["choices"][0]["message"]["content"], "表格第一部分 与第二部分")
        self.assertEqual(resp["usage"]["total_tokens"], 365)
        self.assertEqual(tracker.auxiliary_invocations, 1)
        self.assertEqual(tracker.tokens["total_tokens"], 365)
        self.assertEqual(len(tracker.calls_ledger), 1)
        self.assertEqual(tracker.calls_ledger[0]["status"], "completed")
        self.assertEqual(tracker.calls_ledger[0]["purpose"], "image_inspection")

    def test_http_500_returns_structured_error_and_records_failed_telemetry(self):
        tracker = TelemetryStats()
        err = urllib.error.HTTPError(
            "http://proxy/v1/chat/completions",
            500,
            "Internal Server Error",
            {},
            io.BytesIO(b'{"error":{"message":"TLS connection disconnected"}}'),
        )
        messages = [{"role": "user", "content": "看图"}]
        policy = RuntimePolicy.from_env()
        evidence = []
        calls = [
            {
                "id": "tc-1",
                "type": "function",
                "function": {
                    "name": "vision_inspect",
                    "arguments": json.dumps({"file_path": "sample.png", "prompt": "提取"}),
                },
            }
        ]

        with patch("urllib.request.urlopen", side_effect=err):
            dispatch_tool_calls(
                structured_calls=calls,
                round_idx=0,
                messages=messages,
                telemetry=tracker,
                policy=policy,
                executed_calls_history=[],
                outbound_files=[],
                deadline=None,
                is_guide_intent=False,
                execution_evidence=evidence,
                execute_fn=execute_tool,
                error_fn=is_tool_error,
                preview_fn=lambda s, max_chars=80: s[:max_chars],
            )

        self.assertEqual(len(evidence), 1)
        self.assertTrue(evidence[0].is_error)
        self.assertEqual(evidence[0].status, "error")
        self.assertEqual(tracker.tool_calls_detail[-1]["status"], "error")
        self.assertEqual(tracker.tool_calls_detail[-1]["result_status"], "error")
        self.assertEqual(tracker.auxiliary_invocations, 1)
        self.assertEqual(len(tracker.calls_ledger), 1)
        self.assertEqual(tracker.calls_ledger[0]["status"], "failed")

    def test_empty_response_and_network_error_are_structured_errors(self):
        empty_resp = _FakeSSEResponse([b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', b"data: [DONE]\n\n"])
        tracker = TelemetryStats()
        with patch("urllib.request.urlopen", return_value=empty_resp):
            res_empty = inspect_image("sample.png", "提取", telemetry=tracker)
        self.assertTrue(is_tool_error(res_empty))
        self.assertEqual(res_empty.tool_result.status, "error")

        tracker2 = TelemetryStats()
        with patch("urllib.request.urlopen", side_effect=urllib.error.URLError("connection reset")):
            res_net = inspect_image("sample.png", "提取", telemetry=tracker2)
        self.assertTrue(is_tool_error(res_net))
        self.assertEqual(res_net.tool_result.status, "error")
        self.assertEqual(tracker2.calls_ledger[0]["status"], "failed")

    def test_streaming_sse_breaks_early_on_degenerate_repetition(self):
        sse_lines = [
            b'data: {"id":"c1","model":"vision-pro","choices":[{"index":0,"delta":{"content":"header "},"finish_reason":null}]}\n\n'
        ] + [
            b'data: {"id":"c1","model":"vision-pro","choices":[{"index":0,"delta":{"content":"13% / "},"finish_reason":null}]}\n\n'
            for _ in range(30)
        ] + [b"data: [DONE]\n\n"]
        with patch("urllib.request.urlopen", return_value=_FakeSSEResponse(sse_lines)):
            resp = request_image_completion(
                self.img_path.read_bytes(),
                "image/png",
                "提取内容",
                "default",
                purpose="image_inspection",
            )
        self.assertEqual(resp["choices"][0]["finish_reason"], "repetition_stopped")
        self.assertLess(len(resp["choices"][0]["message"]["content"]), 120)


if __name__ == "__main__":
    unittest.main()

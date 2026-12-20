"""Unit tests for webpage HTML/Markdown denoising and configurable fetch_page budgets."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

SRC_DIR = Path(__file__).resolve().parent.parent / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules.tool_specs import get_tool_spec
from dsh_modules.web_content_cleaner import (
    DEFAULT_FETCH_PAGE_MAX_CHARS,
    clean_html_to_structured_text,
    clean_markdown_noise,
    extract_preferred_html_fragment,
    truncate_content_with_notice,
)
from dsh_modules.web_tools import fetch_page_detailed, resolve_fetch_page_max_chars


class TestWebContentCleaner(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("DSH_FETCH_PAGE_MAX_CHARS", None)

    def test_extract_prefers_main_over_body_and_strips_nested_chrome(self):
        raw_html = """
        <html>
        <body>
            <header>
                <nav aria-label="Global">
                    <a href="/features">Platform</a>
                    <a href="/copilot">Copilot</a>
                    <a href="/enterprise">Enterprise</a>
                    <span>Skip to content huge site header noise</span>
                </nav>
                <div class="subbar">More header junk</div>
            </header>
            <div role="banner"><p>Banner marketing text that should vanish</p></div>
            <main>
                <nav aria-label="Global">
                    <a href="/pricing">Global nav inside main</a>
                </nav>
                <nav aria-label="Repository">
                    <a href="/org/repo/issues">  Issues   344  </a>
                    <a href="/org/repo/pulls">  Pull requests   1.6k  </a>
                </nav>
                <h1>Open Issues</h1>
                <p>Issue #2392: [Linux/Hyprland] Background mode shortcut bug details are long enough to pass threshold.</p>
                <aside>Sidebar promo noise</aside>
            </main>
            <footer>Copyright footer noise</footer>
        </body>
        </html>
        """
        frag = extract_preferred_html_fragment(raw_html, preferred_tags=("main", "body"))
        self.assertTrue(frag.lstrip().startswith("<main"))

        cleaned = clean_html_to_structured_text(raw_html)
        # Global site chrome & banner/footer/aside must be gone
        self.assertNotIn("Skip to content", cleaned)
        self.assertNotIn("Copilot", cleaned)
        self.assertNotIn("More header junk", cleaned)
        self.assertNotIn("Banner marketing text", cleaned)
        self.assertNotIn("Global nav inside main", cleaned)
        self.assertNotIn("Sidebar promo noise", cleaned)
        self.assertNotIn("Copyright footer noise", cleaned)
        # Real page content & compact repo tab counters survive with normalized whitespace
        self.assertIn("[Issues 344](/org/repo/issues)", cleaned)
        self.assertIn("[Pull requests 1.6k](/org/repo/pulls)", cleaned)
        self.assertIn("### Open Issues", cleaned)
        self.assertIn("Issue #2392", cleaned)

    def test_clean_markdown_noise_strips_html_badges_and_preserves_code_fences(self):
        readme = (
            '<!-- comment -->\n'
            '<h1 align="center">\n'
            '  <picture>\n'
            '    <source media="(prefers-color-scheme: dark)" srcset="logo-dark.png">\n'
            '    <img src="logo-light.png" alt="Logo">\n'
            '  </picture>\n'
            '</h1>\n\n'
            '<p align="center">\n'
            '  <a href="https://example.com/ci"><img src="https://img.shields.io/badge/ci-pass-green" alt="CI"></a>\n'
            '  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT"></a>\n'
            '</p>\n\n'
            '<p align="center"><b>Voice + screen agent for macOS.</b></p>\n\n'
            '```html\n'
            '<picture><img src="keep-inside-code.png"></picture>\n'
            '```\n'
        )
        cleaned = clean_markdown_noise(readme)
        outside_code = cleaned.split("```")[0]
        self.assertNotIn("<!--", outside_code)
        self.assertNotIn("<picture>", outside_code)
        self.assertNotIn("shields.io", outside_code)
        self.assertNotIn("<p align=", outside_code)
        self.assertNotIn("<h1 align=", outside_code)
        self.assertIn("Voice + screen agent for macOS.", outside_code)
        # Fenced HTML sample must stay untouched
        self.assertIn('<picture><img src="keep-inside-code.png"></picture>', cleaned)
        # No dangling empty markdown heading from empty <h1>
        self.assertNotIn("\n#\n", f"\n{cleaned}\n")

    def test_truncate_content_snaps_to_newline_and_reports_flag(self):
        text = "\n".join(f"line {i:03d} payload text" for i in range(100))
        truncated, flag = truncate_content_with_notice(text, 250, label="网页 Markdown")
        self.assertTrue(flag)
        self.assertIn("网页长文本截断提醒", truncated)
        body_only = truncated.split("\n\n[⚠️")[0]
        self.assertLessEqual(len(body_only), 250)
        self.assertTrue(body_only.endswith("payload text"))

        short, short_flag = truncate_content_with_notice("hello world", 250)
        self.assertFalse(short_flag)
        self.assertEqual(short, "hello world")

    def test_policy_and_tool_spec_centralize_fetch_page_budget(self):
        self.assertEqual(DEFAULT_FETCH_PAGE_MAX_CHARS, 12000)
        policy = RuntimePolicy.from_env()
        self.assertEqual(policy.max_fetch_page_chars, 12000)
        spec = get_tool_spec("fetch_page", policy)
        self.assertEqual(spec.max_output_chars, 12000)

        os.environ["DSH_FETCH_PAGE_MAX_CHARS"] = "9000"
        policy_env = RuntimePolicy.from_env()
        self.assertEqual(policy_env.max_fetch_page_chars, 9000)
        self.assertEqual(resolve_fetch_page_max_chars(None), 9000)
        self.assertEqual(resolve_fetch_page_max_chars(8000), 8000)
        self.assertEqual(resolve_fetch_page_max_chars(20000), 9000)
        self.assertEqual(get_tool_spec("fetch_page", policy_env).max_output_chars, 9000)

    @patch("dsh_modules.web_tools.is_safe_web_url", return_value=(True, ""))
    @patch("urllib.request.build_opener")
    def test_raw_github_branch_denoises_and_marks_truncated(self, mock_build_opener, _mock_safe):
        huge_readme = (
            '<h1 align="center"><picture><img src="logo.png"></picture></h1>\n'
            '<p align="center"><a href="ci"><img src="badge.svg"></a></p>\n'
            + ("# Section\n\nUseful documentation line about architecture.\n" * 450)
        ).encode("utf-8")

        mock_resp = MagicMock()
        mock_resp.__enter__.return_value = mock_resp
        mock_resp.read.side_effect = [huge_readme, b""]
        mock_opener = MagicMock()
        mock_opener.open.return_value = mock_resp
        mock_build_opener.return_value = mock_opener

        os.environ["DSH_FETCH_PAGE_MAX_CHARS"] = "2000"
        res = fetch_page_detailed("https://github.com/example/demo")
        self.assertTrue(res.is_success)
        self.assertEqual(res.provenance["backend"], "raw_github")
        self.assertTrue(res.provenance["truncated"])
        self.assertGreater(res.provenance["raw_chars"], res.provenance["cleaned_chars"])
        text = res.render_text()
        self.assertNotIn("<picture>", text)
        self.assertNotIn("<p align=", text)
        self.assertIn("网页长文本截断提醒", text)
        self.assertLessEqual(len(text.split("\n\n[⚠️")[0]), 2000)

    @patch("dsh_modules.web_tools.is_safe_web_url", return_value=(True, ""))
    @patch("urllib.request.build_opener")
    def test_html_main_branch_prefers_main_and_records_truncation(self, mock_build_opener, _mock_safe):
        html_bytes = (
            "<html><body>"
            "<header><nav aria-label='Global'>Skip to content " + ("nav " * 200) + "</nav></header>"
            "<main><h1>Docs</h1>" + ("<p>Meaningful paragraph about setup and runtime.</p>\n" * 80) + "</main>"
            "</body></html>"
        ).encode("utf-8")
        mock_resp = MagicMock()
        mock_resp.__enter__.return_value = mock_resp
        mock_resp.read.side_effect = [html_bytes, b""]
        mock_resp.status = 200
        mock_opener = MagicMock()
        mock_opener.open.return_value = mock_resp
        mock_build_opener.return_value = mock_opener

        os.environ["DSH_FETCH_PAGE_MAX_CHARS"] = "1200"
        res = fetch_page_detailed("https://docs.example.com/guide")
        self.assertTrue(res.is_success)
        self.assertTrue(res.provenance["truncated"])
        text = res.render_text()
        self.assertNotIn("Skip to content", text)
        self.assertIn("### Docs", text)
        self.assertIn("网页长文本截断提醒", text)


if __name__ == "__main__":
    unittest.main()

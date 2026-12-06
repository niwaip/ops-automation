"""Summary cost and receipt-owned completion regressions, without model calls."""
import io
from contextlib import redirect_stdout
from unittest.mock import patch
import tempfile
import unittest

from dsh_modules.summary_context import build_summary_messages
from dsh_modules.tool_result import ToolResult
from dsh_modules.runtime_policy import RuntimePolicy
from dsh_modules import agent_loop


class SummaryDeliveryTests(unittest.TestCase):
    def test_summary_input_excludes_system_prompt_and_bounds_tool_history(self):
        messages = [{'role': 'system', 'content': 'old-system-secret' * 10000}]
        messages += [{'role': 'tool', 'content': 'x' * 50000} for _ in range(30)]
        receipt = ToolResult.success(data={'status': 'published', 'summary': '更新11项',
                   'warnings': ['保留旧预测2.87059 K'], 'published_file': 'result.xlsx'})
        compact = build_summary_messages('本轮用户要求', messages, [receipt])
        self.assertEqual(len(compact), 2)
        self.assertLess(sum(len(m['content']) for m in compact), 22000)
        self.assertNotIn('old-system-secret', str(compact))
        self.assertIn('保留旧预测2.87059 K', str(compact))
        self.assertNotIn('x' * 100, str(compact))

    def test_native_published_receipt_finishes_before_another_model_summary(self):
        reply = {'content': '', 'tool_calls': [{'id': '1', 'type': 'function',
                 'function': {'name': 'execute_spreadsheet_update', 'arguments': '{"plan_id":"p1"}'}}]}
        receipt = ToolResult.success(data={'status': 'published', 'published_file': 'result.xlsx'},
                                     provenance={'tool': 'execute_spreadsheet_update'})
        def dispatch(*a, **kwargs):
            kwargs['execution_evidence'].append(receipt)
            kwargs['outbound_files'].append('{"filePath":"result.xlsx","fileName":"result.xlsx"}')
            return False
        with tempfile.TemporaryDirectory() as root, \
             patch.object(agent_loop, 'WORKSPACE_DIR', root), \
             patch.object(agent_loop, 'call_model_proxy', return_value=reply) as model, \
             patch.object(agent_loop, '_dispatch_tool_calls', side_effect=dispatch), \
             patch('dsh_modules.spreadsheet_update.presentation.render_published_update', return_value='核验通过，保留旧预测2.87059 K。'), \
             patch.object(agent_loop, '_finalize_agent_text', side_effect=AssertionError('no second finalization')), \
             redirect_stdout(io.StringIO()):
            result = agent_loop.run_agent_loop([{'role': 'system', 'content': ''}, {'role': 'user', 'content': '更新工作簿'}],
                model='test', policy=RuntimePolicy(), max_rounds=3, tools=[])
        self.assertEqual(model.call_count, 1)
        self.assertIn('保留旧预测2.87059 K', result.final_text)
        self.assertEqual(len(result.outbound_files), 1)
        self.assertTrue(any(g['guard']=='answer_delivery' and g['action']=='receipt_owned' for g in result.telemetry.guard_decisions))

    def test_summary_preserves_failed_tool_calls_and_user_attachment_status_without_system_secret(self):
        messages = [
            {'role': 'system', 'content': 'old-system-secret'},
            {'role': 'user', 'content': '【当前会话有效附件清单】: report.pdf\nPDF附件[report.pdf|大小:404.5KB|读取:scanned_pdf]\n用户指令：分析'},
            {'role': 'assistant', 'content': None, 'tool_calls': [
                {'id': 'tc1', 'type': 'function', 'function': {'name': 'bash', 'arguments': '{"cmd":"pip install PyMuPDF 2>&1 | tail -3"}'}}
            ]},
            {'role': 'tool', 'content': '[命令执行失败，退出码 1]\n\nSTDOUT:\nExpected sha256 aaa\nGot bbb'},
        ]
        failed = ToolResult.error('shell_command_failed', 'Expected sha256 aaa', provenance={'tool': 'bash'})
        compact = build_summary_messages('分析', messages, [failed])
        self.assertEqual(len(compact), 2)
        self.assertNotIn('old-system-secret', str(compact))
        self.assertIn('pip install PyMuPDF', compact[1]['content'])
        self.assertIn('scanned_pdf', compact[1]['content'])
        self.assertIn('严禁将命令执行/依赖安装错误误判为原附件损坏', compact[0]['content'])

    def test_agent_loop_breaks_after_repeated_pkg_install_failures_and_uses_larger_summary_budget(self):
        seen_max_tokens = []
        seen_summary_user = []

        def fake_proxy(messages, model, tools=None, max_tokens=None, **kwargs):
            if tools is None:
                seen_max_tokens.append(max_tokens)
                seen_summary_user.append(messages[-1]['content'])
                return {'content': '在线依赖安装失败，原附件未损坏。', 'tool_calls': [], 'finish_reason': 'stop', 'usage': {}}
            return {
                'content': '',
                'tool_calls': [{
                    'id': f'tc_{len(seen_max_tokens)}',
                    'type': 'function',
                    'function': {'name': 'bash', 'arguments': '{"cmd":"pip install pymupdf"}'},
                }],
                'finish_reason': 'tool_calls',
                'usage': {},
            }

        pkg_err = ToolResult.error(
            'shell_command_failed',
            'pip install failed',
            provenance={'tool': 'bash'},
            error_details={'exit_code': 1, 'pkg_install_failed': True},
        )
        tools = [{'type': 'function', 'function': {'name': 'bash', 'parameters': {'type': 'object'}}}]
        messages = [{'role': 'system', 'content': 'sys'}, {'role': 'user', 'content': 'PDF附件[a.pdf|读取:scanned_pdf]\n用户指令：分析'}]
        with tempfile.TemporaryDirectory() as root, \
             patch.object(agent_loop, 'WORKSPACE_DIR', root), \
             patch.object(agent_loop, 'call_model_proxy', side_effect=fake_proxy) as proxy_mock, \
             patch.object(agent_loop, 'execute_tool', return_value=pkg_err), \
             redirect_stdout(io.StringIO()):
            res = agent_loop.run_agent_loop(
                messages, model='test', policy=RuntimePolicy(), max_rounds=8, tools=tools, user_prompt='分析'
            )
        # 3 failed bash rounds + 1 final_summary = 4 calls (not 8!)
        self.assertEqual(proxy_mock.call_count, 4)
        self.assertEqual(seen_max_tokens, [2400])
        self.assertIn('pip install pymupdf', seen_summary_user[0])
        self.assertIn('原附件未损坏', res.final_text)

    def test_summary_dedups_repeated_vision_receipts_and_propagates_truncation_and_contract_validation(self):
        from dsh_modules.analysis_contract import build_analysis_contract
        from dsh_modules.final_answer import finalize_agent_text
        from dsh_modules.telemetry import TelemetryStats

        prompt = '用structured-report 分析 2024年6月当月，NVMC合计的生产、销售、订单、在库和剩余订单各是多少台？它们的年计差、前回差以及在库/剩余订单月数分别是多少？'
        contract = build_analysis_contract(prompt)
        self.assertTrue(contract.has_metrics)
        self.assertIn('在库月数', contract.get_metric_names())
        self.assertIn('剩余订单月数', contract.get_metric_names())
        self.assertIn('年计差', contract.get_metric_names())

        ev = [
            ToolResult.success(data='top_header_ok', provenance={'tool': 'vision_inspect', 'file_path': 'top_header.png'}),
            ToolResult.success(data='legend_ok', provenance={'tool': 'vision_inspect', 'file_path': 'legend.png'}),
            ToolResult.success(data='summary_ok', provenance={'tool': 'vision_inspect', 'file_path': 'summary.png'}),
            ToolResult.success(data='stub_ok', provenance={'tool': 'vision_inspect', 'file_path': 'stub.png'}),
            ToolResult.success(data='r1', provenance={'tool': 'vision_inspect', 'file_path': 'a.png'}),
            ToolResult.success(data='r2', provenance={'tool': 'vision_inspect', 'file_path': 'b.png'}),
            ToolResult.success(data='cached_stub', provenance={'tool': 'vision_inspect', 'file_path': 'stub.png', 'cached': True}),
            ToolResult.error('shell_command_failed', 'missing draft', provenance={'tool': 'bash'}),
        ]
        compact = build_summary_messages(prompt, [{'role': 'user', 'content': prompt}], ev)
        self.assertIn('top_header_ok', compact[1]['content'])
        self.assertIn('legend_ok', compact[1]['content'])

        # Different crop_boxes on the same page_1.png must NOT overwrite each other
        same_file_crops = [
            ToolResult.success(data='header_crop_ok', provenance={'tool': 'vision_inspect', 'file_path': '/workspace/page_1.png', 'crop_box': [0.1, 0.1, 0.9, 0.2]}),
            ToolResult.success(data='row_crop_ok', provenance={'tool': 'vision_inspect', 'file_path': '/workspace/page_1.png', 'crop_box': [0.0, 0.2, 0.5, 0.3]}),
        ]
        compact_crops = build_summary_messages(prompt, [{'role': 'user', 'content': prompt}], same_file_crops)
        self.assertIn('header_crop_ok', compact_crops[1]['content'])
        self.assertIn('row_crop_ok', compact_crops[1]['content'])

        tracker = TelemetryStats()
        seen_max = []

        def fake_call(msgs, model, max_tokens=None, **kwargs):
            seen_max.append(max_tokens)
            return {'content': '24年Q1生产 134,098 台，零售 879,133 台。', 'finish_reason': 'length', 'usage': {}}

        with tempfile.TemporaryDirectory() as root:
            final_text, _ = finalize_agent_text(
                '',
                [{'role': 'user', 'content': prompt}],
                'default',
                RuntimePolicy(),
                None,
                False,
                ['bash:triage'],
                False,
                tracker,
                last_user_prompt=prompt,
                execution_evidence=ev,
                call_model=fake_call,
                workspace_dir=root,
                max_agent_rounds=8,
                max_spreadsheet_rounds=8,
            )
        self.assertGreaterEqual(seen_max[0], 4096)
        self.assertIn('输出截断提醒', final_text)
        self.assertIn('指标核算未完成声明', final_text)
        self.assertEqual(tracker.answer_validation.get('status'), 'incomplete')
        self.assertEqual(tracker.answer_validation.get('reason'), 'missing_metrics')


if __name__ == '__main__': unittest.main()

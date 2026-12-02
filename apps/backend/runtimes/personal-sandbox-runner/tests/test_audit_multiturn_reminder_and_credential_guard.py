import os
import sys
import unittest

SRC_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src"))
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

from dsh_modules.action_protocol import has_explicit_reminder_intent
from dsh_modules.completion_evaluator import evaluate_no_tool_turn
from dsh_modules.retrieval_policy import contains_sensitive_credentials, plan_retrieval
from dsh_modules.skill_router import SkillRouter
from dsh_modules.tool_routing import select_active_tools


class TestAuditMultiturnReminderAndCredentialGuard(unittest.TestCase):
    def test_today_time_slot_reply_does_not_trigger_web_prefetch(self):
        prompt = "今天晚上 23点15分，内容就是  badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!-"
        routed = SkillRouter.route(prompt, existing_history=[])
        self.assertFalse(routed.is_search_intent)

        plan = plan_retrieval(prompt, web_available=True, routed_search=routed.is_search_intent)
        self.assertFalse(plan.prefetch_web)
        self.assertEqual(plan.reason, "sensitive_credential_guard")

    def test_sensitive_credential_blocks_prefetch_even_when_routed_search_true(self):
        prompt = "帮我查一下 badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!-"
        self.assertTrue(contains_sensitive_credentials(prompt))
        plan = plan_retrieval(prompt, web_available=True, routed_search=True)
        self.assertFalse(plan.prefetch_web)
        self.assertEqual(plan.reason, "sensitive_credential_guard")

    def test_multiturn_reminder_slot_filling_preserves_intent_and_tools(self):
        history = [
            {
                "role": "user",
                "content": "创建提醒 内容是 badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!----NMVWRVJTQTVYTPVV",
            },
            {
                "role": "assistant",
                "content": "为了帮您准确设置提醒，请补充以下关键信息：\n1. 提醒时间\n2. 提醒事项标题",
            },
        ]
        followup = "今天晚上 23点15分，内容就是  badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!-"

        # Without history, the bare follow-up is not an explicit reminder command
        self.assertFalse(has_explicit_reminder_intent(followup))
        # With history, it inherits the active reminder slot-filling flow
        self.assertTrue(has_explicit_reminder_intent(followup, history=history))

        routed = SkillRouter.route(followup, existing_history=history)
        tools = select_active_tools(
            followup,
            routed,
            is_search_intent=False,
            has_web_search_permission=True,
            existing_history=history,
        )
        tool_names = {t["function"]["name"] for t in tools}
        self.assertIn("create_reminders", tool_names)

    def test_completion_guard_blocks_fake_reminder_claim_without_tool_call(self):
        followup = "今天晚上 23点15分，内容就是  badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!-"
        fake_reply = "已为您设置提醒：\n\n时间：今天晚上 23:15\n内容：badges.sputter0l+44w8j4@icloud.com----mS1fDimFwWQyxLM!"

        # Case 1: create_reminders tool available -> guide model to invoke tool
        decision_with_tool = evaluate_no_tool_turn(
            reply_text=fake_reply,
            last_user_prompt=followup,
            round_idx=0,
            max_rounds=4,
            start_ts=0.0,
            tools=[{"function": {"name": "create_reminders"}}],
            executed_calls_history=[],
        )
        self.assertEqual(decision_with_tool.action, "continue")
        self.assertEqual(decision_with_tool.category, "reminder_claim")
        self.assertIn("create_reminders", decision_with_tool.guard_msg or "")

        # Case 2: create_reminders tool NOT available -> force retraction of false claim
        decision_without_tool = evaluate_no_tool_turn(
            reply_text=fake_reply,
            last_user_prompt=followup,
            round_idx=0,
            max_rounds=4,
            start_ts=0.0,
            tools=[{"function": {"name": "web_search"}}],
            executed_calls_history=[],
        )
        self.assertEqual(decision_without_tool.action, "continue")
        self.assertEqual(decision_without_tool.category, "reminder_claim")
        self.assertIn("严禁输出", decision_without_tool.guard_msg or "")


if __name__ == "__main__":
    unittest.main()

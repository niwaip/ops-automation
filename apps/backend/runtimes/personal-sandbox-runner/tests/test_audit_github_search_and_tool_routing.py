import unittest
from dsh_modules.retrieval_policy import plan_retrieval
from dsh_modules.tool_routing import select_active_tools
from dsh_modules.action_protocol import detect_retrieval_mismatch_disclaimer


class SkillResStub:
    def __init__(self, is_generate_intent=False, is_inspect_intent=False, is_search_intent=False,
                 is_research_intent=False, is_knowledge_intent=False, is_send_intent=False,
                 deliverables=None, admission=None):
        self.is_generate_intent = is_generate_intent
        self.is_inspect_intent = is_inspect_intent
        self.is_search_intent = is_search_intent
        self.is_research_intent = is_research_intent
        self.is_knowledge_intent = is_knowledge_intent
        self.is_send_intent = is_send_intent
        self.deliverables = deliverables or []
        self.admission = admission or {"output_mode": "conversation"}
        self.skill_id = None
        self.skill_context = ""
        self.is_ppt_intent = False
        self.is_design_intent = False
        self.is_docx_intent = False
        self.is_office_intent = False
        self.is_guide_intent = False


class TestAuditGithubSearchAndToolRouting(unittest.TestCase):
    def test_github_skills_query_triggers_public_technical_prefetch(self):
        prompt = "在github上有它出的mattpocockskills，查看具体内容"
        resolved_query = "在github上有Matt Pocock出的mattpocockskills，查看具体内容"

        plan = plan_retrieval(prompt, web_available=True, resolved_query=resolved_query)

        self.assertTrue(plan.web_allowed, "应允许网络访问")
        self.assertTrue(plan.prefetch_web, "公开技术仓库查看应触发前置联网预取 (prefetch_web)")
        self.assertEqual(plan.reason, "public_technical", "规划原因应为 public_technical")

    def test_tool_routing_preserves_web_tools_in_conversation_mode_when_permission_granted(self):
        prompt = "在github上有它出的mattpocockskills，查看具体内容"
        skill_res = SkillResStub(admission={"output_mode": "conversation"})

        tools = select_active_tools(
            prompt=prompt,
            skill_res=skill_res,
            is_search_intent=False,  # 即使 prefetch 未判定，按需也应赋予网络工具
            has_web_search_permission=True,
        )

        tool_names = {t.get("function", {}).get("name") for t in tools}
        self.assertIn("web_search", tool_names, "具备联网权限时应包含 web_search 工具")
        self.assertIn("fetch_page", tool_names, "具备联网权限时应包含 fetch_page 工具")

    def test_tool_routing_preserves_web_tools_in_inspect_intent_when_permission_granted(self):
        prompt = "详细查看 milind-soni/OpenMausBot —"
        skill_res = SkillResStub(is_inspect_intent=True, admission={"output_mode": "conversation"})
        skill_res.requires_execution = False
        skill_res.source_formats = []

        tools = select_active_tools(
            prompt=prompt,
            skill_res=skill_res,
            is_search_intent=False,
            has_web_search_permission=True,
        )

        tool_names = {t.get("function", {}).get("name") for t in tools}
        self.assertIn("web_search", tool_names, "只读查看意图且具备联网权限时应包含 web_search 工具")
        self.assertIn("fetch_page", tool_names, "只读查看意图且具备联网权限时应包含 fetch_page 工具")

    def test_tool_routing_blocks_web_tools_when_network_forbidden(self):
        prompt = "详细查看 milind-soni/OpenMausBot，不要联网查询"
        skill_res = SkillResStub(is_inspect_intent=True, admission={"output_mode": "conversation"})
        skill_res.requires_execution = False
        skill_res.source_formats = []

        tools = select_active_tools(
            prompt=prompt,
            skill_res=skill_res,
            is_search_intent=False,
            has_web_search_permission=True,
        )

        tool_names = {t.get("function", {}).get("name") for t in tools}
        self.assertNotIn("web_search", tool_names, "用户明确禁止联网时应排除 web_search 工具")
        self.assertNotIn("fetch_page", tool_names, "用户明确禁止联网时应排除 fetch_page 工具")

    def test_detect_retrieval_mismatch_disclaimer_catches_network_disabled_excuse(self):
        disclaimer = "由于当前环境未启用联网工具（无法访问 GitHub 外部网站），我无法实时抓取该 Repository 的具体代码和 README 内容。"
        self.assertTrue(
            detect_retrieval_mismatch_disclaimer(disclaimer),
            "应识别'未启用联网工具'与'无法实时抓取'的推诿并触发纠错拦截"
        )


if __name__ == "__main__":
    unittest.main()

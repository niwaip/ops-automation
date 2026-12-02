import os
import unittest
from unittest.mock import patch, Mock

from dsh_modules.personal_knowledge_search import GENERIC_AI_TERMS, _has_distinct_entity_overlap
from dsh_modules.skill_router import extract_query_features
from dsh_modules.retrieval_policy import plan_retrieval
from dsh_modules.tools import execute_tool


class AuditFixesAndKnowledgeToggleTests(unittest.TestCase):
    def test_generic_ai_terms_filter_common_inquiry_terms(self):
        query = '详细查看 milind-soni/OpenMausBot —'
        features = extract_query_features(query)
        distinctive = [f.lower() for f in features if f.lower() not in GENERIC_AI_TERMS and len(f) >= 2]
        self.assertEqual(distinctive, ['milind-soni', 'openmausbot'])
        # NetBox / unrelated documents must NOT match
        unrelated_doc_name = 'NetBox Docker版本官方安装部署与环境配置.md'
        unrelated_doc_content = '## 详细部署步骤\n- 前置依赖：确保主机已安装 Docker...'
        self.assertFalse(_has_distinct_entity_overlap(query, unrelated_doc_name, unrelated_doc_content))

    def test_read_file_intelligently_redirects_url_to_fetch_page(self):
        with patch('dsh_modules.tools.fetch_page', return_value='<title>OpenMausBot</title>') as mock_fetch:
            res = execute_tool('read_file', {
                'file_path': 'https://github.com/milind-soni/OpenMausBot',
                'end_line': '300',
            })
            mock_fetch.assert_called_once_with('https://github.com/milind-soni/OpenMausBot', deadline=None)
            self.assertEqual(res, '<title>OpenMausBot</title>')

    def test_knowledge_toggle_policy_default_and_flags(self):
        # 1. When knowledge_available is explicitly False -> personal_allowed must be False
        plan_off = plan_retrieval('AI网关如何部署', web_available=True, knowledge_available=False)
        self.assertFalse(plan_off.personal_allowed)

        # 2. When knowledge_available is explicitly True -> personal_allowed must be True
        plan_on = plan_retrieval('AI网关如何部署', web_available=True, knowledge_available=True)
        self.assertTrue(plan_on.personal_allowed)

        # 3. Controlled via environment variable DSH_KNOWLEDGE_ENABLED
        with patch.dict(os.environ, {'DSH_KNOWLEDGE_ENABLED': '0'}):
            plan_env_off = plan_retrieval('AI网关如何部署', web_available=True)
            self.assertFalse(plan_env_off.personal_allowed)

        with patch.dict(os.environ, {'DSH_KNOWLEDGE_ENABLED': '1'}):
            plan_env_on = plan_retrieval('AI网关如何部署', web_available=True)
            self.assertTrue(plan_env_on.personal_allowed)

    def test_scan_knowledge_blocked_when_knowledge_disabled(self):
        with patch.dict(os.environ, {'DSH_KNOWLEDGE_ENABLED': '0'}):
            res = execute_tool('knowledge_search', {'query': 'test'})
            self.assertIn('未开启知识库检索选项', res)


if __name__ == '__main__':
    unittest.main()

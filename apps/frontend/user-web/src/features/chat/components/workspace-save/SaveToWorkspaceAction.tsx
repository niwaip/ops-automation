import { useState, useMemo } from 'react';
import {
  BookOutlined,
  CheckCircleOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import { App, Button, Tooltip } from 'antd';
import { useMutation, useQueryClient } from 'react-query';
import { useNavigate } from 'react-router-dom';
import type { ChatMessage } from '@ops/user-core';
import { workspaceApi, type SaveTextNoteDto } from '../../../../api/workspace';
import { parseMessageContent } from '../../lib/messageContent';
import { resolveMessageExecutionId } from '../../lib/taskStatus';

interface SaveToWorkspaceActionProps {
  message: ChatMessage;
  userQuery?: string;
  contextMessages?: ChatMessage[];
}

export function SaveToWorkspaceAction({
  message,
  userQuery,
  contextMessages,
}: SaveToWorkspaceActionProps) {
  const { message: toast } = App.useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [savedNodeId, setSavedNodeId] = useState<string | null>(null);

  const executionId = resolveMessageExecutionId(message);
  const parsedContent = parseMessageContent(message.content);
  const plainContent = (message.role === 'assistant' ? parsedContent.answer : message.content).trim();

  // 提取原始结构化结果或原始数据（严格过滤底层系统监控/运行耗时等纯 APM 遥测垃圾数据）
  const rawResult = useMemo(() => {
    const candidate =
      message.metadata?.normalizedResult?.structuredData ??
      message.metadata?.finalResultData ??
      message.metadata?.finalResult;

    if (!candidate || typeof candidate !== 'object') return undefined;

    // 若对象仅包含 internal 遥测属性，则不当作业务佐证数据
    const keys = Object.keys(candidate);
    const isPureTelemetry = keys.every((k) =>
      ['mode', 'usage', 'sandbox', 'answerStatus', 'traceId', 'metrics'].includes(k)
    );
    return isPureTelemetry ? undefined : candidate;
  }, [message.metadata]);

  // 智能提取基础标题
  const defaultTitle = useMemo(() => {
    // 1. 若元数据中已有明确结果标题
    if (message.metadata?.resultTitle?.trim()) {
      return message.metadata.resultTitle.trim();
    }

    // 2. 优先从正文或摘要的第一级/第二级 Markdown 标题中提取真实业务主题
    const searchContent = plainContent || message.metadata?.finalSummary || '';
    if (searchContent) {
      const lines = searchContent.split('\n').map((l) => l.trim()).filter(Boolean);
      for (const line of lines.slice(0, 8)) {
        const hMatch = line.match(/^#{1,3}\s+(.+)$/);
        if (hMatch) {
          const cand = hMatch[1]
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/^[#\-*>\s]+/, '')
            .replace(/\s+/g, ' ')
            .trim();
          const strippedLeadingDecor = cand.replace(/^[^\p{L}\p{N}]+/u, '').trim();
          if (
            cand.length >= 3 &&
            !/^(?:核心要点与记录|核心要点|要点总结|核心定位对比|核心结论|对比分析|详细对比|总结建议|目录|引言|概述|总结|归纳|简介|详情)$/.test(
              strippedLeadingDecor
            )
          ) {
            return cand.length > 35 ? `${cand.slice(0, 35)}` : cand;
          }
        }
      }
    }

    // 3. 从用户提问中清洗噪音提示动词后提取规范主题
    if (userQuery?.trim()) {
      const q = userQuery
        .trim()
        .replace(/^【当前(?:轮次用户上传附件|会话有效附件清单)】:[^\n]+(?:（[^）]+）)?\s*(?:用户指令[：:])?/, '')
        .replace(/^(?:请问|请帮我|帮我|麻烦|查看|查询|看一下|查一下|找一下|检索|搜索|阅读|浏览|评估|分析|总结|归纳)\s*/, '')
        .replace(/[？?。！!]$/, '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .trim();
      if (q.length >= 3) {
        // 如果当前提问为代词式短追问（如“支持ubuntu吗”），尝试回溯前序问题寻找主语实体
        if (/^(?:支持|那|如何|怎么|为什么|性能|原理|对比|评价|效果)/.test(q) && Array.isArray(contextMessages)) {
          const targetIdx = contextMessages.findIndex((m) => m.id === message.id);
          const searchRange = targetIdx >= 0 ? contextMessages.slice(0, targetIdx) : contextMessages;
          for (let i = searchRange.length - 1; i >= 0; i--) {
            if (searchRange[i]?.role === 'user') {
              const prevQ = (searchRange[i]?.content || '')
                .replace(/^(?:请问|请帮我|帮我|麻烦|查看|查询|看一下|查一下|找一下|检索|搜索)\s*/, '')
                .replace(/[？?。！!]$/, '')
                .trim();
              if (prevQ && prevQ.length >= 2 && !/^(?:支持|那|如何|怎么)/.test(prevQ)) {
                const combined = `${prevQ.slice(0, 18)}_${q.slice(0, 16)}`;
                return combined.replace(/[\\/:*?"<>|]/g, '_');
              }
            }
          }
        }
        return q.length > 30 ? `${q.slice(0, 30)}` : q;
      }
    }

    if (message.metadata?.finalSummary?.trim()) {
      const firstLine = message.metadata.finalSummary.trim().split('\n')[0].replace(/^[#\-*>\s]+/, '');
      return firstLine.length > 30 ? `${firstLine.slice(0, 30)}` : firstLine;
    }

    const date = new Date().toISOString().slice(0, 10);
    return `业务成果总结_${date}`;
  }, [message.metadata?.resultTitle, message.metadata?.finalSummary, userQuery, plainContent, contextMessages, message.id]);

  // 智能内容感知初始标签提取（坚决剔除“AI沉淀/知识候选/问答沉淀”等无意义纯占位词，即时提取真实专有名词与技术类型）
  const defaultTags = useMemo(() => {
    const tagsSet = new Set<string>();
    const textToAnalyze = `${userQuery || ''} ${defaultTitle || ''} ${plainContent.slice(0, 400)}`;

    const JUNK_ENG = new Set([
      'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'view', 'show', 'get', 'post', 'have',
      'will', 'can', 'not', 'markdown', 'md', 'pdf', 'doc', 'docx', 'pptx', 'ppt', 'xlsx', 'xls', 'html',
      'txt', 'json', 'csv', 'yaml', 'yml', 'based', 'thorough', 'review', 'entire', 'summary', 'note',
      'please', 'user', 'assistant', 'content', 'page', 'also', 'more', 'about', 'some', 'what', 'when'
    ]);

    // 1. 提取英文专有名词与技术实体 (如 DeepSeek, Harness, DSH, Docker, API, Python, Node, Web)
    const engEntities = textToAnalyze.match(/\b[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*\b/g) || [];
    for (const ent of engEntities) {
      const lower = ent.toLowerCase();
      if (
        ent.length >= 2 &&
        !/^\d+$/.test(ent) &&
        !JUNK_ENG.has(lower)
      ) {
        if (/^[A-Z][a-zA-Z0-9]+$/.test(ent) || /^[A-Z]{2,}$/.test(ent)) {
          tagsSet.add(ent);
        }
      }
      if (tagsSet.size >= 3) break;
    }

    // 2. 提取中文核心业务关键词与动作分类
    const KEYWORD_PATTERNS = [
      { pattern: /(?:安装|部署|配置|环境|初始化)/, tag: '安装配置' },
      { pattern: /(?:调研|方案|剖析|选型|对比)/, tag: '技术调研' },
      { pattern: /(?:排错|报错|故障|修复|诊断)/, tag: '运维排错' },
      { pattern: /(?:接口|API|SDK|联调|协议)/, tag: '接口集成' },
      { pattern: /(?:性能|时延|压测|优化|基准)/, tag: '性能优化' },
      { pattern: /(?:数据|报表|指标|统计|分析)/, tag: '数据分析' },
      { pattern: /(?:规范|指南|文档|手册|教程)/, tag: '使用指南' },
    ];
    for (const kp of KEYWORD_PATTERNS) {
      if (kp.pattern.test(textToAnalyze)) {
        tagsSet.add(kp.tag);
      }
      if (tagsSet.size >= 4) break;
    }

    // 3. 关联使用的特定技能
    if (message.metadata?.skillUsed) {
      tagsSet.add(message.metadata.skillUsed);
    }

    if (tagsSet.size === 0) {
      tagsSet.add(message.metadata?.mode === 'task' ? '任务交付' : '技术笔记');
    }

    return Array.from(tagsSet).slice(0, 5);
  }, [userQuery, defaultTitle, plainContent, message.metadata?.mode, message.metadata?.skillUsed]);

  // 默认归档目录（工作模式保存到任务成果，个人模式保存到沙盒保存内容）
  const isTaskMode = message.metadata?.mode === 'task' || Boolean(executionId);
  const defaultFolderPath = useMemo(() => {
    return isTaskMode ? '工作任务成果 (tasks)' : '沙盒保存内容 (saved)';
  }, [isTaskMode]);

  // 一键异步保存 Mutation，无需用户干预
  const saveMutation = useMutation(
    async () => {
      let summaryText = message.metadata?.finalSummary?.trim() || plainContent;
      if (plainContent.includes('![') && !summaryText.includes('![')) {
        const imgMatches = plainContent.match(/!\[.*?\]\(.*?\)/g);
        if (imgMatches && imgMatches.length > 0) {
          summaryText = `${summaryText}\n\n${imgMatches.join('\n\n')}`;
        }
      }
      if (plainContent.includes('```html') && !summaryText.includes('```html')) {
        const htmlMatch = plainContent.match(/```html[\s\S]*?```/);
        if (htmlMatch) {
          summaryText = `${summaryText}\n\n${htmlMatch[0]}`;
        }
      }

      // 提取目标轮次周围的上下文流（包含前序回溯与紧邻后续，供后台进行同主题范围识别）
      let cleanedContext: Array<{ id?: string; role: string; content: string; timestamp?: string }> | undefined;
      if (Array.isArray(contextMessages) && contextMessages.length > 0) {
        const targetIdx = contextMessages.findIndex((m) => m.id === message.id);
        const sliceEnd = targetIdx >= 0 ? Math.min(contextMessages.length, targetIdx + 5) : contextMessages.length;
        const sliceStart = Math.max(0, targetIdx >= 0 ? targetIdx - 25 : 0);
        const candidateSlice = contextMessages.slice(sliceStart, sliceEnd);

        cleanedContext = candidateSlice.map((m) => {
          const parsed = parseMessageContent(m.content);
          return {
            id: m.id,
            role: m.role,
            content: (m.role === 'assistant' ? parsed.answer : m.content).trim(),
            timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : undefined,
          };
        });
      }

      const dto: SaveTextNoteDto = {
        title: defaultTitle,
        content: summaryText,
        tags: defaultTags,
        folderPath: defaultFolderPath,
        type: message.metadata?.mode === 'task' ? 'task_result' : 'qa_note',
        userQuery: userQuery?.trim(),
        sessionId: message.sessionId,
        messageId: message.id,
        targetMessageId: message.id,
        contextMessages: cleanedContext,
        executionId: executionId || undefined,
        skillUsed: message.metadata?.skillUsed,
        aiModel: (message.metadata as any)?.aiModel || (message.metadata as any)?.modelId,
        rawResultData: rawResult || (plainContent !== summaryText ? { fullContent: plainContent } : undefined),
      };
      return await workspaceApi.saveTextNote(dto);
    },
    {
      onSuccess: (savedNode) => {
        setSavedNodeId(savedNode.id);
        void queryClient.invalidateQueries('my-workspaces');
        void queryClient.invalidateQueries('workspace-nodes');

        const targetDesc = isTaskMode
          ? '工作任务成果已创建专属文件夹并归档！'
          : '已在个人空间「沙盒保存内容」下创建专属文件夹！';

        void toast.success(
          <span>
            {targetDesc} AI 正在后台自动提炼总结并归集所有生成资产。
            <Button
              type="link"
              size="small"
              style={{ padding: 0, marginLeft: 8 }}
              onClick={() => navigate('/workspaces')}
            >
              前往资料空间查看
            </Button>
          </span>,
          5
        );
      },
      onError: (err: any) => {
        void toast.error(err.message || '保存至资料空间失败');
      },
    }
  );

  // 已保存状态
  if (savedNodeId) {
    return (
      <Tooltip title="已归档为专属文件夹（AI 后台智能提炼与资产归集中，点击前往资料空间查看）">
        <Button
          type="text"
          size="small"
          icon={<CheckCircleOutlined style={{ color: '#52c41a' }} />}
          onClick={() => navigate('/workspaces')}
          className="chat-action-btn chat-action-btn-icon"
          aria-label="已保存至资料空间"
        />
      </Tooltip>
    );
  }

  // 保存中状态
  if (saveMutation.isLoading) {
    return (
      <Tooltip title="正在保存并启动 AI 后台提炼...">
        <Button
          type="text"
          size="small"
          icon={<LoadingOutlined spin />}
          className="chat-action-btn chat-action-btn-icon"
          aria-label="正在保存至资料空间"
          disabled
        />
      </Tooltip>
    );
  }

  // 默认可点击状态：一键保存
  return (
    <Tooltip title="保存此主题成果到资料空间（AI 自动识别同主题多轮上下文并提炼归档）">
      <Button
        type="text"
        size="small"
        icon={<BookOutlined />}
        disabled={saveMutation.isLoading || Boolean(savedNodeId)}
        onClick={() => {
          if (!saveMutation.isLoading && !savedNodeId) {
            saveMutation.mutate();
          }
        }}
        className="chat-action-btn chat-action-btn-icon"
        aria-label="保存到资料空间"
      />
    </Tooltip>
  );
}

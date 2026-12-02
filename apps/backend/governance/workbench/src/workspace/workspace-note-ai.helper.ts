import * as path from 'path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import {
  WORKBENCH_PRISMA,
  WorkbenchPrismaPort,
  getAiOrchestratorUrl,
  getInternalServiceHeaders,
} from '../ports';
import { STORAGE_DRIVER, type StorageDriver } from './storage/storage-driver.interface';
import { WorkspaceContentIndexerService } from './workspace-content-indexer.service';
import { WorkspaceDigestService } from './workspace-digest.service';
import type { SaveTextNoteDto, WorkspaceFileDigest } from './dto/workspace.dto';
import type { SyncedArtifactInfo } from './workspace-artifact-sync.helper';

export interface RefineFolderAndNoteParams {
  folderNodeId: string;
  baseFolderId: string | null;
  currentFolderName: string;
  noteNodeId: string;
  noteStorageKey: string;
  currentNoteFileName: string;
  dto: SaveTextNoteDto;
  userId: string;
  workspace: any;
  syncedArtifacts: SyncedArtifactInfo[];
}

@Injectable()
export class WorkspaceNoteAiHelper {
  private readonly logger = new Logger(WorkspaceNoteAiHelper.name);

  constructor(
    @Inject(WORKBENCH_PRISMA) private readonly prisma: WorkbenchPrismaPort,
    @Inject(STORAGE_DRIVER) private readonly storage: StorageDriver,
    private readonly contentIndexer: WorkspaceContentIndexerService,
    private readonly digestService: WorkspaceDigestService
  ) {}

  /**
   * 后台异步调用 LLM 综合分析会话内容与归集资产，规范命名文件夹并精炼重构总结笔记
   */
  public async refineFolderAndNoteWithAi(params: RefineFolderAndNoteParams): Promise<void> {
    const {
      folderNodeId,
      baseFolderId,
      currentFolderName,
      noteNodeId,
      noteStorageKey,
      dto,
      workspace,
      userId,
      syncedArtifacts,
    } = params;

    try {
      this.logger.log(
        `Starting background AI refinement for folder: ${folderNodeId} and note: ${noteNodeId}`
      );
      const aiOrchestratorUrl = getAiOrchestratorUrl();

      const userQuestion = dto.userQuery?.trim() || '（用户未显式提问）';
      const rawContent = dto.content.trim();
      const rawDataText = dto.rawResultData
        ? typeof dto.rawResultData === 'string'
          ? dto.rawResultData
          : JSON.stringify(dto.rawResultData, null, 2)
        : null;

      const artifactsSummaryList = syncedArtifacts.map((a) => `${a.name} (${a.mimeType})`);
      const artifactsContext =
        artifactsSummaryList.length > 0
          ? `【已生成的交付资产与文件清单】:\n${artifactsSummaryList.map((item) => `- ${item}`).join('\n')}`
          : '【已生成的交付资产与文件清单】: 无额外独立文件';

      const now = new Date();
      const dateTag = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;

      // 智能判定是否存在多轮候选上下文流
      const hasMultiTurnContext = Array.isArray(dto.contextMessages) && dto.contextMessages.length > 1;

      let contextFlowText = '';
      if (hasMultiTurnContext) {
        contextFlowText = (dto.contextMessages || [])
          .map((msg, idx) => {
            const isTarget =
              (dto.targetMessageId && msg.id === dto.targetMessageId) ||
              (!dto.targetMessageId && idx === dto.contextMessages!.length - 1);
            const targetMarker = isTarget ? ' 🎯【用户当前选中的保存目标轮次】' : '';
            const roleLabel =
              msg.role === 'user' ? '用户提问' : msg.role === 'assistant' ? 'AI回答' : '系统说明';
            const trimmedContent =
              msg.content.length > 3500
                ? `${msg.content.slice(0, 3400)}\n...(内容较长，略)...`
                : msg.content;
            return `### 轮次 [${idx + 1}] (${roleLabel})${targetMarker}\n${trimmedContent}`;
          })
          .join('\n\n');
      }

      const prompt = hasMultiTurnContext
        ? [
            '你是一个企业级 AI 智能运维与知识资产工程师。',
            '用户在一段包含多轮交互的长会话中，针对特定的一轮回答（已标记为 🎯【用户当前选中的保存目标轮次】）点击了【保存到知识库】。',
            '在真实会话中，可能会穿插探讨多个不同的技术或业务主题（例如：a1 a2 探讨环境部署，b1 b2 b3 深入研讨特定工具特性，c1 c2 调试容器构建）。',
            '',
            '请严格执行以下两阶段工作法完成知识归档与重构：',
            '【第一阶段：智能识别目标主题范围（Topic Boundary Detection）】',
            '- 以 🎯【用户当前选中的保存目标轮次】为核心锚点进行语境探测与指代消解。',
            '- 向前（及向后）回溯，精准圈定与目标轮次探讨【同一核心产品/技术方案/业务任务】的连续轮次（例如若目标轮次追问“支持ubuntu系统吗”，需识别其承接上一轮该工具的定义，将其与前序关于该工具的特性、对比评测聚合为同一主题）。',
            '- 【严格剔除不相干上下文】：如果更早前或后续存在转移话题的讨论（如与该工具无关的其它任务），坚决将其剔除，严禁将无关主题拼凑进本报告！',
            '',
            '【第二阶段：同主题深度综合提炼（Full-Topic Synthesis）】',
            '- 仅针对识别出的同主题上下文范围，将其系统性整合为一份结构清晰、高浓度的 Markdown 沉淀文档。',
            '- 报告中必须完整涵盖该主题的背景定义、核心特性、架构工作原理、评测对比数据，以及后续追问中的系统兼容性、落地细节与解决方案。',
            '- 严禁输出只有片段结论的断章报告，确保即便未阅读前序对话的读者也能获得对该主题的完整全貌认知。',
            '',
            `【当前日期标签】: ${dateTag}`,
            '【会话上下文轮次序列】:',
            contextFlowText,
            '',
            artifactsContext,
            '',
            rawDataText ? `【底层原始执行数据】:\n${rawDataText.slice(0, 8000)}` : '',
            '',
            '请严格输出合法 JSON（不要输出 markdown 代码块以外的冗余文本），JSON 结构定义如下：',
            '{',
            `  "folderName": "规范命名的专属文件夹名称。必须严格遵守格式：${dateTag}_[分类标签]_[核心业务主题]，例如：${dateTag}_技术调研_DeepSeek Harness安装配置指南，或者 ${dateTag}_架构设计_分布式工作流编排方案。分类为2~4个汉字，核心主题为6~20个汉字，不要有特殊符号",`,
            '  "title": "高度凝练、结构清晰的中文文档标题（不超过 30 个字，包含关键实体与事件）",',
            '  "topicSummaryScope": "一句话说明识别出的同主题范围（例如：汇总关于 Ego Lite 浏览器架构、对比测评及 Ubuntu 兼容性的多轮探讨）",',
            '  "tags": ["3~6个紧密关联本主题具体内容的核心实体与领域专有名词（每个标签必须为2~6字的专有名词，如公司名、产品名、业务领域名、技术栈名，例如：EgoLite、Ubuntu、无头浏览器、Playwright）。【严禁动词与泛词】：严禁输出包含“解决方案”、“解决”、“安装配置”、“环境部署”、“技术调研”、“论文分析”、“分析”、“报告”、“总结”、“指南”等动词或文体泛词，严禁输出“AI沉淀”、“知识候选”等空洞标签"],',
            '  "summary": "150~250字的高浓度业务与运维执行摘要",',
            '  "refinedContent": "清洗去噪、层级分明的结构化 Markdown 正文（包含核心结论、关键细节、参数对比表、实操建议与后续追问结论，不要包含一级标题，使用 ## 与 ### 分块。若原文包含图片语法 ![...](...)，请务必在正文相应位置原样保留完整的图片引用语法，严禁丢弃图片！）",',
            '  "artifactsDescription": [',
            '    { "fileName": "文件名.ext", "description": "一句话介绍该交付文件的具体内容和作用" }',
            '  ]',
            '}',
          ]
            .filter(Boolean)
            .join('\n\n')
        : [
            '你是一个企业级 AI 智能运维与知识资产工程师。',
            '用户在沙盒环境中进行了一次工作会话，现需要将本次会话成果归档到工作空间的一个专属文件夹中。',
            '请根据以下用户提问、AI 回答、底层原始数据以及生成的交付文件列表，完成两项任务：',
            '1. 为本次成果创建规范的专属文件夹名称，以便于日后翻阅和管理。',
            '2. 将会话与产物提炼为高浓度、结构清晰的 Markdown 总结报告。',
            '',
            `【当前日期标签】: ${dateTag}`,
            `【用户提问背景】: ${userQuestion}`,
            '',
            '【AI 回答与分析详情】:',
            rawContent,
            '',
            artifactsContext,
            '',
            rawDataText ? `【底层原始执行数据】:\n${rawDataText.slice(0, 8000)}` : '',
            '',
            '请严格输出合法 JSON（不要输出 markdown 代码块以外的冗余文本），JSON 结构定义如下：',
            '{',
            `  "folderName": "规范命名的专属文件夹名称。必须严格遵守格式：${dateTag}_[分类标签]_[核心业务主题]，例如：${dateTag}_技术调研_DeepSeek Harness安装配置指南，或者 ${dateTag}_架构设计_分布式工作流编排方案。分类为2~4个汉字，核心主题为6~20个汉字，不要有特殊符号",`,
            '  "title": "高度凝练、结构清晰的中文文档标题（不超过 30 个字，包含关键实体与事件）",',
            '  "tags": ["3~6个紧密关联本会话具体内容的核心实体与领域专有名词（每个标签必须为2~6字的专有名词，如公司名、产品名、业务领域名、技术栈名，例如：DeepSeek、Harness、网络安全、财务自动化、态势感知、容器运维、三景贸易）。【严禁动词与泛词】：严禁输出包含“解决方案”、“解决”、“安装配置”、“环境部署”、“技术调研”、“论文分析”、“分析”、“报告”、“总结”、“指南”等动词或文体泛词，严禁输出“AI沉淀”、“知识候选”等空洞标签"],',
            '  "summary": "150~250字的高浓度业务与运维执行摘要",',
            '  "refinedContent": "清洗去噪、层级分明的结构化 Markdown 正文（包含核心结论、关键细节与实操建议，不要包含一级标题，使用 ## 与 ### 分块。若原文包含图片语法 ![...](...)，请务必在正文相应位置原样保留完整的图片引用语法，严禁丢弃图片！）",',
            '  "artifactsDescription": [',
            '    { "fileName": "文件名.ext", "description": "一句话介绍该交付文件的具体内容和作用" }',
            '  ]',
            '}',
          ]
            .filter(Boolean)
            .join('\n\n');

      let effectiveModel = dto.aiModel || 'default';
      let fallbackUsed = false;
      let response: any;
      try {
        response = await axios.post<{ response?: string }>(
          `${aiOrchestratorUrl}/ai/chat`,
          {
            message: prompt,
            modelId: effectiveModel,
            config: { mode: 'chat' },
          },
          {
            timeout: 90000,
            headers: getInternalServiceHeaders(),
          }
        );
      } catch (postErr: any) {
        this.logger.warn(`AI refinement call with model ${dto.aiModel} failed: ${postErr.message}`);
      }

      let reply = String(response?.data?.response || '').trim();
      if (!reply || reply.includes('未初始化')) {
        this.logger.log(`Model ${dto.aiModel || 'default'} unavailable; falling back to default model for refinement.`);
        fallbackUsed = true;
        effectiveModel = 'default';
        try {
          const fallbackResp = await axios.post<{ response?: string }>(
            `${aiOrchestratorUrl}/ai/chat`,
            {
              message: prompt,
              modelId: 'default',
              config: { mode: 'chat' },
            },
            {
              timeout: 90000,
              headers: getInternalServiceHeaders(),
            }
          );
          reply = String(fallbackResp.data?.response || '').trim();
        } catch (fbErr: any) {
          this.logger.warn(`Fallback to default model also failed: ${fbErr.message}`);
        }
      }

      let parsed = this.parseAiJsonResponse(reply);
      let isAiRefined = true;
      if (!parsed || !parsed.title || !parsed.refinedContent) {
        this.logger.warn(
          `AI refinement returned incomplete/non-JSON structure for folder ${folderNodeId}; falling back to heuristic structuring.`
        );
        isAiRefined = false;
        parsed = {
          folderName: parsed?.folderName || currentFolderName,
          title: parsed?.title?.trim() || dto.title.trim(),
          tags: Array.isArray(parsed?.tags) && parsed.tags.length > 0 ? parsed.tags : (dto.tags || ['AI沉淀', '知识候选']),
          summary: parsed?.summary?.trim() || (dto.content || '').slice(0, 200).replace(/\n+/g, ' '),
          refinedContent: dto.content, // 绝对保全原始完整正文，严禁截断
          artifactsDescription: syncedArtifacts.map((a) => ({
            fileName: a.name,
            description: this.formatDefaultArtifactDesc(a.name),
          })),
        };
      }

      // 1. 提炼并重命名专属文件夹（若专属文件夹存在且与笔记区分）
      let finalFolderName = currentFolderName;
      if (folderNodeId && folderNodeId !== noteNodeId) {
        const folderExists = await this.prisma.workspaceNode.findUnique({
          where: { id: folderNodeId },
          select: { id: true },
        });
        if (!folderExists) {
          this.logger.warn(`Folder ${folderNodeId} no longer exists, aborting folder rename.`);
          return;
        }

        const rawAiFolderName = String(parsed.folderName || '').trim();
        finalFolderName = await this.resolveUniqueFolderName(
          workspace.id,
          baseFolderId,
          folderNodeId,
          rawAiFolderName,
          dateTag,
          parsed.title
        );

        try {
          await this.prisma.workspaceNode.update({
            where: { id: folderNodeId },
            data: { name: finalFolderName },
          });
          this.logger.log(`Refined folder ${folderNodeId} name to: "${finalFolderName}"`);
        } catch (err: any) {
          this.logger.warn(`Failed to update folder node ${folderNodeId} (likely deleted concurrently): ${err.message}`);
          return;
        }
      }

      // 2. 组装提炼后的结构化 Markdown 内容
      const refinedTitle = String(parsed.title).trim();
      const refinedTags =
        Array.isArray(parsed.tags) && parsed.tags.length > 0
          ? parsed.tags.map(String).slice(0, 6)
          : dto.tags || ['AI沉淀', '知识候选'];
      const refinedSummary = String(parsed.summary || '').trim();
      let refinedBody = String(parsed.refinedContent).trim();

      // 保留原文中的图片标签
      const imageTags: string[] = [];
      const imgMatchRegex = /!\[(.*?)\]\((.*?)\)/g;
      let m: RegExpExecArray | null;
      while ((m = imgMatchRegex.exec(rawContent)) !== null) {
        imageTags.push(m[0]);
      }
      if (imageTags.length > 0 && !refinedBody.includes('![')) {
        refinedBody = `${imageTags.join('\n\n')}\n\n${refinedBody}`;
      }

      const frontMatterLines = [
        '---',
        `title: ${JSON.stringify(refinedTitle)}`,
        `type: ${JSON.stringify(dto.type || 'task_result')}`,
        'status: "candidate"',
        `created_at: ${JSON.stringify(now.toISOString())}`,
        `tags: ${JSON.stringify(refinedTags)}`,
        `ai_refined: ${isAiRefined}`,
        `folder_name: ${JSON.stringify(finalFolderName)}`,
        `assets: ${JSON.stringify(syncedArtifacts.map((a) => a.name))}`,
        'source:',
        '  channel: "chat"',
        `  session_id: ${JSON.stringify(dto.sessionId || '')}`,
        `  message_id: ${JSON.stringify(dto.messageId || '')}`,
        `  execution_id: ${JSON.stringify(dto.executionId || '')}`,
        `  skill_used: ${JSON.stringify(dto.skillUsed || '')}`,
        `ai_model: ${JSON.stringify(isAiRefined ? effectiveModel : 'rule_fallback')}`,
        `requested_model: ${JSON.stringify(dto.aiModel || 'default')}`,
        `fallback_used: ${fallbackUsed}`,
        '---',
        '',
      ];

      const bodySections: string[] = [];
      bodySections.push(`# ${refinedTitle}`);
      bodySections.push('');

      // 顶部结构化元数据面板：主题范畴/提问背景 + 核心标签 + 高浓缩 Executive Summary
      const metaLines: string[] = [];
      if (parsed.topicSummaryScope && String(parsed.topicSummaryScope).trim()) {
        metaLines.push(`> 🎯 **主题范畴**：${String(parsed.topicSummaryScope).trim()}`);
      } else if (dto.userQuery && dto.userQuery.trim()) {
        metaLines.push(`> 📌 **提问背景**：${dto.userQuery.trim()}`);
      }
      if (refinedTags.length > 0) {
        const tagBadges = refinedTags.map((t) => `\`#${t}\``).join(' ');
        metaLines.push(`> 🏷️ **核心标签**：${tagBadges}`);
      }
      if (refinedSummary) {
        metaLines.push(`> 💡 **核心摘要**：${refinedSummary}`);
      }
      if (metaLines.length > 0) {
        bodySections.push(metaLines.join('  \n'));
        bodySections.push('');
        bodySections.push('---');
        bodySections.push('');
      }

      // 规范正文（若已具备 ## 二级标题，则平级呈现；若无标题，补齐核心引导二级标题）
      if (!refinedBody.startsWith('#')) {
        bodySections.push('## 💡 核心要点与操作指南');
      }
      bodySections.push(refinedBody);
      bodySections.push('');

      // 插入资产清单与同级文件跳转导航（仅在真正有交付资产时展示）
      if (syncedArtifacts.length > 0) {
        const descMap = new Map<string, string>();
        if (Array.isArray(parsed.artifactsDescription)) {
          for (const item of parsed.artifactsDescription) {
            if (item && item.fileName && item.description) {
              descMap.set(String(item.fileName).trim(), String(item.description).trim());
            }
          }
        }

        bodySections.push('## 📁 交付资产与文件清单');
        bodySections.push('> 本成果文件夹内归集了以下生成的文件资产，可直接点击同级链接查阅：');
        bodySections.push('');
        bodySections.push('| 资产文件名 | 文件格式 | 资产内容说明 |');
        bodySections.push('| :--- | :--- | :--- |');
        for (const art of syncedArtifacts) {
          const desc = descMap.get(art.name) || this.formatDefaultArtifactDesc(art.name);
          const ext = path.extname(art.name).replace(/^\./, '').toUpperCase() || 'FILE';
          bodySections.push(`| [${art.name}](./${encodeURIComponent(art.name)}) | \`${ext}\` | ${desc} |`);
        }
        bodySections.push('');
      }

      const newMarkdownText = `${frontMatterLines.join('\n')}\n${bodySections.join('\n')}`;
      const newBuffer = Buffer.from(newMarkdownText, 'utf-8');

      // 更新物理存储文件前必须先检查节点是否依然存活（防止因上层已删除引发异常或写入孤儿文件）
      const noteExists = await this.prisma.workspaceNode.findUnique({
        where: { id: noteNodeId },
        select: { id: true },
      });
      if (!noteExists) {
        this.logger.warn(`Note ${noteNodeId} no longer exists, aborting note refinement.`);
        return;
      }

      // 更新物理存储文件
      await this.storage.putFile(noteStorageKey, newBuffer);

      // 计算更专业的文件名：参考文件夹名称与提炼标题，确定最终规范文件名
      let derivedFileTopic = refinedTitle;
      const isPromptLikeTitle = (str: string) =>
        str.endsWith('...的总结') ||
        str.endsWith(' 总结') ||
        /^(?:查看|请帮我|帮我|看一下|查一下|找一下|总结|归纳|分析|阅读|评估)/.test(str);

      if (!derivedFileTopic || derivedFileTopic.length < 2 || isPromptLikeTitle(derivedFileTopic)) {
        // 从规范专属文件夹名称中提取核心业务主题 (如 "20261104_技术架构_Microsoft Agentic AI 企业架构概览" -> "Microsoft Agentic AI 企业架构概览")
        const folderParts = finalFolderName.replace(/^\d{8}_?/, '').split('_');
        derivedFileTopic = folderParts.length > 1 ? folderParts.slice(1).join('_') : folderParts[0];
      }
      const safeFileTopic = (derivedFileTopic || '成果总结')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\.md$/i, '')
        .trim();
      const newFileName = `${safeFileTopic}.md`;

      // Refinement updates the authoritative storage object; no sandbox mirror is written.

      // 提取目录 headings
      const headings = newMarkdownText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^#{1,4}\s+(.+)/.test(l))
        .map((l) => l.replace(/^#{1,4}\s+/, '').trim())
        .slice(0, 12);

      const charCount = newMarkdownText.length;
      const wordCount = newMarkdownText.split(/\s+/).filter(Boolean).length;
      const digest: WorkspaceFileDigest = {
        summary: refinedSummary || refinedTitle,
        headings: headings.length > 0 ? headings : [refinedTitle],
        keyTopics: refinedTags,
        charCount,
        wordCount,
        readingTimeMinutes: Math.max(1, Math.ceil(charCount / 500)),
        extractedAt: now.toISOString(),
        hasExtractedText: true,
        cleanedContent: refinedBody.slice(0, 600),
        cleanedByAi: isAiRefined,
        aiModel: isAiRefined ? effectiveModel : 'rule_fallback',
      };

      try {
        await this.prisma.workspaceNode.update({
          where: { id: noteNodeId },
          data: {
            name: newFileName,
            fileSize: BigInt(newBuffer.length),
            digestJson: digest as any,
          },
        });
      } catch (err: any) {
        this.logger.warn(`Failed to update note node ${noteNodeId} (likely deleted concurrently): ${err.message}`);
        return;
      }

      // 伴生落盘 digest
      try {
        await this.storage.putFile(
          `${noteStorageKey}.digest.json`,
          Buffer.from(JSON.stringify(digest, null, 2), 'utf-8')
        );
      } catch {
        // ignore
      }

      // 更新索引缓存
      await this.contentIndexer.cacheExtractedText(noteStorageKey, newMarkdownText);
      await this.digestService.generateAndSaveDigest(
        noteNodeId,
        noteStorageKey,
        newFileName,
        'text/markdown'
      );

      this.logger.log(`Completed AI refinement for note: ${noteNodeId} -> "${newFileName}"`);
    } catch (err: any) {
      this.logger.warn(`AI refinement background task failed for folder ${folderNodeId}: ${err.message}`);
    }
  }

  private async resolveUniqueFolderName(
    workspaceId: string,
    baseFolderId: string | null,
    currentFolderId: string,
    rawName: string,
    dateTag: string,
    title: string
  ): Promise<string> {
    let candidate = rawName.replace(/[\\/:*?"<>|]/g, '_').trim();

    // 确保以当前日期 YYYYMMDD 开头
    if (!candidate || !/^\d{8}_/.test(candidate)) {
      const cleanTitle = (candidate || title)
        .replace(/^\d{8}_?/, '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .trim();
      candidate = `${dateTag}_${cleanTitle || '会话成果归档'}`;
    }

    // 检查重名冲突
    let finalName = candidate;
    let index = 1;
    for (;;) {
      const existing = await this.prisma.workspaceNode.findFirst({
        where: {
          workspaceId,
          parentId: baseFolderId,
          name: finalName,
          type: 'folder',
          id: { not: currentFolderId },
        },
      });
      if (!existing) {
        break;
      }
      finalName = `${candidate}_${String(index).padStart(2, '0')}`;
      index++;
    }

    return finalName;
  }

  private formatDefaultArtifactDesc(fileName: string): string {
    const ext = path.extname(fileName).toLowerCase();
    switch (ext) {
      case '.html':
      case '.htm':
        return '交互式网页原型 / 数据可视化报表';
      case '.docx':
      case '.doc':
        return '结构化 Word 业务分析报告';
      case '.xlsx':
      case '.xls':
      case '.csv':
        return '结构化数据明细报表';
      case '.pptx':
      case '.ppt':
        return '演示文稿幻灯片';
      case '.pdf':
        return '排版印刷交付文档 (PDF)';
      case '.png':
      case '.jpg':
      case '.jpeg':
      case '.svg':
        return '数据图表 / 界面快照截图';
      default:
        return '会话伴生交付资产';
    }
  }

  private parseAiJsonResponse(content: string): any {
    if (!content) return null;
    let text = content.trim();
    if (text.startsWith('```')) {
      text = text.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
    }
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      return JSON.parse(jsonMatch[0]);
    } catch {
      // 容错 1：替换 JSON 字符串中未转义的控制字符与破坏换行
      try {
        const cleaned = jsonMatch[0]
          .replace(/[\u0000-\u001F\u007F-\u009F]/g, (c) => {
            if (c === '\n') return '\\n';
            if (c === '\r') return '\\r';
            if (c === '\t') return '\\t';
            return '';
          });
        return JSON.parse(cleaned);
      } catch {
        // 容错 2：正则表达式抽取核心字段（仅在明确匹配到 refinedContent 时才解析，绝对不要用 summary 替代正文）
        try {
          const folderMatch = text.match(/"folderName"\s*:\s*"([^"]+)"/);
          const titleMatch = text.match(/"title"\s*:\s*"([^"]+)"/);
          const topicMatch = text.match(/"topicSummaryScope"\s*:\s*"([^"]+)"/);
          const summaryMatch = text.match(/"summary"\s*:\s*"([^"]+)"/);
          const contentMatch = text.match(/"refinedContent"\s*:\s*"([\s\S]*?)"(?:\s*,\s*"\w+"|\s*\})/);
          if (titleMatch && titleMatch[1]) {
            return {
              folderName: folderMatch ? folderMatch[1] : undefined,
              title: titleMatch[1],
              topicSummaryScope: topicMatch ? topicMatch[1] : undefined,
              summary: summaryMatch ? summaryMatch[1] : undefined,
              refinedContent: contentMatch ? contentMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') : undefined,
            };
          }
        } catch {
          // ignore
        }
        return null;
      }
    }
  }
}

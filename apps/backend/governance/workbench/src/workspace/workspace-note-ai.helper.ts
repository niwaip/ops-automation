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
import {
  appendAssociatedTurnsIfOverCompressed,
  buildContextFlow,
  buildNoteRefinementPrompt,
  parseAiNoteJsonResponse,
} from './workspace-note-ai-prompt.helper';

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

      // 智能判定是否存在多轮候选上下文流，并在总预算内完整保留上下关联轮次
      const hasMultiTurnContext = Array.isArray(dto.contextMessages) && dto.contextMessages.length > 1;
      const { contextFlowText, turnEntries } = hasMultiTurnContext
        ? buildContextFlow(dto)
        : { contextFlowText: '', turnEntries: [] };

      const prompt = buildNoteRefinementPrompt({
        hasMultiTurnContext,
        dateTag,
        contextFlowText,
        userQuestion,
        rawContent,
        artifactsContext,
        rawDataText,
      });

      let effectiveModel = dto.aiModel || 'default';
      let fallbackUsed = false;
      let reply = await this.invokeStatelessRefinementModel(
        aiOrchestratorUrl,
        effectiveModel,
        prompt,
        userId
      );

      if ((!reply || reply.includes('未初始化')) && effectiveModel !== 'default') {
        this.logger.log(
          `Model ${dto.aiModel || 'default'} unavailable; falling back to default model for refinement.`
        );
        fallbackUsed = true;
        effectiveModel = 'default';
        reply = await this.invokeStatelessRefinementModel(
          aiOrchestratorUrl,
          effectiveModel,
          prompt,
          userId
        );
      }

      let parsed = parseAiNoteJsonResponse(reply);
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
          parsed.title || dto.title.trim()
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

      if (isAiRefined) {
        refinedBody = appendAssociatedTurnsIfOverCompressed({
          refinedBody,
          turnEntries,
          includedTurnNumbers: parsed.includedTurnNumbers,
          rawContent,
        });
      }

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

  /**
   * 通过无状态模型网关 (/ai/model/call) 发起单次提炼调用，避免污染 chat_session:default 历史。
   */
  private async invokeStatelessRefinementModel(
    aiOrchestratorUrl: string,
    modelId: string,
    prompt: string,
    userId: string
  ): Promise<string> {
    try {
      const response = await axios.post<{ result?: string; response?: string }>(
        `${aiOrchestratorUrl}/ai/model/call`,
        {
          modelId,
          prompt,
          temperature: 0.2,
          thinking: false,
          responseFormat: 'json_object',
          timeoutMs: 90000,
        },
        {
          timeout: 95000,
          headers: {
            ...getInternalServiceHeaders(),
            'x-user-id': userId,
          },
        }
      );
      return String(response?.data?.result ?? response?.data?.response ?? '').trim();
    } catch (err: any) {
      this.logger.warn(`Stateless AI refinement call with model ${modelId} failed: ${err.message}`);
      return '';
    }
  }
}

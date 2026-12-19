import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import axios from 'axios';
import {
  WORKBENCH_PRISMA,
  type WorkbenchPrismaPort,
  getAiOrchestratorUrl,
  getInternalServiceHeaders,
} from '../ports';
import { STORAGE_DRIVER, type StorageDriver } from './storage/storage-driver.interface';
import { WorkspaceContentIndexerService } from './workspace-content-indexer.service';
import type {
  WorkspaceFileDigest,
  RegenerateDigestDto,
  BatchRegenerateDigestDto,
  WorkspaceDigestStatsDto,
} from './dto/workspace.dto';
import { GENERIC_ACTION_TERMS } from './workspace-search-relevance.helper';
import { parseKnowledgeFrontmatter } from './personal-knowledge-relevance';

const DIGEST_NOISE_TAGS = new Set([
  '总览', '分卷', '专题', '目录', '附件', '保存锚点', '概述', '引言', '简介', '详情',
]);

const STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上',
  '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这',
  '以及', '对于', '通过', '进行', '可以', '使用', '基于', '作为', '为了', '从而', '同时',
  '该', '其', '等', '之', '与', '由', '从', '及', '向', '对', '把', '被', '让', '使',
  'the', 'and', 'of', 'to', 'a', 'in', 'is', 'that', 'for', 'it', 'as', 'was', 'with',
  'be', 'by', 'on', 'not', 'he', 'at', 'this', 'are', 'from', 'or', 'an', 'we', 'they',
  'which', 'will', 'can', 'has', 'have', 'more', 'about', 'such', 'into', 'then', 'than',
]);

function cleanNullBytes<T>(obj: T): T {
  if (typeof obj === 'string') {
    return obj.replace(/\0/g, '') as unknown as T;
  }
  if (Array.isArray(obj)) {
    return obj.map(cleanNullBytes) as unknown as T;
  }
  if (obj !== null && typeof obj === 'object') {
    const res: any = {};
    for (const key of Object.keys(obj)) {
      res[key] = cleanNullBytes((obj as any)[key]);
    }
    return res;
  }
  return obj;
}

@Injectable()
export class WorkspaceDigestService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkspaceDigestService.name);

  constructor(
    @Inject(WORKBENCH_PRISMA) private readonly prisma: WorkbenchPrismaPort,
    @Inject(STORAGE_DRIVER) private readonly storage: StorageDriver,
    private readonly contentIndexer: WorkspaceContentIndexerService
  ) {}

  /**
   * 应用启动后异步扫描未建立卡片的文件并自动补齐
   */
  async onApplicationBootstrap() {
    setTimeout(() => {
      void this.backfillExistingDigests();
    }, 2000);
  }

  /**
   * 后台静默补齐所有存量文件的结构化摘要卡片
   */
  public async backfillExistingDigests(): Promise<void> {
    try {
      const pendingNodes = await this.prisma.$queryRaw<
        Array<{ id: string; name: string; storage_path: string; mime_type: string | null }>
      >`SELECT id, name, storage_path, mime_type FROM workspace_nodes WHERE type = 'file' AND storage_path IS NOT NULL AND digest_json IS NULL LIMIT 50;`;

      if (!pendingNodes || pendingNodes.length === 0) {
        return;
      }

      this.logger.log(`Found ${pendingNodes.length} files without digest. Starting background digestion...`);
      for (const node of pendingNodes) {
        if (!node.storage_path) continue;
        await this.generateAndSaveDigest(
          node.id,
          node.storage_path,
          node.name,
          node.mime_type
        ).catch((err) => {
          this.logger.warn(`Failed to auto-digest ${node.name}: ${err.message}`);
        });
      }
      this.logger.log(`Completed background digestion for ${pendingNodes.length} files.`);
    } catch (err: any) {
      this.logger.warn(`Backfill digests encountered error: ${err.message}`);
    }
  }

  /**
   * 从纯文本内容中提取结构化摘要卡片
   */
  public extractDigestFromText(
    text: string,
    fileName: string,
    _mimeType?: string | null
  ): WorkspaceFileDigest {
    // 0. 先行抽取 Frontmatter 标签，再剥离元数据行，杜绝 YAML 字段污染摘要与正文
    const frontmatter = parseKnowledgeFrontmatter(text);
    let cleanText = text;
    const standardFm = cleanText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (standardFm) {
      cleanText = standardFm[2].trim();
    } else {
      const rawLines = cleanText.split(/\r?\n/);
      let cutoff = 0;
      const FM_KEY_REGEX = /^(?:title|created_at|createdat|tags|folder_name|foldername|session_id|message_id|requested_model|execution_id|skill_used|type|status|source|channel|ai_model):/i;
      for (let i = 0; i < rawLines.length; i++) {
        const l = rawLines[i].trim();
        if (!l) {
          if (cutoff > 0) {
            cutoff = i + 1;
            break;
          }
          continue;
        }
        if (l === '---' || FM_KEY_REGEX.test(l)) {
          cutoff = i + 1;
        } else {
          break;
        }
      }
      if (cutoff > 0) {
        cleanText = rawLines.slice(cutoff).join('\n').trim();
      }
    }

    const lines = cleanText.split(/\r?\n/);
    const headings: string[] = [];
    const paragraphs: string[] = [];

    // 1. 抽取大纲标题与有效段落
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      // 匹配 Markdown 标题或分级标题
      if (/^#{1,4}\s+(.+)/.test(line)) {
        const title = line.replace(/^#{1,4}\s+/, '').trim();
        if (title && headings.length < 12) headings.push(title);
        continue;
      }
      if (/^(?:[0-9一二三四五六七八九十]+[、.．]|\([0-9一二三四五六七八九十]+\))\s*(.+)/.test(line)) {
        if (line.length <= 40 && headings.length < 12) {
          headings.push(line);
          continue;
        }
      }

      // 收集正文段落（排除分割线与代码围栏）
      if (line.length > 20 && !line.startsWith('---') && !line.startsWith('```')) {
        paragraphs.push(line);
      }
    }

    // 2. 提取 Executive Summary (100~200 字精简摘要)
    // 优先：从标准文档标记「💡 **核心摘要**：」中抽取
    let summary = '';
    const summaryMatch = cleanText.match(/(?:💡\s*\*{0,2}核心摘要\*{0,2}[：:]\s*|##\s*核心摘要\s*\r?\n)([^\r\n]+)/);
    if (summaryMatch && summaryMatch[1]) {
      summary = summaryMatch[1].replace(/[*_`[\]]/g, '').trim();
    }

    // 次优：从正文段落中抽取（过滤元数据标记如 📌 提问背景、🏷️ 核心标签）
    if (!summary) {
      for (const p of paragraphs) {
        if (p.includes('📌') || p.includes('🏷️') || p.startsWith('>')) {
          continue;
        }
        const cleanP = p.replace(/[*_`[\]]/g, '').trim();
        if (cleanP.length >= 25) {
          summary += (summary ? ' ' : '') + cleanP;
          if (summary.length >= 160) break;
        }
      }
    }
    if (!summary && paragraphs.length > 0) {
      summary = paragraphs.slice(0, 3).join(' ').replace(/[*_`[\]]/g, '').trim();
    }
    if (!summary && lines.length > 0) {
      summary = lines.slice(0, 5).join(' ').replace(/[*_`[\]]/g, '').trim();
    }
    if (summary.length > 220) {
      summary = summary.slice(0, 215) + '...';
    }

    // 3. 统计指标
    const charCount = cleanText.length;
    const wordCount = cleanText.split(/\s+/).filter(Boolean).length;
    const readingTimeMinutes = Math.max(1, Math.ceil(charCount / 500));

    // 4. 抽取关键主题标签 (Key Topics) 与特定业务指标事实 (Extracted Data)
    const keyTopics = this.extractKeyTopics(cleanText, fileName, frontmatter.tags);

    const extractedData: Record<string, any> = {};
    const FACT_PATTERNS = [
      { key: '预算', regex: /(?:预算|金额|总计|报价)[：:\s]+([0-9,.]+(?:元|万元|USD|RMB)?)/i },
      { key: '负责人', regex: /(?:负责人|联系人|责任人|指派人|经办人)[：:\s]+([^\r\n,，。；;\s]+)/ },
      { key: '验收口令', regex: /(?:验收口令|口令|校验码|密码|密钥)[：:\s]+([A-Za-z0-9\-_]{4,32})/ },
      { key: '截止日期', regex: /(?:截止日|截止日期|有效期限|交付时间)[：:\s]+([0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2})/ },
      { key: '项目代号', regex: /(?:项目代号|项目编号|任务编号|编号)[：:\s]+([A-Za-z0-9\-_]{4,32})/ },
    ];

    for (const rawLine of lines) {
      const line = rawLine.trim();
      for (const pattern of FACT_PATTERNS) {
        if (!extractedData[pattern.key]) {
          const match = line.match(pattern.regex);
          if (match && match[1]) {
            const val = match[1].trim();
            extractedData[pattern.key] = val;
            if (val.length >= 2 && !keyTopics.includes(val)) {
              keyTopics.unshift(val);
            }
          }
        }
      }
    }

    // 5. 组装高信息密度精炼正文 (保留已剥离 YAML Frontmatter 的完整 cleanText，最大 32KB)
    const cleanedContent = (cleanText || summary || '').slice(0, 32000);

    return {
      summary: summary || '（文档内容精简，未包含足够段落描述）',
      keyTopics: keyTopics.slice(0, 32),
      headings: headings.slice(0, 16),
      charCount,
      wordCount,
      readingTimeMinutes,
      extractedAt: new Date().toISOString(),
      hasExtractedText: true,
      cleanedContent: cleanedContent || summary || undefined,
      extractedData: Object.keys(extractedData).length > 0 ? extractedData : null,
    };
  }

  /**
   * 抽取高频核心主题关键词 / 领域实体
   */
  private extractKeyTopics(text: string, fileName: string, frontmatterTags: string[] = []): string[] {
    const topicsMap = new Map<string, number>();

    const isNoisyTopicToken = (raw: string): boolean => {
      const token = raw.trim();
      const lower = token.toLowerCase();
      if (!token || token.length < 2) return true;
      if (/^\d+$/.test(token)) return true;
      if (STOP_WORDS.has(lower) || STOP_WORDS.has(token)) return true;
      if (GENERIC_ACTION_TERMS.has(lower) || GENERIC_ACTION_TERMS.has(token)) return true;
      if (DIGEST_NOISE_TAGS.has(token)) return true;
      if (/^(?:的|了|与|及|和|在|从|看)[\u4e00-\u9fa5]/.test(token)) return true;
      return false;
    };

    // 0. 优先纳入 Frontmatter 中已经人工/AI 提炼的显式标签
    for (const tag of frontmatterTags) {
      const cleanTag = String(tag || '').trim();
      if (!isNoisyTopicToken(cleanTag)) {
        topicsMap.set(cleanTag, 30);
      }
    }

    // 1. 将文件名中显著词纳入候选（去掉扩展名、uuid 前缀以及 00_总览_/01_ 编号前缀）
    const cleanFileName = fileName
      .replace(/^[0-9a-fA-F-]{36}_/, '')
      .replace(/^(?:00_总览_|\d{2}_)/, '')
      .replace(/\.[^.]+$/, '');
    const fileNameSegments = cleanFileName.split(/[-_.\s：:]+/).filter((s) => s.length >= 2);
    for (const seg of fileNameSegments) {
      if (!isNoisyTopicToken(seg)) {
        topicsMap.set(seg, Math.max(topicsMap.get(seg) || 0, 20)); // 高权重
      }
    }

    // 匹配复合标识符与专业英文名词 (如 SWE-CI, AD-Q8VN-6173, RAG, API, Docker, Agent)
    const identifiers = text.match(/\b[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+\b|\b[A-Z]{2,}\b/g) || [];
    for (const id of identifiers) {
      if (id.length <= 32 && !isNoisyTopicToken(id)) {
        topicsMap.set(id, (topicsMap.get(id) || 0) + 4);
      }
    }

    // 匹配中文关键词（2~6 个汉字的名词短语，过滤通用操作词与虚词前缀）
    const chineseWords = text.match(/[\u4e00-\u9fa5]{2,6}/g) || [];
    for (const word of chineseWords) {
      if (!isNoisyTopicToken(word)) {
        topicsMap.set(word, (topicsMap.get(word) || 0) + 1);
      }
    }

    // 按频次排序并过滤
    const sorted = Array.from(topicsMap.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([word]) => word);

    // 保持最多 32 个不重复的核心标签（保留重要业务复合代号与专有实体）
    const uniqueTopics: string[] = [];
    for (const item of sorted) {
      if (!uniqueTopics.some((existing) => existing.toLowerCase() === item.toLowerCase() || existing.includes(item) || item.includes(existing))) {
        uniqueTopics.push(item);
        if (uniqueTopics.length >= 32) break;
      }
    }

    return uniqueTopics;
  }

  /**
   * 为指定文件生成结构化卡片并持久化（磁盘伴生文件 + 数据库）
   */
  public async generateAndSaveDigest(
    nodeId: string,
    storagePath: string,
    fileName: string,
    mimeType?: string | null,
    options?: RegenerateDigestDto
  ): Promise<WorkspaceFileDigest | null> {
    const text = await this.contentIndexer.getExtractedText(storagePath, fileName, mimeType);
    const hasText = Boolean(text && text.trim().length > 0);

    if (!hasText && !options?.useAi) {
      return null;
    }

    let digest: WorkspaceFileDigest;
    if (hasText) {
      digest = options?.useAi
        ? await this.extractDigestWithAi(text!, fileName, mimeType, options)
        : this.extractDigestFromText(text!, fileName, mimeType);
    } else {
      digest = await this.extractMetadataDigestWithAi(
        nodeId,
        storagePath,
        fileName,
        mimeType,
        options
      );
    }

    const sanitizedDigest = cleanNullBytes(digest);

    // 1. 伴生落盘: ${storagePath}.digest.json
    try {
      const digestKey = `${storagePath}.digest.json`;
      await this.storage.putFile(digestKey, Buffer.from(JSON.stringify(sanitizedDigest, null, 2), 'utf-8'));
    } catch (err: any) {
      this.logger.warn(`Failed to write digest file for ${storagePath}: ${err.message}`);
    }

    // 2. 数据库落盘
    try {
      await this.prisma.workspaceNode.update({
        where: { id: nodeId },
        data: {
          digestJson: sanitizedDigest as any,
        },
      });
    } catch (err: any) {
      this.logger.warn(`Failed to update workspaceNode digestJson in DB: ${err.message}`);
    }

    return sanitizedDigest;
  }

  /**
   * 使用大模型进行深度数据清洗、结构化摘要与特定数据提取
   */
  public async extractDigestWithAi(
    text: string,
    fileName: string,
    mimeType?: string | null,
    options?: RegenerateDigestDto
  ): Promise<WorkspaceFileDigest> {
    const aiOrchestratorUrl = getAiOrchestratorUrl();
    const mode = options?.extractMode || 'clean_summary';
    const customPrompt = (options?.promptInstructions || '').trim();

    // 截取前 24000 个字符保证在大模型上下文容纳范围内
    const sampleText = text.length > 24000 ? `${text.slice(0, 24000)}\n\n...(后文略)...` : text;

    let systemTaskPrompt = '';
    if (mode === 'extract_data') {
      systemTaskPrompt = [
        '【任务模式：特定业务数据抽取与结构化清洗】',
        '请从文档中提取出关键实体与特定数据（如业务指标、配置参数、IP与端口、账户人员、联系方式、流程规范等）。',
        customPrompt ? `特别抽取需求：${customPrompt}` : '',
        '请在 extractedData 中返回结构化键值对或对象，在 summary 中给出要点总结。',
      ].filter(Boolean).join('\n');
    } else if (mode === 'custom' && customPrompt) {
      systemTaskPrompt = [
        '【任务模式：自定义清洗指令】',
        `用户指定的特别清洗与提炼要求：${customPrompt}`,
      ].join('\n');
    } else {
      systemTaskPrompt = [
        '【任务模式：企业知识库文档深度AI清洗、关键实体提炼与核心数据抽取】',
        '目标要求：',
        '1. 深度去噪：去除分页符、无意义格式排版符号、冗长客套话与重复页眉页脚；',
        '2. 提取高价值核心标签（keyTopics）：提炼5~8个高信息熵、领域专有的实体或技术/业务代号。严禁提取无区分度的动作词或通用词（如“安装”、“使用”、“说明”、“教程”、“指南”、“部署”、“配置”等），优先提取具体系统名称、专有代号、规范名、专有名词；',
        '3. 提取结构化核心事实（extractedData）：提取文档中出现的关键业务参数与事实（如：预算金额、负责人、验收口令/密码、交付截止时间、项目代号、服务端口/端点、核心配置参数），以清晰的键值对形式存储；若无明确结构化数据则设为 null；',
        '4. 精炼高密度正文（cleanedContent）：生成200~800字的信息高密度正文，保留核心逻辑、关键决策依据、核心指标与操作规程，以便知识检索系统直接作为精准知识片段引用；',
        '5. 执行摘要（summary）：150~300字的业务执行摘要，突出核心结论与价值。',
        customPrompt ? `补充要求：${customPrompt}` : '',
      ].filter(Boolean).join('\n');
    }

    const prompt = [
      '你是一个专业的企业知识库数据清洗与提炼专家。',
      systemTaskPrompt,
      `文件名：${fileName}`,
      '【文档正文开始】',
      sampleText,
      '【文档正文结束】',
      '',
      '请严格输出合法 JSON（不要输出 markdown 代码块以外的额外废话），JSON 结构定义如下：',
      '{',
      '  "summary": "150~300字的精简业务执行摘要，突出核心结论与价值",',
      '  "keyTopics": ["核心专有实体标签1", "核心专有实体标签2", "核心专有实体标签3", "核心专有实体标签4"],',
      '  "headings": ["第1章 概述", "第2章 架构设计", ...],',
      '  "cleanedContent": "清洗去噪后的高信息密度精要正文（200~800字，保留最重要规程、结论与事实）",',
      '  "extractedData": { /* 提取的关键业务数据键值对，若无则设为 null */ }',
      '}',
    ].join('\n\n');

    try {
      const response = await axios.post<{ response?: string }>(
        `${aiOrchestratorUrl}/ai/chat`,
        {
          message: prompt,
          modelId: options?.modelId || 'default',
          config: { mode: 'chat' },
        },
        {
          timeout: 90000,
          headers: getInternalServiceHeaders(),
        }
      );

      const reply = String(response.data?.response || '').trim();
      const parsed = this.parseAiJsonResponse(reply);
      if (parsed && typeof parsed === 'object') {
        const charCount = text.length;
        const wordCount = text.split(/\s+/).filter(Boolean).length;
        const readingTimeMinutes = Math.max(1, Math.ceil(charCount / 500));

        // 启发式兜底数据，用于事实数据合并
        const heuristicDigest = this.extractDigestFromText(text, fileName, mimeType);

        // 过滤 keyTopics 中的通用动作词与停用词
        let rawTopics: string[] = [];
        if (Array.isArray(parsed.keyTopics) && parsed.keyTopics.length > 0) {
          rawTopics = parsed.keyTopics.map(String);
        } else {
          rawTopics = heuristicDigest.keyTopics;
        }

        const filteredTopics = this.filterKeyTopics(rawTopics);

        // 深度合并结构化事实数据（AI 提取与规则模式提取互补）
        const mergedExtractedData: Record<string, any> = {
          ...(heuristicDigest.extractedData || {}),
        };
        if (parsed.extractedData && typeof parsed.extractedData === 'object' && !Array.isArray(parsed.extractedData)) {
          for (const [k, v] of Object.entries(parsed.extractedData)) {
            if (v !== null && v !== undefined && String(v).trim()) {
              mergedExtractedData[k] = v;
            }
          }
        }

        return {
          summary: parsed.summary || heuristicDigest.summary,
          keyTopics: filteredTopics.length > 0 ? filteredTopics : heuristicDigest.keyTopics,
          headings:
            Array.isArray(parsed.headings) && parsed.headings.length > 0
              ? parsed.headings.map(String).slice(0, 15)
              : heuristicDigest.headings,
          charCount,
          wordCount,
          readingTimeMinutes,
          extractedAt: new Date().toISOString(),
          hasExtractedText: true,
          cleanedContent:
            typeof parsed.cleanedContent === 'string' && parsed.cleanedContent.trim().length > 0
              ? parsed.cleanedContent.trim()
              : undefined,
          extractedData: Object.keys(mergedExtractedData).length > 0 ? mergedExtractedData : null,
          cleanedByAi: true,
          aiModel: options?.modelId || 'default',
          cleanPrompt: customPrompt || undefined,
        };
      }
    } catch (err: any) {
      this.logger.warn(
        `AI digest extraction failed for ${fileName}: ${err.message}. Falling back to heuristic.`
      );
    }

    // 优雅降级到启发式规则提取
    const fallback = this.extractDigestFromText(text, fileName, mimeType);
    return {
      ...fallback,
      cleanedByAi: false,
      cleanedContent: `（AI 清洗未能成功响应，已降级为规则启发式摘要）`,
    };
  }

  private filterKeyTopics(rawTopics: string[]): string[] {
    return rawTopics
      .map((t) => t.trim())
      .filter((t) => {
        const lower = t.toLowerCase();
        return (
          t.length >= 2 &&
          !STOP_WORDS.has(lower) &&
          !GENERIC_ACTION_TERMS.has(lower) &&
          !GENERIC_ACTION_TERMS.has(t)
        );
      })
      .slice(0, 8);
  }

  private resolveImageMimeType(fileName: string, mimeType?: string | null): string | null {
    if (mimeType && mimeType.startsWith('image/') && !mimeType.includes('svg')) {
      return mimeType;
    }
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    return null;
  }

  /**
   * 针对无法提取纯文本的附件（图片通过多模态视觉识别，其他无文本附件基于文件名与元数据归纳）生成标签与摘要
   */
  public async extractMetadataDigestWithAi(
    nodeId: string,
    storagePath: string,
    fileName: string,
    mimeType?: string | null,
    options?: RegenerateDigestDto
  ): Promise<WorkspaceFileDigest> {
    const aiOrchestratorUrl = getAiOrchestratorUrl();
    const customPrompt = (options?.promptInstructions || '').trim();
    const heuristicTopics = this.extractKeyTopics('', fileName);

    const imageMime = this.resolveImageMimeType(fileName, mimeType);
    let imageFiles: Array<{
      fileId: string;
      fileName: string;
      mimeType: string;
      size: number;
      content: string;
    }> = [];

    if (imageMime && storagePath) {
      try {
        if (await this.storage.exists(storagePath)) {
          const buf = await this.storage.getFile(storagePath);
          // 限制单张图片 <= 10MB，避免超大 base64 请求超时
          if (buf && buf.length > 0 && buf.length <= 10 * 1024 * 1024) {
            imageFiles = [
              {
                fileId: nodeId,
                fileName,
                mimeType: imageMime,
                size: buf.length,
                content: buf.toString('base64'),
              },
            ];
          }
        }
      } catch (err: any) {
        this.logger.warn(`Failed to read image buffer for ${fileName}: ${err?.message || err}`);
      }
    }

    const hasImage = imageFiles.length > 0;
    const prompt = [
      '你是一个专业的企业知识库多模态文档分类与标签提炼专家。',
      hasImage
        ? '请仔细识别并理解附带图片的真实画面内容（包括其中的架构图、文字、图表、界面、核心概念与技术实体），提炼 3~6 个高价值的领域/实体/主题标签（keyTopics），并给出 100~200 字的准确内容摘要（summary）。'
        : '当前文件未能提取出纯文本正文（可能是扫描版 PDF、纯图幻灯片或二进制附件）。请仅根据文件名和文件类型元数据，提炼 3~6 个高价值的领域/实体/主题标签（keyTopics），并给出简明摘要（summary，切勿编造文件内部未体现的具体数值或细节）。',
      '严禁输出无区分度的动词或泛词（如“截图”、“screenshot”、“解决方案”、“分析”、“报告”、“总结”、“附件”、“文件”等空洞词），优先提取品牌/厂商名、产品名、技术栈、业务领域、架构概念等专有名词。',
      customPrompt ? `补充要求：${customPrompt}` : '',
      `文件名：${fileName}`,
      `MIME类型：${imageMime || mimeType || '未知'}`,
      '',
      '请严格输出合法 JSON（不要输出 markdown 代码块以外的额外废话）：',
      '{',
      hasImage
        ? '  "summary": "100~200字的图片真实内容摘要（概括画面中的核心主题、架构、关键文字或结论）",'
        : '  "summary": "简明扼要的附件主题说明（注明未提取到文本层，基于文件名元数据归纳）",',
      '  "keyTopics": ["领域/实体标签1", "领域/实体标签2", "领域/实体标签3"]',
      '}',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const response = await axios.post<{ response?: string }>(
        `${aiOrchestratorUrl}/ai/chat`,
        {
          message: prompt,
          modelId: options?.modelId || 'default',
          config: { mode: 'chat' },
          ...(hasImage ? { files: imageFiles } : {}),
        },
        {
          timeout: 90000,
          headers: getInternalServiceHeaders(),
        }
      );

      const reply = String(response.data?.response || '').trim();
      const parsed = this.parseAiJsonResponse(reply);
      if (parsed && typeof parsed === 'object') {
        const rawTopics = Array.isArray(parsed.keyTopics) ? parsed.keyTopics.map(String) : [];
        const filteredTopics = this.filterKeyTopics(rawTopics);
        return {
          summary:
            typeof parsed.summary === 'string' && parsed.summary.trim()
              ? parsed.summary.trim()
              : `（未提取到文本层，基于文件名元数据归纳）${fileName}`,
          keyTopics: filteredTopics.length > 0 ? filteredTopics : heuristicTopics,
          headings: [],
          charCount: 0,
          wordCount: 0,
          readingTimeMinutes: 1,
          extractedAt: new Date().toISOString(),
          hasExtractedText: false,
          extractedData: null,
          cleanedByAi: true,
          aiModel: options?.modelId || 'default',
          cleanPrompt: customPrompt || undefined,
        };
      }
    } catch (err: any) {
      this.logger.warn(
        `AI metadata digest extraction failed for ${fileName}: ${err.message}. Falling back to filename heuristics.`
      );
    }

    return {
      summary: `（该附件暂未提取到文本层，已基于文件名自动提取基础标签）${fileName}`,
      keyTopics: heuristicTopics,
      headings: [],
      charCount: 0,
      wordCount: 0,
      readingTimeMinutes: 1,
      extractedAt: new Date().toISOString(),
      hasExtractedText: false,
      extractedData: null,
      cleanedByAi: false,
    };
  }

  private parseAiJsonResponse(content: string): any {
    if (!content) return null;
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      return JSON.parse(jsonMatch[0]);
    } catch {
      return null;
    }
  }

  /**
   * 统计工作空间内文档的 AI 清洗与卡片覆盖情况
   */
  public async getDigestStats(workspaceId: string): Promise<WorkspaceDigestStatsDto> {
    const tempFolders = await this.prisma.workspaceNode.findMany({
      where: {
        workspaceId,
        type: 'folder',
        OR: [
          { name: { contains: 'temp', mode: 'insensitive' } },
          { name: { contains: '临时工作区' } },
        ],
      },
      select: { id: true },
    });
    const tempFolderIds = new Set(tempFolders.map((f: any) => f.id));

    const files = await this.prisma.workspaceNode.findMany({
      where: { workspaceId, type: 'file' },
      select: { id: true, parentId: true, digestJson: true },
    });

    const validFiles =
      tempFolderIds.size > 0
        ? files.filter((f: any) => !f.parentId || !tempFolderIds.has(f.parentId))
        : files;

    const totalFiles = validFiles.length;
    let aiCleanedFiles = 0;
    let ruleDigestFiles = 0;
    let noDigestFiles = 0;

    for (const f of validFiles) {
      if (!f.digestJson) {
        noDigestFiles++;
      } else if ((f.digestJson as any)?.cleanedByAi) {
        aiCleanedFiles++;
      } else {
        ruleDigestFiles++;
      }
    }

    const coveragePercent =
      totalFiles > 0 ? Math.round((aiCleanedFiles / totalFiles) * 100) : 100;

    return {
      totalFiles,
      aiCleanedFiles,
      ruleDigestFiles,
      noDigestFiles,
      coveragePercent,
    };
  }

  /**
   * 批量调用重新生成文档结构化摘要卡片 / AI 批量与全量清洗
   */
  public async batchRegenerateDigest(
    workspaceId: string,
    nodeIds: string[] | undefined,
    options?: BatchRegenerateDigestDto
  ): Promise<{
    total: number;
    successful: number;
    failed: number;
    results: Array<{ nodeId: string; name: string; success: boolean; error?: string }>;
  }> {
    const tempFolders = await this.prisma.workspaceNode.findMany({
      where: {
        workspaceId,
        type: 'folder',
        OR: [
          { name: { contains: 'temp', mode: 'insensitive' } },
          { name: { contains: '临时工作区' } },
        ],
      },
      select: { id: true },
    });
    const tempFolderIds = new Set(tempFolders.map((f: any) => f.id));

    const scope = options?.scope || (nodeIds && nodeIds.length > 0 ? 'selected' : 'all');
    const whereCondition: any = { workspaceId, type: 'file' };

    if (scope === 'selected' && nodeIds && nodeIds.length > 0) {
      whereCondition.id = { in: nodeIds };
    } else if (scope === 'folder' && options?.folderId) {
      whereCondition.parentId = options.folderId;
    }

    let nodes = await this.prisma.workspaceNode.findMany({
      where: whereCondition,
    });

    if (tempFolderIds.size > 0 && scope !== 'selected') {
      nodes = nodes.filter((n: any) => !n.parentId || !tempFolderIds.has(n.parentId));
    }

    if (scope === 'uncleaned') {
      nodes = nodes.filter((n: any) => !n.digestJson || !(n.digestJson as any)?.cleanedByAi);
    }

    const results: Array<{ nodeId: string; name: string; success: boolean; error?: string }> = [];
    let successful = 0;
    let failed = 0;

    const CONCURRENCY = 3;
    for (let i = 0; i < nodes.length; i += CONCURRENCY) {
      const chunk = nodes.slice(i, i + CONCURRENCY);
      await Promise.all(
        chunk.map(async (node: any) => {
          if (!node.storagePath) {
            results.push({ nodeId: node.id, name: node.name, success: false, error: '无存储路径' });
            failed++;
            return;
          }
          try {
            const digest = await this.generateAndSaveDigest(
              node.id,
              node.storagePath,
              node.name,
              node.mimeType,
              options
            );
            if (!digest) {
              results.push({ nodeId: node.id, name: node.name, success: false, error: '文本提取返回空或格式不受支持' });
              failed++;
              return;
            }
            results.push({ nodeId: node.id, name: node.name, success: true });
            successful++;
          } catch (err: any) {
            results.push({ nodeId: node.id, name: node.name, success: false, error: err.message });
            failed++;
          }
        })
      );
    }

    return {
      total: nodes.length,
      successful,
      failed,
      results,
    };
  }
}

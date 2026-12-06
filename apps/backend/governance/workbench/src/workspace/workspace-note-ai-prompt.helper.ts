import type { SaveTextNoteDto } from './dto/workspace.dto';

export interface ContextTurnEntry {
  turnNumber: number;
  id?: string;
  role: string;
  content: string;
  isTarget: boolean;
}

export interface ContextFlowBuildResult {
  contextFlowText: string;
  targetTurnNumber: number;
  turnEntries: ContextTurnEntry[];
}

export interface ParsedNoteRefinement {
  folderName?: string;
  title?: string;
  topicSummaryScope?: string;
  includedTurnNumbers?: number[];
  tags?: string[];
  summary?: string;
  refinedContent?: string;
  artifactsDescription?: Array<{ fileName?: string; description?: string }>;
}

const TOTAL_CONTEXT_CHAR_BUDGET = 42_000;
const TARGET_TURN_MAX_CHARS = 24_000;
const MIN_NON_TARGET_TURN_CHARS = 1_200;

/**
 * 在保留上下文头尾关键信息（安装、管理、配置参数与局限性常位于后半段）的前提下裁剪超长轮次。
 */
export function truncatePreserveHeadAndTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 200) return `${text.slice(0, maxChars)}\n...(内容较长，略)...`;
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = Math.max(0, maxChars - headChars - 24);
  return `${text.slice(0, headChars)}\n\n...(中间部分较长，已省略)...\n\n${text.slice(text.length - tailChars)}`;
}

/**
 * 构建多轮上下文序列：
 * - 在总预算（42,000 字符）内完整保留所有轮次正文，不做一刀切 3,400 字截断；
 * - 超出总预算时优先保障目标轮次及紧邻提问完整，并采用“头+尾”保留策略压缩较远轮次。
 */
export function buildContextFlow(dto: SaveTextNoteDto): ContextFlowBuildResult {
  const messages = Array.isArray(dto.contextMessages) ? dto.contextMessages : [];
  if (messages.length === 0) {
    return { contextFlowText: '', targetTurnNumber: 1, turnEntries: [] };
  }

  let targetIdx = dto.targetMessageId
    ? messages.findIndex((m) => m.id === dto.targetMessageId)
    : -1;
  if (targetIdx < 0) {
    targetIdx = messages.length - 1;
  }

  const turnEntries: ContextTurnEntry[] = messages.map((msg, idx) => {
    const isTarget = idx === targetIdx;
    const rawMsgContent = String(msg.content || '').trim();
    const fullDtoContent = String(dto.content || '').trim();
    // 对目标助手回答轮次优先保留未截断的 dto.content（避免替换 user 提问消息）
    const content =
      isTarget && msg.role === 'assistant' && fullDtoContent.length > rawMsgContent.length
        ? fullDtoContent
        : rawMsgContent;

    return {
      turnNumber: idx + 1,
      id: msg.id,
      role: msg.role,
      content,
      isTarget,
    };
  });

  const rawTotalChars = turnEntries.reduce((sum, entry) => sum + entry.content.length, 0);
  const allocatedCaps = new Map<number, number>();

  if (rawTotalChars <= TOTAL_CONTEXT_CHAR_BUDGET) {
    for (const entry of turnEntries) {
      allocatedCaps.set(entry.turnNumber, entry.content.length);
    }
  } else {
    let remainingBudget = TOTAL_CONTEXT_CHAR_BUDGET;
    const anchorPrevTurn = targetIdx > 0 ? turnEntries[targetIdx - 1].turnNumber : -1;

    for (const entry of turnEntries) {
      if (entry.isTarget || entry.turnNumber === anchorPrevTurn) {
        const cap = Math.min(entry.content.length, TARGET_TURN_MAX_CHARS);
        allocatedCaps.set(entry.turnNumber, cap);
        remainingBudget -= cap;
      }
    }

    const otherEntries = turnEntries
      .filter((e) => !allocatedCaps.has(e.turnNumber))
      .sort((a, b) => Math.abs(a.turnNumber - 1 - targetIdx) - Math.abs(b.turnNumber - 1 - targetIdx));

    const otherRawTotal = otherEntries.reduce((sum, e) => sum + e.content.length, 0);
    const safePool = Math.max(remainingBudget, otherEntries.length * MIN_NON_TARGET_TURN_CHARS);

    for (const entry of otherEntries) {
      if (otherRawTotal <= safePool) {
        allocatedCaps.set(entry.turnNumber, entry.content.length);
      } else {
        const proportional = Math.floor((entry.content.length / otherRawTotal) * safePool);
        allocatedCaps.set(entry.turnNumber, Math.max(MIN_NON_TARGET_TURN_CHARS, proportional));
      }
    }
  }

  const contextFlowText = turnEntries
    .map((entry) => {
      const targetMarker = entry.isTarget ? ' 🎯【用户当前选中的保存目标轮次】' : '';
      const roleLabel =
        entry.role === 'user' ? '用户提问' : entry.role === 'assistant' ? 'AI回答' : '系统说明';
      const cap = allocatedCaps.get(entry.turnNumber) ?? entry.content.length;
      const packedContent = truncatePreserveHeadAndTail(entry.content, cap);
      return `### 轮次 [${entry.turnNumber}] (${roleLabel})${targetMarker}\n${packedContent}`;
    })
    .join('\n\n');

  return {
    contextFlowText,
    targetTurnNumber: targetIdx + 1,
    turnEntries,
  };
}

/**
 * 构建知识归档与多轮同主题重构 Prompt。
 */
export function buildNoteRefinementPrompt(params: {
  hasMultiTurnContext: boolean;
  dateTag: string;
  contextFlowText: string;
  userQuestion: string;
  rawContent: string;
  artifactsContext: string;
  rawDataText: string | null;
}): string {
  const {
    hasMultiTurnContext,
    dateTag,
    contextFlowText,
    userQuestion,
    rawContent,
    artifactsContext,
    rawDataText,
  } = params;

  if (hasMultiTurnContext) {
    return [
      '你是一个企业级 AI 智能运维与知识资产工程师。',
      '用户在一段包含多轮交互的长会话中，针对特定的一轮回答（已标记为 🎯【用户当前选中的保存目标轮次】）点击了【保存到知识库】。',
      '在真实会话中，可能会穿插探讨多个不同的技术或业务主题（例如：a1 a2 探讨环境部署，b1 b2 b3 深入研讨特定工具特性，c1 c2 调试容器构建）。',
      '',
      '请严格执行以下两阶段工作法完成知识归档与重构：',
      '【第一阶段：智能识别目标主题范围（Topic Boundary Detection）】',
      '- 以 🎯【用户当前选中的保存目标轮次】为核心锚点进行语境探测与指代消解。',
      '- 向前（及向后）回溯，精准圈定与目标轮次探讨【同一核心产品/技术方案/业务任务】的连续轮次（例如若目标轮次追问“支持ubuntu系统吗”或“和omlx比较一下”，需识别其承接前序轮次对该工具/项目的详细定义，将其与前序关于该主体的特性、管理方式、对比评测聚合为同一主题）。',
      '- 【严格剔除不相干上下文】：如果更早前或后续存在完全无关的其它任务，坚决将其剔除，严禁将无关主题拼凑进本报告！',
      '',
      '【第二阶段：同主题高保真综合提炼（Full-Topic High-Fidelity Synthesis）】',
      '- 【锚点主体优先与实体严禁混淆】：文件夹命名、主标题与主叙事结构必须以 🎯 锚点轮次探讨的核心主题与对比对象为主轴。当关联轮次涉及 2 个以上产品/工具（例如第 2 轮详解 A、第 3 轮对比 A 与 B、第 4 轮对比 A 与 C）时，必须为每个实体设立清晰独立的章节或对照矩阵，严禁把 A 的特性写到 B 的对比小节标题下！',
      '- 【高信息密度保真原则】：严禁为了压缩篇幅而删除关联轮次中的关键技术与管理细节！必须完整保留同主题轮次中的：架构原理、**管理与运维能力（如 MCP Server、Manager 管理端、Admin Dashboard、模型下载与驱逐/调度管理、CLI 配置参数表）**、实测性能数据表、支持模型清单、安装命令以及注意事项/局限性。',
      '- 确保即便未阅读原始长对话的读者，也能通过本归档文档获得与该主题相关全部轮次的完整全貌。',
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
      `  "folderName": "规范命名的专属文件夹名称。必须严格遵守格式：${dateTag}_[分类标签]_[核心业务主题]，例如：${dateTag}_技术调研_DeepSeek Harness安装配置指南，或者 ${dateTag}_技术对比_Strata与oMLX推理引擎对比。分类为2~4个汉字，核心主题为6~20个汉字，不要有特殊符号",`,
      '  "title": "高度凝练、结构清晰的中文文档标题（不超过 30 个字，准确反映 🎯 锚点轮次的核心主体与关联内容）",',
      '  "topicSummaryScope": "一句话说明识别出的同主题范围（例如：汇总 Strata 架构/管理/性能解析及其与 oMLX、LocModel 的对比选型）",',
      '  "includedTurnNumbers": [1, 2, 3],',
      '  "tags": ["3~6个紧密关联本主题具体内容的核心实体与领域专有名词（每个标签必须为2~6字的专有名词，如公司名、产品名、业务领域名、技术栈名）。【严禁动词与泛词】：严禁输出“解决方案”、“技术调研”、“分析”、“报告”、“总结”、“指南”、“AI沉淀”、“知识候选”等空洞标签"],',
      '  "summary": "150~250字的高浓度业务与运维执行摘要",',
      '  "refinedContent": "高保真、层级分明的结构化 Markdown 正文（覆盖所有 includedTurnNumbers 中的核心结论、架构、管理运维/CLI参数、性能对比表、安装实操与局限性；不要包含一级标题，使用 ## 与 ### 分块。若原文包含图片语法 ![...](...)，请务必原样保留！）",',
      '  "artifactsDescription": [',
      '    { "fileName": "文件名.ext", "description": "一句话介绍该交付文件的具体内容和作用" }',
      '  ]',
      '}',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  return [
    '你是一个企业级 AI 智能运维与知识资产工程师。',
    '用户在沙盒环境中进行了一次工作会话，现需要将本次会话成果归档到工作空间的一个专属文件夹中。',
    '请根据以下用户提问、AI 回答、底层原始数据以及生成的交付文件列表，完成两项任务：',
    '1. 为本次成果创建规范的专属文件夹名称，以便于日后翻阅和管理。',
    '2. 将会话与产物提炼为高保真、结构清晰的 Markdown 总结报告（完整保留参数表、管理配置命令、性能指标与实操步骤）。',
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
    '  "tags": ["3~6个紧密关联本会话具体内容的核心实体与领域专有名词（每个标签必须为2~6字的专有名词，如公司名、产品名、业务领域名、技术栈名）。【严禁动词与泛词】：严禁输出“解决方案”、“技术调研”、“分析”、“报告”、“总结”、“指南”、“AI沉淀”、“知识候选”等空洞标签"],',
    '  "summary": "150~250字的高浓度业务与运维执行摘要",',
    '  "refinedContent": "清洗去噪、层级分明的结构化 Markdown 正文（完整保留核心结论、关键细节、参数表与实操建议，不要包含一级标题，使用 ## 与 ### 分块。若原文包含图片语法 ![...](...)，请务必在正文相应位置原样保留完整的图片引用语法，严禁丢弃图片！）",',
    '  "artifactsDescription": [',
    '    { "fileName": "文件名.ext", "description": "一句话介绍该交付文件的具体内容和作用" }',
    '  ]',
    '}',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 解析大模型返回的 JSON 提炼结果，支持 markdown 围栏与未转义控制字符容错。
 */
export function parseAiNoteJsonResponse(content: string): ParsedNoteRefinement | null {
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
    try {
      const cleaned = jsonMatch[0].replace(/[\u0000-\u001F\u007F-\u009F]/g, (c) => {
        if (c === '\n') return '\\n';
        if (c === '\r') return '\\r';
        if (c === '\t') return '\\t';
        return '';
      });
      return JSON.parse(cleaned);
    } catch {
      try {
        const folderMatch = text.match(/"folderName"\s*:\s*"([^"]+)"/);
        const titleMatch = text.match(/"title"\s*:\s*"([^"]+)"/);
        const topicMatch = text.match(/"topicSummaryScope"\s*:\s*"([^"]+)"/);
        const turnsMatch = text.match(/"includedTurnNumbers"\s*:\s*\[([^\]]*)\]/);
        const summaryMatch = text.match(/"summary"\s*:\s*"([^"]+)"/);
        const contentMatch = text.match(/"refinedContent"\s*:\s*"([\s\S]*?)"(?:\s*,\s*"\w+"|\s*\})/);
        if (titleMatch && titleMatch[1]) {
          const parsedTurns = turnsMatch
            ? turnsMatch[1]
                .split(',')
                .map((n) => Number(n.trim()))
                .filter((n) => Number.isInteger(n) && n > 0)
            : undefined;
          return {
            folderName: folderMatch ? folderMatch[1] : undefined,
            title: titleMatch[1],
            topicSummaryScope: topicMatch ? topicMatch[1] : undefined,
            includedTurnNumbers: parsedTurns && parsedTurns.length > 0 ? parsedTurns : undefined,
            summary: summaryMatch ? summaryMatch[1] : undefined,
            refinedContent: contentMatch
              ? contentMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"')
              : undefined,
          };
        }
      } catch {
        // ignore regex fallback errors
      }
      return null;
    }
  }
}

/**
 * 信息保真兜底：当模型将多轮同主题内容过度压缩（正文长度低于相关原始文本的 55%）时，
 * 自动补充关联轮次的完整技术/管理细节归档，避免前序参数表、管理方式与限制说明静默丢失。
 */
export function appendAssociatedTurnsIfOverCompressed(params: {
  refinedBody: string;
  turnEntries: ContextTurnEntry[];
  includedTurnNumbers?: number[];
  rawContent: string;
}): string {
  const { refinedBody, turnEntries, includedTurnNumbers, rawContent } = params;
  if (turnEntries.length <= 1) {
    if (rawContent.length > 2_000 && refinedBody.length < rawContent.length * 0.45) {
      return `${refinedBody}\n\n## 📑 原始完整分析明细（防遗漏补全）\n\n${rawContent}`;
    }
    return refinedBody;
  }

  const validIncludedSet = new Set(
    Array.isArray(includedTurnNumbers)
      ? includedTurnNumbers.filter((n) => Number.isInteger(n) && n > 0)
      : []
  );

  // 若模型明确标注了同主题轮次，则以这些轮次作为关联范围；未标注时仅校验目标轮次自身是否被过度压缩
  if (validIncludedSet.size === 0) {
    if (rawContent.length > 2_000 && refinedBody.length < rawContent.length * 0.45) {
      return `${refinedBody}\n\n## 📑 原始完整分析明细（防遗漏补全）\n\n${rawContent}`;
    }
    return refinedBody;
  }

  const includedAssistantTurns = turnEntries.filter(
    (entry) =>
      entry.role === 'assistant' &&
      validIncludedSet.has(entry.turnNumber) &&
      entry.content.length >= 400
  );

  const totalSourceChars = includedAssistantTurns.reduce((sum, e) => sum + e.content.length, 0);
  if (
    includedAssistantTurns.length < 2 ||
    totalSourceChars <= 3_000 ||
    refinedBody.length >= totalSourceChars * 0.55
  ) {
    return refinedBody;
  }

  const turnByNumber = new Map(turnEntries.map((e) => [e.turnNumber, e]));
  const nonTargetTurns = includedAssistantTurns.filter((e) => !e.isTarget);
  if (nonTargetTurns.length === 0) {
    return refinedBody;
  }

  const sections: string[] = [
    refinedBody,
    '',
    '## 📑 同主题关联对话完整明细（自动保真补全）',
    '> 为防止多轮总结时遗漏关键配置参数、管理功能、实测数据表与限制条件，以下保留本次同主题前序/关联轮次的完整技术明细：',
  ];

  for (const ansTurn of nonTargetTurns) {
    const prevUser = turnByNumber.get(ansTurn.turnNumber - 1);
    const headingTitle =
      prevUser?.role === 'user' && prevUser.content.trim()
        ? prevUser.content.trim().slice(0, 60)
        : `关联轮次 [${ansTurn.turnNumber}]`;
    sections.push('');
    sections.push(`### 关联轮次 [${ansTurn.turnNumber}]：${headingTitle}`);
    sections.push('');
    sections.push(ansTurn.content);
  }

  return sections.join('\n');
}

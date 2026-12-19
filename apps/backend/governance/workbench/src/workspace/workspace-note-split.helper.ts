import type { SaveTextNoteDto } from './dto/workspace.dto';
import type { ContextTurnEntry } from './workspace-note-ai-prompt.helper';

export const MULTI_DOC_SPLIT_MIN_TURNS = 2;
export const MULTI_DOC_SPLIT_CHAR_THRESHOLD = 10_000;
export const MIN_SUBSTANTIAL_TURN_CHARS = 400;

export interface SubDocumentDraft {
  index: number;
  turnNumber: number;
  isTarget: boolean;
  messageId?: string;
  userPrompt: string;
  title: string;
  fileName: string;
  markdown: string;
  charCount: number;
  readingTimeMinutes: number;
  headings: string[];
}

export interface SplitDecision {
  shouldSplit: boolean;
  associatedTurns: ContextTurnEntry[];
  totalSourceChars: number;
}

const GENERIC_SUB_HEADINGS = new Set([
  '核心要点与记录',
  '核心要点',
  '要点总结',
  '核心定位对比',
  '核心结论',
  '对比分析',
  '详细对比',
  '总结建议',
  '目录',
  '引言',
  '概述',
  '总结',
  '归纳',
  '简介',
  '详情',
]);

const PREAMBLE_FILLER_REGEX =
  /^(?:好的|收到|明白|没问题|当然|现在我已经|我已经|让我|下面|接下来|根据(?:你的|上面的|目前的|检索)).*/;

const TRAILING_CONVERSATIONAL_NOISE_REGEX =
  /(?:注意本轮我只有[^。\n]*(?:无法|不能)[^。\n]*文件|^(?:如果你?需要我|需要我把|如果希望我|告诉我方向即可|如需进一步)[^\n]*(?:告诉我|说一声|随时告诉我|无法在此环境|对话形式给出))/;

/**
 * Resolve all substantial assistant turns belonging to the same topic (always keeping the target turn if substantial).
 */
export function resolveAssociatedAssistantTurns(
  turnEntries: ContextTurnEntry[],
  includedTurnNumbers?: number[]
): ContextTurnEntry[] {
  if (!Array.isArray(turnEntries) || turnEntries.length === 0) {
    return [];
  }

  const validIncludedSet = new Set(
    Array.isArray(includedTurnNumbers)
      ? includedTurnNumbers.filter((n) => Number.isInteger(n) && n > 0)
      : []
  );

  if (validIncludedSet.size === 0) {
    return [];
  }

  return turnEntries
    .filter(
      (entry) =>
        entry.role === 'assistant' &&
        entry.content.length >= MIN_SUBSTANTIAL_TURN_CHARS &&
        (validIncludedSet.has(entry.turnNumber) || entry.isTarget)
    )
    .sort((a, b) => a.turnNumber - b.turnNumber);
}

/**
 * Evaluate whether a multi-turn note should be split into an overview + per-turn sub-documents.
 */
export function evaluateMultiDocSplit(params: {
  folderNodeId: string;
  noteNodeId: string;
  isAiRefined: boolean;
  turnEntries: ContextTurnEntry[];
  includedTurnNumbers?: number[];
}): SplitDecision {
  const { folderNodeId, noteNodeId, isAiRefined, turnEntries, includedTurnNumbers } = params;

  if (!folderNodeId || folderNodeId === noteNodeId || !isAiRefined) {
    return { shouldSplit: false, associatedTurns: [], totalSourceChars: 0 };
  }

  const associatedTurns = resolveAssociatedAssistantTurns(turnEntries, includedTurnNumbers);
  const totalSourceChars = associatedTurns.reduce((sum, entry) => sum + entry.content.length, 0);

  const shouldSplit =
    associatedTurns.length >= MULTI_DOC_SPLIT_MIN_TURNS &&
    totalSourceChars >= MULTI_DOC_SPLIT_CHAR_THRESHOLD;

  return {
    shouldSplit,
    associatedTurns,
    totalSourceChars,
  };
}

/**
 * Strip conversational opening preambles and trailing tool-limitation/offer boilerplate while preserving technical content and citations.
 */
export function sanitizeTurnMarkdownForArchive(rawContent: string): string {
  const normalized = String(rawContent || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');
  let startIdx = 0;

  // Strip a short conversational preamble if followed shortly by "---" or a Markdown heading.
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx >= 0) {
    const firstLine = lines[firstNonEmptyIdx].trim();
    const isStructuralStart =
      /^#{1,6}\s+/.test(firstLine) ||
      firstLine.startsWith('>') ||
      firstLine.startsWith('```') ||
      firstLine.startsWith('|') ||
      /^[-*+]\s+/.test(firstLine) ||
      /^\d+\.\s+/.test(firstLine);

    if (!isStructuralStart && firstLine.length < 300 && PREAMBLE_FILLER_REGEX.test(firstLine)) {
      for (let i = firstNonEmptyIdx + 1; i < Math.min(lines.length, firstNonEmptyIdx + 6); i++) {
        const probe = lines[i].trim();
        if (!probe) continue;
        if (probe === '---' || /^#{1,3}\s+/.test(probe)) {
          startIdx = probe === '---' ? i + 1 : i;
          while (startIdx < lines.length && lines[startIdx].trim() === '') {
            startIdx++;
          }
          break;
        }
        break;
      }
    }
  }

  const trimmedLines = lines.slice(startIdx);

  // Filter out trailing conversational closing offers / tool disclaimers (often placed right before "### 📚 资料与引用来源" or at the end).
  const cleanedLines: string[] = [];
  const totalLines = trimmedLines.length;
  const tailWindowStart = Math.max(0, totalLines - 15);

  for (let i = 0; i < totalLines; i++) {
    const line = trimmedLines[i];
    const trimmed = line.trim();
    if (i >= tailWindowStart && trimmed && TRAILING_CONVERSATIONAL_NOISE_REGEX.test(trimmed)) {
      // Also pop an immediately preceding standalone "---" if it was only separating the removed closing note.
      while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1].trim() === '') {
        cleanedLines.pop();
      }
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1].trim() === '---') {
        const nextMeaningful = trimmedLines.slice(i + 1).find((l) => l.trim().length > 0);
        if (!nextMeaningful || nextMeaningful.trim() === '---') {
          cleanedLines.pop();
        }
      }
      continue;
    }
    cleanedLines.push(line);
  }

  return cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cleanUserPromptLine(rawPrompt: string): string {
  return rawPrompt
    .trim()
    .replace(/^【当前(?:轮次用户上传附件|会话有效附件清单)】:[^\n]+(?:（[^）]+）)?\s*(?:用户指令[：:])?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeFileSegment(raw: string, maxLen = 48): string {
  const cleaned = raw
    .replace(/[`*_[\]]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.md$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

/**
 * Derive a clear title and deduplicated `01_...md` filename for a sub-document turn.
 */
export function deriveSubDocumentTitleAndFileName(params: {
  cleanedBody: string;
  userPrompt: string;
  index: number;
  usedFileNames: Set<string>;
}): { title: string; fileName: string } {
  const { cleanedBody, userPrompt, index, usedFileNames } = params;
  let candidateTitle = '';

  const lines = cleanedBody.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 10)) {
    const hMatch = line.match(/^#{1,2}\s+(.+)$/);
    if (!hMatch) continue;
    const rawHeading = hMatch[1].replace(/^[#\-*>\s]+/, '').replace(/\s+/g, ' ').trim();
    const strippedDecor = rawHeading.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    if (rawHeading.length >= 3 && !GENERIC_SUB_HEADINGS.has(strippedDecor)) {
      candidateTitle = rawHeading.replace(/[`*]/g, '').trim();
      break;
    }
  }

  if (!candidateTitle && userPrompt) {
    const cleanedQ = cleanUserPromptLine(userPrompt)
      .replace(/^(?:请问|请帮我|帮我|麻烦|查看|查询|看一下|查一下|找一下|参考|阅读|分析|总结)\s*/, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[？?。！!]$/, '')
      .trim();
    if (cleanedQ.length >= 3) {
      candidateTitle = cleanedQ;
    }
  }

  if (!candidateTitle) {
    candidateTitle = `专题分卷 ${index}`;
  }

  const displayTitle = candidateTitle.length > 60 ? candidateTitle.slice(0, 60).trim() : candidateTitle;
  const prefix = String(index).padStart(2, '0');
  const slug = sanitizeFileSegment(candidateTitle, 46) || `专题分卷_${prefix}`;

  let fileName = `${prefix}_${slug}.md`;
  let dedupCounter = 1;
  while (usedFileNames.has(fileName.toLowerCase())) {
    fileName = `${prefix}_${slug}_${dedupCounter}.md`;
    dedupCounter++;
  }
  usedFileNames.add(fileName.toLowerCase());

  return { title: displayTitle, fileName };
}

/**
 * Extract level 1-4 Markdown headings (capped at 16) for digest navigation.
 */
export function extractMarkdownHeadings(markdown: string, limit = 16): string[] {
  return markdown
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^#{1,4}\s+(.+)/.test(l))
    .map((l) => l.replace(/^#{1,4}\s+/, '').trim())
    .slice(0, limit);
}

/**
 * Build standalone Markdown sub-documents for each associated assistant turn.
 */
export function buildSubDocumentDrafts(params: {
  associatedTurns: ContextTurnEntry[];
  turnEntries: ContextTurnEntry[];
  overviewFileName: string;
  folderName: string;
  tags: string[];
  dto: SaveTextNoteDto;
  now: Date;
  aiModel: string;
}): SubDocumentDraft[] {
  const { associatedTurns, turnEntries, overviewFileName, folderName, tags, dto, now, aiModel } =
    params;

  const turnByNumber = new Map(turnEntries.map((t) => [t.turnNumber, t]));
  const usedFileNames = new Set<string>([overviewFileName.toLowerCase()]);
  const drafts: SubDocumentDraft[] = [];

  for (let idx = 0; idx < associatedTurns.length; idx++) {
    const turn = associatedTurns[idx];
    const index = idx + 1;
    const prevTurn = turnByNumber.get(turn.turnNumber - 1);
    const rawUserPrompt =
      prevTurn?.role === 'user'
        ? prevTurn.content
        : turn.isTarget && dto.userQuery
          ? dto.userQuery
          : '';
    const userPrompt = cleanUserPromptLine(rawUserPrompt);
    const cleanedBody = sanitizeTurnMarkdownForArchive(turn.content);

    const { title, fileName } = deriveSubDocumentTitleAndFileName({
      cleanedBody,
      userPrompt,
      index,
      usedFileNames,
    });

    const frontMatterLines = [
      '---',
      `title: ${JSON.stringify(title)}`,
      'type: "qa_subnote"',
      'status: "candidate"',
      'doc_role: "sub_document"',
      `parent_overview: ${JSON.stringify(overviewFileName)}`,
      `turn_number: ${turn.turnNumber}`,
      `is_target_turn: ${turn.isTarget}`,
      `created_at: ${JSON.stringify(now.toISOString())}`,
      `tags: ${JSON.stringify(tags)}`,
      `folder_name: ${JSON.stringify(folderName)}`,
      'source:',
      '  channel: "chat"',
      `  session_id: ${JSON.stringify(dto.sessionId || '')}`,
      `  message_id: ${JSON.stringify(turn.id || dto.messageId || '')}`,
      `  execution_id: ${JSON.stringify(dto.executionId || '')}`,
      `  skill_used: ${JSON.stringify(dto.skillUsed || '')}`,
      `ai_model: ${JSON.stringify(aiModel)}`,
      '---',
      '',
    ];

    const bodySections: string[] = [];
    const hasTopH1 = /^#\s+/.test(cleanedBody);
    const metaLines: string[] = [];
    if (userPrompt) {
      metaLines.push(`> 📌 **对应提问**：${userPrompt}`);
    }
    metaLines.push(`> 🔗 **所属总览**：[${overviewFileName}](./${encodeURIComponent(overviewFileName)})`);

    if (hasTopH1) {
      const firstNewline = cleanedBody.indexOf('\n');
      if (firstNewline > 0) {
        const h1Line = cleanedBody.slice(0, firstNewline).trim();
        const restBody = cleanedBody.slice(firstNewline + 1).trim();
        bodySections.push(h1Line, '', metaLines.join('  \n'), '', '---', '', restBody);
      } else {
        bodySections.push(cleanedBody, '', metaLines.join('  \n'));
      }
    } else {
      bodySections.push(`# ${title}`, '', metaLines.join('  \n'), '', '---', '', cleanedBody);
    }

    const fullMarkdown = `${frontMatterLines.join('\n')}\n${bodySections.join('\n')}\n`;
    const charCount = fullMarkdown.length;
    const readingTimeMinutes = Math.max(1, Math.ceil(charCount / 500));

    drafts.push({
      index,
      turnNumber: turn.turnNumber,
      isTarget: turn.isTarget,
      messageId: turn.id,
      userPrompt,
      title,
      fileName,
      markdown: fullMarkdown,
      charCount,
      readingTimeMinutes,
      headings: extractMarkdownHeadings(fullMarkdown, 16),
    });
  }

  return drafts;
}

/**
 * Build the navigation table section injected into `00_总览_<topic>.md`.
 */
export function buildOverviewSubDocsSection(subDocs: SubDocumentDraft[]): string[] {
  if (!Array.isArray(subDocs) || subDocs.length === 0) return [];

  const escapeCell = (text: string) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  const lines: string[] = [
    '## 📑 专题分卷导航',
    '> 本专题包含多轮深度对话，已按子主题拆分为独立分卷归档，点击下方链接可直接跳转查阅：',
    '',
    '| 序号 | 分卷文档 | 对应提问 | 篇幅 |',
    '| :--- | :--- | :--- | :--- |',
  ];

  for (const doc of subDocs) {
    const seq = String(doc.index).padStart(2, '0');
    const promptPreview = doc.userPrompt
      ? escapeCell(doc.userPrompt.length > 48 ? `${doc.userPrompt.slice(0, 48)}...` : doc.userPrompt)
      : escapeCell(doc.title);
    const targetTag = doc.isTarget ? ' *(保存锚点)*' : '';
    lines.push(
      `| ${seq} | [${escapeCell(doc.fileName)}](./${encodeURIComponent(doc.fileName)})${targetTag} | ${promptPreview} | ~${doc.charCount.toLocaleString('en-US')} 字 · ${doc.readingTimeMinutes} 分钟 |`
    );
  }

  lines.push('');
  return lines;
}

/**
 * Prefix overview filename with `00_总览_` cleanly without duplicating the prefix.
 */
export function formatOverviewFileName(baseFileName: string): string {
  const clean = baseFileName.replace(/^00_总览_/, '').trim();
  return `00_总览_${clean || '成果总结.md'}`;
}

import type { SearchEngineResponse, SearchResultItem } from './search-engine.types';

const DEFAULT_MAX_SNIPPET_CHARS = 600;
const MIN_SNIPPET_CHARS = 100;
const MAX_SNIPPET_CHARS = 4_000;
const DEFAULT_MAX_TOTAL_SNIPPET_CHARS = 4_800;

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'msclkid',
  'spm',
  'ref',
  'ref_src',
]);

function resolveBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * Normalizes a URL for cross-query deduplication by stripping fragments,
 * trailing slashes, and common tracking parameters.
 */
export function normalizeSearchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    const serialized = parsed.toString();
    return serialized.endsWith('/') ? serialized.slice(0, -1).toLowerCase() : serialized.toLowerCase();
  } catch {
    return trimmed.replace(/\/$/, '').toLowerCase();
  }
}

/**
 * Collapses excessive whitespace and truncates a snippet cleanly at a
 * sentence or word boundary so search responses stay token-efficient.
 */
export function truncateSearchSnippet(rawSnippet: string, maxChars: number): string {
  const normalized = rawSnippet
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  const candidate = normalized.slice(0, maxChars);
  const boundaryPatterns = [/[。！？.!?;；]\s*$/, /\n/, /\s+/];
  let cutIndex = maxChars;
  for (const pattern of boundaryPatterns) {
    const match = findLastMatch(candidate, pattern);
    if (match >= Math.floor(maxChars * 0.65)) {
      cutIndex = match;
      break;
    }
  }
  return `${candidate.slice(0, cutIndex).trimEnd()}…`;
}

function findLastMatch(text: string, pattern: RegExp): number {
  const globalPattern = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  );
  let lastIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = globalPattern.exec(text)) !== null) {
    lastIndex = match.index + (match[0].length > 0 && pattern.source.includes('。') ? match[0].length : 0);
    if (match[0].length === 0) break;
  }
  return lastIndex;
}

export type NormalizeSearchOptions = {
  maxSnippetChars?: number;
  maxTotalSnippetChars?: number;
};

/**
 * Deduplicates results by canonical URL and enforces per-item and total
 * snippet character budgets uniformly across all search providers.
 */
export function normalizeSearchResponse(
  response: SearchEngineResponse,
  options: NormalizeSearchOptions = {}
): SearchEngineResponse {
  const maxSnippetChars = resolveBoundedInt(
    options.maxSnippetChars ?? process.env.SEARCH_MAX_SNIPPET_CHARS,
    DEFAULT_MAX_SNIPPET_CHARS,
    MIN_SNIPPET_CHARS,
    MAX_SNIPPET_CHARS
  );
  const maxTotalSnippetChars = resolveBoundedInt(
    options.maxTotalSnippetChars ?? process.env.SEARCH_MAX_TOTAL_SNIPPET_CHARS,
    DEFAULT_MAX_TOTAL_SNIPPET_CHARS,
    maxSnippetChars,
    40_000
  );

  const byUrl = new Map<string, SearchResultItem>();
  for (const item of response.results || []) {
    const key = normalizeSearchUrl(item.url);
    if (!key) continue;
    const existing = byUrl.get(key);
    if (!existing || item.score > existing.score) {
      byUrl.set(key, item);
    }
  }

  let usedSnippetChars = 0;
  const normalizedResults: SearchResultItem[] = [];
  for (const item of byUrl.values()) {
    const remaining = maxTotalSnippetChars - usedSnippetChars;
    const itemLimit = remaining >= MIN_SNIPPET_CHARS
      ? Math.min(maxSnippetChars, remaining)
      : 0;
    const snippet = itemLimit > 0
      ? truncateSearchSnippet(item.snippet || '', itemLimit)
      : '';
    usedSnippetChars += snippet.length;
    normalizedResults.push({
      ...item,
      snippet,
    });
  }

  return {
    ...response,
    results: normalizedResults,
    resultCount: normalizedResults.length,
  };
}

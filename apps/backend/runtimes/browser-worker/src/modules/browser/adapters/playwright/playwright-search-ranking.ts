/**
 * Shared, policy-driven search result ranking and commercial-ad filtering
 * for browser-worker search scripts (list & click).
 *
 * Centralizes heuristics and exposes environment-based overrides so neither
 * ad signals nor scoring weights are duplicated or scattered inline.
 */

export interface SearchRankingWeights {
  resultHeadingBonus: number;
  headingInsideBonus: number;
  insideHeadingBonus: number;
  articleContainerBonus: number;
  listItemBonus: number;
  contentSectionBonus: number;
  chromeContainerPenalty: number;
  metadataContainerPenalty: number;
  metadataPathPenalty: number;
  textLengthMediumBonus: number;
  textLengthLongBonus: number;
  externalHostBonus: number;
  newTabBonus: number;
  shortImageLinkPenalty: number;
  genericCtaPenalty: number;
  scoreBandTolerance: number;
}

export interface SearchRankingPolicy {
  flagAttr: string;
  maxCandidates: number;
  minElementSizePx: number;
  excludeAds: boolean;
  fallbackToAdsWhenEmpty: boolean;
  rootSelectors: string[];
  resultCardSelectors: string[];
  chromeSelectors: string[];
  metadataSelectors: string[];
  resultHeadingSelectors: string[];
  trackingParamsToStrip: string[];
  adQueryParams: string[];
  adPathPatterns: string[];
  adCardAttributeSelectors: string[];
  adBadgeElementSelectors: string;
  adBadgeExactPattern: string;
  adCardTextPattern: string;
  adAriaLabelPattern: string;
  metadataPathPattern: string;
  genericCtaPattern: string;
  weights: SearchRankingWeights;
}

const DEFAULT_WEIGHTS: SearchRankingWeights = {
  resultHeadingBonus: 300,
  headingInsideBonus: 80,
  insideHeadingBonus: 60,
  articleContainerBonus: 35,
  listItemBonus: 20,
  contentSectionBonus: 15,
  chromeContainerPenalty: -120,
  metadataContainerPenalty: -70,
  metadataPathPenalty: -70,
  textLengthMediumBonus: 10,
  textLengthLongBonus: 10,
  externalHostBonus: 10,
  newTabBonus: 5,
  shortImageLinkPenalty: -20,
  genericCtaPenalty: -30,
  scoreBandTolerance: 50,
};

export const DEFAULT_SEARCH_RANKING_POLICY: SearchRankingPolicy = {
  flagAttr: 'data-ops-search-result-rank',
  maxCandidates: 20,
  minElementSizePx: 12,
  excludeAds: true,
  fallbackToAdsWhenEmpty: false,
  rootSelectors: ['[role="main"]', 'main', 'body'],
  resultCardSelectors: [
    '[data-tuiguang]',
    '[data-cmatchid]',
    '[data-is-ad]',
    '[data-text-ad]',
    '.c-container',
    '.result',
    '.result-op',
    '.g',
    '.b_algo',
    'article',
    '[role="article"]',
  ],
  chromeSelectors: ['header', 'nav', 'footer', 'aside', '[role="navigation"]', '[role="menu"]'],
  metadataSelectors: [
    '.author',
    '.byline',
    '.meta',
    '.metadata',
    '[rel="author"]',
    '[rel="tag"]',
    '.tags',
    '.tag-list',
    '.user-info',
    '.avatar',
    'time',
  ],
  resultHeadingSelectors: [
    '.c-container h3',
    'h3.t',
    '.g h3',
    '.b_algo h2',
    'article h2',
    'article h3',
    '[role="article"] h2',
    '[role="article"] h3',
  ],
  trackingParamsToStrip: [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'spm',
    'from',
  ],
  adQueryParams: [
    'bd_vid',
    'sdclkid',
    'utm_ad',
    'e_ad',
    'gclid',
    'msclkid',
    'dclid',
    'wbraid',
    'gbraid',
  ],
  adPathPatterns: ['/baidu\\.php\\?', '/aclk\\?', '/pagead/', '/adclick'],
  adCardAttributeSelectors: [
    '[data-tuiguang]',
    '[data-cmatchid]',
    '[data-is-ad="true"]',
    '[data-text-ad]',
    '[data-pos-type="ad"]',
    '.ec_tuiguang_pplink',
    '.ec_tuiguang_link',
    '.ec_wise_ad',
  ],
  adBadgeElementSelectors: 'span, a, em, div, i, small, label',
  adBadgeExactPattern: '^(广告|推广|商业推广|sponsored|promoted|ad)$',
  adCardTextPattern: '(?:^|\\s)(广告|商业推广|sponsored|promoted)(?:\\s|$)',
  adAriaLabelPattern: '(广告|商业推广|\\bsponsored\\b|\\bpromoted\\b|\\bad\\b)',
  metadataPathPattern:
    '\\/(user|users|author|member|tag|tags|topic|topics|category|categories|label)\\/',
  genericCtaPattern:
    '^(阅读全文|查看全文|查看详情|更多|详情|read more|view more|learn more|click here)$',
  weights: DEFAULT_WEIGHTS,
};

function parseCsvEnv(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

/**
 * Resolves the active search ranking policy from environment overrides merged
 * over the centralized defaults.
 */
export function resolveSearchRankingPolicy(
  env: NodeJS.ProcessEnv = process.env
): SearchRankingPolicy {
  let jsonOverride: Partial<SearchRankingPolicy> = {};
  if (env.BROWSER_SEARCH_POLICY_JSON) {
    try {
      const parsed = JSON.parse(env.BROWSER_SEARCH_POLICY_JSON);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonOverride = parsed as Partial<SearchRankingPolicy>;
      }
    } catch {
      // Ignore malformed override JSON and fall back to defaults/individual env vars.
    }
  }

  const adQueryParams =
    parseCsvEnv(env.BROWSER_SEARCH_AD_QUERY_PARAMS) ??
    jsonOverride.adQueryParams ??
    DEFAULT_SEARCH_RANKING_POLICY.adQueryParams;

  const adPathPatterns =
    parseCsvEnv(env.BROWSER_SEARCH_AD_PATH_PATTERNS) ??
    jsonOverride.adPathPatterns ??
    DEFAULT_SEARCH_RANKING_POLICY.adPathPatterns;

  const resultHeadingSelectors =
    parseCsvEnv(env.BROWSER_SEARCH_RESULT_HEADING_SELECTORS) ??
    jsonOverride.resultHeadingSelectors ??
    DEFAULT_SEARCH_RANKING_POLICY.resultHeadingSelectors;

  return {
    ...DEFAULT_SEARCH_RANKING_POLICY,
    ...jsonOverride,
    excludeAds: parseBooleanEnv(
      env.BROWSER_SEARCH_EXCLUDE_ADS,
      jsonOverride.excludeAds ?? DEFAULT_SEARCH_RANKING_POLICY.excludeAds
    ),
    fallbackToAdsWhenEmpty: parseBooleanEnv(
      env.BROWSER_SEARCH_FALLBACK_TO_ADS,
      jsonOverride.fallbackToAdsWhenEmpty ?? DEFAULT_SEARCH_RANKING_POLICY.fallbackToAdsWhenEmpty
    ),
    adQueryParams,
    adPathPatterns,
    resultHeadingSelectors,
    weights: {
      ...DEFAULT_WEIGHTS,
      ...(jsonOverride.weights || {}),
    },
  };
}

/**
 * Returns a pure browser-side JS snippet defining `rankAndTagSearchResults(limit)`.
 * Shared by both list and click actions so scoring and ad filtering cannot drift.
 */
export function buildSharedSearchRankingFunctionSource(): string {
  return `const rankAndTagSearchResults = (policy, requestedLimit) => {
    const FLAG_ATTR = policy.flagAttr;
    document.querySelectorAll('[' + FLAG_ATTR + ']').forEach((node) => {
      node.removeAttribute(FLAG_ATTR);
    });

    const isVisible = element => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== 'hidden'
        && style.display !== 'none'
        && rect.width > policy.minElementSizePx
        && rect.height > policy.minElementSizePx;
    };
    const normalizeText = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const badHref = href => !href
      || href.startsWith('#')
      || href.startsWith('javascript:')
      || href.startsWith('about:blank')
      || href.startsWith('data:');

    const adParamSet = new Set((policy.adQueryParams || []).map(p => String(p).toLowerCase()));
    const adPathRegexes = (policy.adPathPatterns || []).map(p => new RegExp(p, 'i'));
    const adBadgeExactRegex = new RegExp(policy.adBadgeExactPattern, 'i');
    const adCardTextRegex = new RegExp(policy.adCardTextPattern, 'i');
    const adAriaLabelRegex = new RegExp(policy.adAriaLabelPattern, 'i');
    const metadataPathRegex = new RegExp(policy.metadataPathPattern, 'i');
    const genericCtaRegex = new RegExp(policy.genericCtaPattern, 'i');
    const resultCardSelector = (policy.resultCardSelectors || []).join(', ');
    const resultHeadingSelector = (policy.resultHeadingSelectors || []).join(', ');
    const chromeSelector = (policy.chromeSelectors || []).join(', ');
    const metadataSelector = (policy.metadataSelectors || []).join(', ');
    const adAttrSelector = (policy.adCardAttributeSelectors || []).join(', ');
    const stripParams = policy.trackingParamsToStrip || [];
    const weights = policy.weights;

    const toCanonicalUrl = rawUrl => {
      try {
        const u = new URL(rawUrl, location.href);
        u.hash = '';
        stripParams.forEach(p => u.searchParams.delete(p));
        if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
          u.pathname = u.pathname.slice(0, -1);
        }
        return u.href;
      } catch (_) {
        return String(rawUrl || '').trim();
      }
    };

    const hasAdUrlSignal = (rawHref, element) => {
      const landUrl = normalizeText(element.getAttribute('data-landurl') || '');
      const urlsToCheck = landUrl ? [rawHref, landUrl] : [rawHref];
      for (const candidateUrl of urlsToCheck) {
        if (adPathRegexes.some(rx => rx.test(candidateUrl))) return true;
        try {
          const parsed = new URL(candidateUrl, location.href);
          for (const key of parsed.searchParams.keys()) {
            if (adParamSet.has(key.toLowerCase())) return true;
          }
        } catch (_) {}
      }
      return false;
    };

    const findNearestResultCard = element => {
      if (!resultCardSelector) return null;
      const card = element.closest(resultCardSelector);
      if (!card || card === document.body || card === document.documentElement) return null;
      return card;
    };

    const hasAdCardSignal = element => {
      const ariaLabel = normalizeText(element.getAttribute('aria-label') || '');
      if (ariaLabel && adAriaLabelRegex.test(ariaLabel)) return true;

      const card = findNearestResultCard(element);
      if (!card) return false;
      if (adAttrSelector && (card.matches(adAttrSelector) || card.querySelector(adAttrSelector))) {
        return true;
      }
      const cardAria = normalizeText(card.getAttribute('aria-label') || '');
      if (cardAria && adAriaLabelRegex.test(cardAria)) return true;

      const labelledNodes = card.querySelectorAll('[aria-label]');
      for (const node of labelledNodes) {
        const label = normalizeText(node.getAttribute('aria-label') || '');
        if (label && adAriaLabelRegex.test(label)) return true;
      }

      if (policy.adBadgeElementSelectors) {
        const badges = card.querySelectorAll(policy.adBadgeElementSelectors);
        for (const badge of badges) {
          if (badge.children && badge.children.length > 0) continue;
          const badgeText = normalizeText(badge.textContent);
          if (badgeText && badgeText.length <= 12 && adBadgeExactRegex.test(badgeText)) {
            return true;
          }
        }
      }

      const cardText = normalizeText(card.textContent);
      if (cardText && cardText.length <= 1200 && adCardTextRegex.test(cardText)) {
        return true;
      }
      return false;
    };

    const collectFromRoot = (root) => {
      const candidateMap = new Map();
      const candidatesOrder = [];

      root.querySelectorAll('a[href]').forEach((element) => {
        if (!(element instanceof HTMLAnchorElement) || !isVisible(element)) return;
        const rawHref = normalizeText(element.href || element.getAttribute('href'));
        if (badHref(rawHref)) return;
        const canonical = toCanonicalUrl(rawHref);
        if (!canonical || badHref(canonical)) return;
        const text = normalizeText(
          element.innerText
          || element.textContent
          || element.getAttribute('aria-label')
          || element.getAttribute('title'),
        );
        if (!text) return;

        const isAd = hasAdUrlSignal(rawHref, element) || hasAdCardSignal(element);
        let score = 0;
        if (resultHeadingSelector && element.closest(resultHeadingSelector)) {
          score += weights.resultHeadingBonus;
        }

        const hasHeadingInside = Boolean(element.querySelector('h1, h2, h3, h4'));
        const isInsideHeading = Boolean(element.closest('h1, h2, h3, h4'));
        if (hasHeadingInside) score += weights.headingInsideBonus;
        if (isInsideHeading) score += weights.insideHeadingBonus;
        if (element.closest('article, [role="article"], .entry, .item, .card')) {
          score += weights.articleContainerBonus;
        }
        if (element.closest('li')) score += weights.listItemBonus;
        if (element.closest('section, main, [role="main"]')) score += weights.contentSectionBonus;
        if (chromeSelector && element.closest(chromeSelector)) score += weights.chromeContainerPenalty;
        if (metadataSelector && element.closest(metadataSelector)) {
          score += weights.metadataContainerPenalty;
        }
        if (metadataPathRegex.test(canonical)) score += weights.metadataPathPenalty;

        if (text.length >= 8) score += weights.textLengthMediumBonus;
        if (text.length >= 16) score += weights.textLengthLongBonus;
        if (rawHref && !rawHref.includes(location.hostname)) score += weights.externalHostBonus;
        if (element.target === '_blank') score += weights.newTabBonus;
        if (element.querySelector('img') && text.length < 6) score += weights.shortImageLinkPenalty;
        if (genericCtaRegex.test(text)) score += weights.genericCtaPenalty;

        if (candidateMap.has(canonical)) {
          const existing = candidateMap.get(canonical);
          if (existing.isAd && !isAd) {
            existing.isAd = false;
            existing.element = element;
            existing.href = rawHref;
            existing.text = text;
            existing.score = score;
            existing.hasHeading = hasHeadingInside || isInsideHeading;
            return;
          }
          if (!existing.isAd && isAd) {
            return;
          }
          if (score > existing.score) {
            existing.element = element;
            existing.href = rawHref;
            existing.text = text;
            existing.score = score;
          } else if (score === existing.score && (hasHeadingInside || isInsideHeading) && !existing.hasHeading) {
            existing.element = element;
            existing.href = rawHref;
            existing.text = text;
            existing.hasHeading = true;
          }
          return;
        }

        const rect = element.getBoundingClientRect();
        const candidate = {
          element,
          href: rawHref,
          canonical,
          text,
          score,
          isAd,
          order: candidatesOrder.length,
          top: rect.top + window.scrollY,
          hasHeading: hasHeadingInside || isInsideHeading,
        };
        candidateMap.set(canonical, candidate);
        candidatesOrder.push(candidate);
      });

      return candidatesOrder;
    };

    const pickPrimaryRoot = () => {
      for (const selector of policy.rootSelectors || ['body']) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return document.body;
    };

    const primaryRoot = pickPrimaryRoot();
    let candidatesOrder = primaryRoot ? collectFromRoot(primaryRoot) : [];

    const selectPool = (candidates) => {
      if (policy.excludeAds) {
        const organicPositive = candidates.filter(c => !c.isAd && c.score > 0);
        if (organicPositive.length > 0) return organicPositive;
        const organicAny = candidates.filter(c => !c.isAd);
        if (organicAny.length > 0) return organicAny;
        if (!policy.fallbackToAdsWhenEmpty) return [];
      }
      const positive = candidates.filter(c => c.score > 0);
      return positive.length > 0 ? positive : candidates;
    };

    let pool = selectPool(candidatesOrder);
    if (pool.length === 0 && primaryRoot && primaryRoot !== document.body && document.body) {
      candidatesOrder = collectFromRoot(document.body);
      pool = selectPool(candidatesOrder);
    }

    const filteredAdCount = candidatesOrder.filter(c => c.isAd).length;
    const ranked = pool
      .sort((a, b) => {
        const scoreDiff = b.score - a.score;
        if (Math.abs(scoreDiff) >= weights.scoreBandTolerance) return scoreDiff;
        return (a.top - b.top) || (a.order - b.order);
      })
      .slice(0, requestedLimit);

    ranked.forEach((item, idx) => item.element.setAttribute(FLAG_ATTR, String(idx + 1)));
    return {
      ranked,
      filteredAdCount,
      host: location.hostname,
    };
  };`;
}

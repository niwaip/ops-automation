import { JSDOM } from 'jsdom';
import {
  buildSharedSearchRankingFunctionSource,
  resolveSearchRankingPolicy,
  type SearchRankingPolicy,
} from './playwright-search-ranking';
import {
  buildAtomicSearchScript,
  buildClickSearchResultScript,
  buildListSearchResultsScript,
} from './playwright-search.scripts';

function runRankingInDom(html: string, url: string, limit = 10, policy?: SearchRankingPolicy) {
  const dom = new JSDOM(html, { url });
  const { window } = dom;
  const activePolicy = policy ?? resolveSearchRankingPolicy({});

  // jsdom reports 0x0 bounding rects by default; stub visible layout geometry
  // so ranking tests exercise real selector/ad-filtering logic.
  Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function () {
      const idx = Number(this.getAttribute('data-test-top') || '0');
      return { width: 300, height: 28, top: idx, left: 0, right: 300, bottom: idx + 28 };
    },
  });

  const fnSource = buildSharedSearchRankingFunctionSource();
  const executor = new window.Function(
    'document',
    'location',
    'window',
    'HTMLElement',
    'HTMLAnchorElement',
    'URL',
    'policy',
    'limit',
    `${fnSource}\nreturn rankAndTagSearchResults(policy, limit);`
  );

  return executor(
    window.document,
    window.location,
    window,
    window.HTMLElement,
    window.HTMLAnchorElement,
    window.URL,
    activePolicy,
    limit
  ) as {
    ranked: Array<{ text: string; href: string; score: number; isAd: boolean }>;
    filteredAdCount: number;
    host: string;
  };
}

describe('playwright-search-ranking', () => {
  it('excludes ad cards and paid-click URLs even when their headings score above organic results', () => {
    const serpHtml = `
      <!doctype html>
      <html>
        <body>
          <main id="content_left">
            <div class="c-container" data-test-top="10">
              <h3 class="t"><a href="https://example-ad-1.test/mcp?bd_vid=abc&sdclkid=123" data-test-top="10">mcp安装-专业数据接口平台</a></h3>
              <span>成都乐云互动网络技术</span>
              <span>广告</span>
            </div>
            <div class="c-container" data-test-top="100">
              <h3 class="t"><a href="https://example-ad-2.test/what-is-mcp" data-test-top="100">mcp是什么-看完你就明白了</a></h3>
              <div aria-label="广告">推广</div>
            </div>
            <div class="c-container" data-test-top="200">
              <h3 class="t"><a href="https://ada.baidu.com/site/wjzuxbk1/agent?imid=xyz&bd_vid=nHR3&sdclkid=ALgi" data-test-top="200">尼的曼国际贸易上海有限公司</a></h3>
            </div>
            <div class="c-container result" data-test-top="300">
              <h3 class="t"><a href="https://modelcontextprotocol.io/docs" data-test-top="300">Model Context Protocol 官方文档</a></h3>
            </div>
            <div class="c-container result" data-test-top="400">
              <h3 class="t"><a href="https://github.com/modelcontextprotocol" data-test-top="400">modelcontextprotocol GitHub 组织</a></h3>
            </div>
            <div class="c-container result" data-test-top="500">
              <h3 class="t"><a href="https://en.wikipedia.org/wiki/Model_Context_Protocol" data-test-top="500">Model Context Protocol - Wikipedia</a></h3>
            </div>
          </main>
        </body>
      </html>
    `;

    const result = runRankingInDom(serpHtml, 'https://www.baidu.com/s?wd=mcp', 10);

    expect(result.filteredAdCount).toBe(3);
    expect(result.ranked).toHaveLength(3);
    expect(result.ranked[0]!.href).toBe('https://modelcontextprotocol.io/docs');
    expect(result.ranked[1]!.href).toBe('https://github.com/modelcontextprotocol');
    expect(result.ranked[2]!.href).toBe('https://en.wikipedia.org/wiki/Model_Context_Protocol');
    expect(result.ranked.every((item) => !item.isAd)).toBe(true);
  });

  it('supports policy overrides via environment variables without code changes', () => {
    const policy = resolveSearchRankingPolicy({
      BROWSER_SEARCH_AD_QUERY_PARAMS: 'custom_ad_id,promo_click',
      BROWSER_SEARCH_EXCLUDE_ADS: 'true',
      BROWSER_SEARCH_RESULT_HEADING_SELECTORS: '.custom-result h4',
    });

    expect(policy.adQueryParams).toEqual(['custom_ad_id', 'promo_click']);
    expect(policy.resultHeadingSelectors).toEqual(['.custom-result h4']);

    const html = `
      <main>
        <div class="custom-result"><h4 data-test-top="10"><a href="https://promo.test/item?custom_ad_id=9" data-test-top="10">Promoted Item Link</a></h4></div>
        <div class="custom-result"><h4 data-test-top="80"><a href="https://organic.test/item" data-test-top="80">Organic Result Link</a></h4></div>
      </main>
    `;
    const result = runRankingInDom(html, 'https://search.example.test/?q=test', 10, policy);
    expect(result.filteredAdCount).toBe(1);
    expect(result.ranked).toHaveLength(1);
    expect(result.ranked[0]!.href).toBe('https://organic.test/item');
  });

  it('does not double-submit Enter when smart_search already used a submit button or form submit', () => {
    const searchScript = buildAtomicSearchScript('page', 2500, 'mcp', true);
    expect(searchScript).toContain("if (searchMeta?.submitMethod === 'keyboard-event')");
  });

  it('shares the same ranking function across list and click scripts', () => {
    const listScript = buildListSearchResultsScript('page', 2500, 10);
    const clickScript = buildClickSearchResultScript('page', 2500, 3);
    expect(listScript).toContain('rankAndTagSearchResults(policy, limit)');
    expect(clickScript).toContain('rankAndTagSearchResults(policy, policy.maxCandidates)');
    expect(clickScript).toContain('filteredAdCount');
  });
});

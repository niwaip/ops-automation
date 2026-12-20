import {
  normalizeSearchResponse,
  normalizeSearchUrl,
  truncateSearchSnippet,
} from '../src/modules/execution/adapters/search/search-response-normalizer';

describe('search-response-normalizer', () => {
  it('normalizes URLs by stripping trailing slashes, fragments, and tracking params', () => {
    expect(
      normalizeSearchUrl('https://github.com/walidboulanouar/freefall/?utm_source=x&fbclid=123#readme')
    ).toBe('https://github.com/walidboulanouar/freefall');
  });

  it('truncates long snippets cleanly at a sentence or word boundary', () => {
    const raw = 'First sentence is clear. '.repeat(40);
    const truncated = truncateSearchSnippet(raw, 120);
    expect(truncated.length).toBeLessThanOrEqual(121);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('deduplicates canonical URLs keeping higher score and enforces snippet budgets', () => {
    const response = normalizeSearchResponse(
      {
        provider: 'tavily',
        resultCount: 3,
        results: [
          {
            title: 'Low',
            url: 'https://example.com/a/?utm_campaign=1',
            snippet: 'low score snippet',
            score: 0.4,
          },
          {
            title: 'High',
            url: 'https://example.com/a',
            snippet: 'A'.repeat(1000),
            score: 0.9,
          },
          {
            title: 'Second',
            url: 'https://example.com/b',
            snippet: 'B'.repeat(1000),
            score: 0.8,
          },
        ],
      },
      { maxSnippetChars: 200, maxTotalSnippetChars: 320 }
    );

    expect(response.resultCount).toBe(2);
    expect(response.results[0].title).toBe('High');
    expect(response.results[0].snippet.length).toBeLessThanOrEqual(201);
    expect(response.results[1].snippet.length).toBeLessThanOrEqual(121);
  });
});

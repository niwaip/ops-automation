import { Injectable, Optional } from '@nestjs/common';
import { PlaywrightCliRunner } from './playwright-cli.runner';
import { PlaywrightSessionManager } from './playwright-session.manager';
import {
  CliActionResult,
  CliExecResult,
  getDefaultPlaywrightConfig,
  PlaywrightCliConfig,
} from './playwright.types';

import {
  buildAtomicSearchScript as buildAtomicSearchScriptFn,
  buildClickSearchResultScript as buildClickSearchResultScriptFn,
  buildListSearchResultsScript as buildListSearchResultsScriptFn,
  buildSearchScript as buildSearchScriptFn,
  buildSearchSubmitScript as buildSearchSubmitScriptFn,
} from './playwright-search.scripts';
@Injectable()
export class PlaywrightSearchHandler {
  private readonly config: PlaywrightCliConfig;

  constructor(
    private readonly cliRunner: PlaywrightCliRunner,
    private readonly sessionManager: PlaywrightSessionManager,
    @Optional() config?: Partial<PlaywrightCliConfig>
  ) {
    this.config = { ...getDefaultPlaywrightConfig(), ...config };
  }

  async handleSearch(sessionId: string, query: string): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);

    try {
      const atomicResult = await this.cliRunner.execCli(sessionId, [
        'run-code',
        this.buildAtomicSearchScript(sessionId, query, false),
      ]);
      this.cliRunner.assertNoCliError(atomicResult, 'Search failed');
      return {
        status: 'success',
        command: 'search',
        stdout: atomicResult.stdout,
        stderr: atomicResult.stderr,
        data: { query },
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Search failed';
      if (
        message.includes('No explicit search entry found') ||
        message.includes('Search input detection failed')
      ) {
        return this.handleSmartSearch(sessionId, query);
      }
      return this.handleTwoStepSearch(sessionId, query, false);
    }
  }

  async handleSmartSearch(sessionId: string, query: string): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);

    try {
      const atomicResult = await this.cliRunner.execCli(sessionId, [
        'run-code',
        this.buildAtomicSearchScript(sessionId, query, true),
      ]);
      this.cliRunner.assertNoCliError(atomicResult, 'Smart search failed');
      return {
        status: 'success',
        command: 'smart_search',
        stdout: atomicResult.stdout,
        stderr: atomicResult.stderr,
        data: { query },
      };
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Smart search failed';
      if (message.includes('No searchable input found')) {
        throw new Error('当前页面未找到可搜索的输入框');
      }
      return this.handleTwoStepSearch(sessionId, query, true);
    }
  }

  private async handleTwoStepSearch(
    sessionId: string,
    query: string,
    allowLooseFallback: boolean
  ): Promise<CliActionResult> {
    let fillResult: CliExecResult;
    try {
      fillResult = await this.cliRunner.execCli(sessionId, [
        'run-code',
        this.buildSearchScript(sessionId, query, allowLooseFallback),
      ]);
      this.cliRunner.assertNoCliError(
        fillResult,
        allowLooseFallback ? 'Smart search input detection failed' : 'Search input detection failed'
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Search input detection failed';
      if (allowLooseFallback && message.includes('No searchable input found')) {
        throw new Error('当前页面未找到可搜索的输入框');
      }
      throw error;
    }
    const submitResult = await this.submitSearch(
      sessionId,
      allowLooseFallback ? 'Smart search submit failed' : 'Search submit failed'
    );

    return {
      status: 'success',
      command: allowLooseFallback ? 'smart_search' : 'search',
      stdout: [fillResult.stdout, submitResult.stdout].filter(Boolean).join('\n'),
      stderr: [fillResult.stderr, submitResult.stderr].filter(Boolean).join('\n'),
      data: { query },
    };
  }

  async submitSearch(sessionId: string, fallbackMessage: string): Promise<CliExecResult> {
    try {
      const submitResult = await this.cliRunner.execCli(sessionId, [
        'run-code',
        this.buildSearchSubmitScript(sessionId),
      ]);
      this.cliRunner.assertNoCliError(submitResult, fallbackMessage);
      return submitResult;
    } catch {
      const pressResult = await this.cliRunner.execCli(sessionId, ['press', 'Enter']);
      this.cliRunner.assertNoCliError(pressResult, fallbackMessage);
      return pressResult;
    }
  }

  async handleListSearchResults(
    sessionId: string,
    params: Record<string, unknown>
  ): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const limit = this.cliRunner.readOptionalNumberParam(params, ['limit', 'max']) ?? 8;
    const result = await this.cliRunner.execCli(sessionId, [
      'run-code',
      this.buildListSearchResultsScript(sessionId, limit),
    ]);
    this.cliRunner.assertNoCliError(result, 'List search results failed');
    const meta = this.cliRunner.parseJsonStdout<{
      host?: string;
      candidateCount?: number;
      results?: Array<{
        rank?: number;
        text?: string;
        href?: string;
        score?: number;
      }>;
    }>(result.stdout);

    session.lastSearchResults = (meta?.results || [])
      .filter(
        (item) =>
          typeof item.rank === 'number' &&
          typeof item.text === 'string' &&
          typeof item.href === 'string'
      )
      .map((item) => ({
        rank: item.rank as number,
        text: item.text as string,
        href: item.href as string,
        score: typeof item.score === 'number' ? item.score : undefined,
        host: typeof meta?.host === 'string' ? meta.host : undefined,
      }));

    return {
      status: 'success',
      command: 'list_search_results',
      stdout: result.stdout,
      stderr: result.stderr,
      data: meta || {
        results: session.lastSearchResults,
        candidateCount: session.lastSearchResults?.length || 0,
      },
    };
  }

  private activePageExpr(sessionId: string): string {
    const session = this.sessionManager.getOrCreateSession(sessionId);
    return session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
  }

  buildSearchScript(sessionId: string, query: string, allowLooseFallback: boolean): string {
    return buildSearchScriptFn(this.activePageExpr(sessionId), query, allowLooseFallback);
  }

  buildAtomicSearchScript(sessionId: string, query: string, allowLooseFallback: boolean): string {
    return buildAtomicSearchScriptFn(
      this.activePageExpr(sessionId),
      this.config.cliPageSettleTimeoutMs,
      query,
      allowLooseFallback
    );
  }

  buildSearchSubmitScript(sessionId: string): string {
    return buildSearchSubmitScriptFn(
      this.activePageExpr(sessionId),
      this.config.cliPageSettleTimeoutMs
    );
  }

  async handleClickResult(sessionId: string, index: number): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);

    const script = this.buildClickSearchResultScript(sessionId, index);

    const result = await this.cliRunner.execCli(sessionId, ['run-code', script]);
    this.cliRunner.assertNoCliError(result, 'Click search result failed');
    const clickMeta = this.cliRunner.parseJsonStdout<{
      openedNewPage?: boolean;
      landedUrl?: string;
      title?: string;
      pageCount?: number;
      selectedText?: string;
      selectedHref?: string;
      candidateCount?: number;
      score?: number;
      host?: string;
      navigationConfirmed?: boolean;
    }>(result.stdout);
    if (typeof clickMeta?.landedUrl === 'string' && clickMeta.landedUrl.trim()) {
      session.lastUrl = clickMeta.landedUrl.trim();
    }
    session.preferLatestTab = clickMeta?.openedNewPage === true;
    if (typeof clickMeta?.pageCount === 'number') {
      session.lastKnownPageCount = clickMeta.pageCount;
      if (clickMeta.openedNewPage && clickMeta.pageCount > 1) {
        const newIndex = clickMeta.pageCount - 1;
        await this.cliRunner.execCli(sessionId, ['tab-select', String(newIndex)]).catch(() => {});
        session.activeTabIndex = newIndex;
      }
    }

    return {
      status: 'success',
      command: 'click_result',
      stdout: result.stdout,
      stderr: result.stderr,
      data: {
        index,
        ...(clickMeta || {}),
      },
    };
  }

  buildListSearchResultsScript(sessionId: string, limit: number): string {
    return buildListSearchResultsScriptFn(
      this.activePageExpr(sessionId),
      this.config.cliPageSettleTimeoutMs,
      limit
    );
  }

  buildClickSearchResultScript(sessionId: string, index: number): string {
    return buildClickSearchResultScriptFn(
      this.activePageExpr(sessionId),
      this.config.cliPageSettleTimeoutMs,
      index
    );
  }

  async handleClickTableRow(
    sessionId: string,
    index: number,
    scope?: string,
    regionIdHint?: string
  ): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
    const normalizedIndex = Math.max(index, 1);
    const settleMs = this.config.cliPageSettleTimeoutMs;

    const script = `async page => {
      const activePage = ${activePageExpr};
      await activePage.waitForLoadState('domcontentloaded', { timeout: ${settleMs} }).catch(() => {});
      await activePage.waitForLoadState('networkidle', { timeout: ${settleMs} }).catch(() => {});
      await activePage.waitForTimeout(400).catch(() => {});

      const originalUrl = activePage.url();
      const originalTitle = await activePage.title().catch(() => '');

      const selected = await activePage.evaluate((targetIndex) => {
        const MARKER = 'data-ops-table-row-target';
        document.querySelectorAll('[' + MARKER + ']').forEach(el => el.removeAttribute(MARKER));

        const isVisible = el => {
          if (!(el instanceof HTMLElement)) return false;
          const s = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 4 && r.height > 4;
        };

        const isInExcludedZone = el =>
          !!el.closest('nav,header,footer,aside,[role="navigation"],[role="menubar"],[role="menu"]');

        const computeSyntheticRegionId = (regionElement) => {
          if (!regionElement) return '';
          const allRegions = Array.from(document.querySelectorAll('[data-ai-region], section, main, aside, nav, form')).filter(isVisible);
          const idx = allRegions.indexOf(regionElement);
          if (idx === -1) return '';
          return regionElement.getAttribute('data-ai-region') || regionElement.getAttribute('aria-label') || regionElement.getAttribute('id') || ('region-' + (idx + 1));
        };

        const candidates = [];
        const scopeFilter = ${JSON.stringify(scope || '')};
        const regionIdHint = ${JSON.stringify(regionIdHint || '')};
        const rows = document.querySelectorAll('tr');
        for (const row of rows) {
          if (isInExcludedZone(row)) continue;
          if (!isVisible(row)) continue;
          if (row.closest('thead')) continue;
          if (row.querySelectorAll('th').length >= row.cells.length && row.cells.length > 0) continue;
          if (row.cells.length === 0) continue;

          if (scopeFilter || regionIdHint) {
            const table = row.closest('table, [role="table"], [role="grid"], .datagrid-view');
            const region = row.closest('[data-ai-region], section, main, aside, nav, form');
            
            let regionMatch = false;
            let tableMatch = false;
            let headerMatch = false;

            if (regionIdHint && region) {
               const syntheticId = computeSyntheticRegionId(region);
               if (syntheticId === regionIdHint) {
                 regionMatch = true;
               }
            }

            if (scopeFilter) {
              const regionName = region ? region.getAttribute('data-ai-region') : '';
              const tableText = table ? table.textContent || '' : '';
              const headerText = table ? (table.querySelector('thead, th, tr:first-child')?.textContent || '') : '';
              
              if (regionName && (regionName.includes(scopeFilter) || scopeFilter.includes(regionName))) regionMatch = true;
              if (tableText && (tableText.includes(scopeFilter) || scopeFilter.includes(tableText.substring(0, 20)))) tableMatch = true;
              if (headerText && (headerText.includes(scopeFilter) || scopeFilter.includes(headerText.trim()))) headerMatch = true;
            }
            
            if (!regionMatch && !tableMatch && !headerMatch) {
              continue;
            }
          }

          const isNotCheckbox = el => {
            if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return false;
            if (el.querySelector && el.querySelector('input[type="checkbox"], input[type="radio"]')) return false;
            return true;
          };

          let target =
            [...row.querySelectorAll('a[href]')].find(el => isVisible(el) && el.textContent.trim()) ||
            [...row.querySelectorAll('button')].find(el => isVisible(el) && el.textContent.trim()) ||
            row.querySelector('a[href], button') ||
            [...row.querySelectorAll('td [onclick], td [cursor="pointer"]')].find(el => isVisible(el) && isNotCheckbox(el)) ||
            [...row.querySelectorAll('td span,td div,td a,td')].find(el => {
              if (!isVisible(el) || !isNotCheckbox(el)) return false;
              return window.getComputedStyle(el).cursor === 'pointer';
            }) ||
            [...row.querySelectorAll('td a')].find(el => isVisible(el)) ||
            [...row.querySelectorAll('td')].find(el => isVisible(el) && isNotCheckbox(el)) ||
            row;

          candidates.push({
            element: target,
            text: (target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
          });
        }

        if (candidates.length === 0) {
          const items = document.querySelectorAll('li,[role="listitem"],[role="row"]');
          for (const item of items) {
            if (isInExcludedZone(item)) continue;
            if (!isVisible(item)) continue;
            candidates.push({
              element: item,
              text: (item.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
            });
          }
        }

        if (candidates.length < targetIndex) {
          throw new Error('click_table_row: found ' + candidates.length + ' data rows, requested index ' + targetIndex);
        }

        const chosen = candidates[targetIndex - 1];
        chosen.element.setAttribute(MARKER, String(targetIndex));
        return { selectedText: chosen.text };
      }, ${normalizedIndex});

      const target = activePage.locator('[data-ops-table-row-target="${normalizedIndex}"]').first();
      const pageCountBefore = page.context().pages().length;
      const popupPromise = page.context().waitForEvent('page', { timeout: 5000 }).catch(() => null);
      await target.scrollIntoViewIfNeeded().catch(() => {});
      await activePage.waitForTimeout(150).catch(() => {});
      await target.click({ force: true });
      await activePage.evaluate(() => {
        document.querySelectorAll('[data-ops-table-row-target]').forEach(el => el.removeAttribute('data-ops-table-row-target'));
      }).catch(() => {});

      const popup = await popupPromise;
      if (popup) {
        await popup.waitForLoadState('domcontentloaded', { timeout: ${settleMs} }).catch(() => {});
        await popup.bringToFront().catch(() => {});
        return JSON.stringify({
          openedNewPage: true,
          landedUrl: await popup.url(),
          title: await popup.title().catch(() => ''),
          pageCount: page.context().pages().length,
          ...selected,
          navigationConfirmed: true,
        });
      }

      await activePage.waitForLoadState('domcontentloaded', { timeout: ${settleMs} }).catch(() => {});
      await activePage.waitForTimeout(500).catch(() => {});
      await activePage.bringToFront().catch(() => {});

      const landedUrl = activePage.url();
      const title = await activePage.title().catch(() => '');
      const navigationConfirmed = landedUrl !== originalUrl || title !== originalTitle;

      if (!navigationConfirmed) {
        const allPages = page.context().pages();
        if (allPages.length > pageCountBefore) {
          const newTab = allPages[allPages.length - 1];
          await newTab.waitForLoadState('domcontentloaded', { timeout: ${settleMs} }).catch(() => {});
          await newTab.bringToFront().catch(() => {});
          return JSON.stringify({
            openedNewPage: true,
            landedUrl: await newTab.url(),
            title: await newTab.title().catch(() => ''),
            pageCount: allPages.length,
            ...selected,
            navigationConfirmed: true,
          });
        }
      }

      return JSON.stringify({
        openedNewPage: false,
        landedUrl,
        title,
        pageCount: page.context().pages().length,
        ...selected,
        navigationConfirmed,
      });
    }`;

    const execResult = await this.cliRunner.execCli(sessionId, ['run-code', script]);
    this.cliRunner.assertNoCliError(execResult, 'click_table_row failed');
    const clickMeta = this.cliRunner.parseJsonStdout<{
      openedNewPage?: boolean;
      landedUrl?: string;
      title?: string;
      pageCount?: number;
      selectedText?: string;
      navigationConfirmed?: boolean;
    }>(execResult.stdout);
    if (typeof clickMeta?.landedUrl === 'string' && clickMeta.landedUrl.trim()) {
      session.lastUrl = clickMeta.landedUrl.trim();
    }
    session.preferLatestTab = clickMeta?.openedNewPage === true;

    return {
      status: 'success',
      command: 'click_table_row',
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      data: {
        index,
        ...(clickMeta || {}),
      },
    };
  }
}

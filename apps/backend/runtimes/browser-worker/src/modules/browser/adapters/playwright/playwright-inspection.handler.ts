import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import sharp from 'sharp';
import {
  AssertBrowserStateDto,
  BrowserPageAssertionResultDto,
  BrowserPageStateDto,
  InspectBrowserStateDto,
} from '../../../../dto/worker.dto';
import { PlaywrightCliRunner } from './playwright-cli.runner';
import { PlaywrightSessionManager } from './playwright-session.manager';
import { PlaywrightPageReader } from './playwright-page-reader.handler';
import {
  buildVisualReadyWaitSnippet,
  resolveScreenshotFullPage,
  resolveScreenshotVisualReadyTimeoutMs,
} from '../../application/browser-step-capture.util';
import {
  BrowserSnapshotState,
  CliActionResult,
  CliExecResult,
  ELEMENT_NOT_FOUND_PATTERN,
  getDefaultPlaywrightConfig,
  PlaywrightCliConfig,
} from './playwright.types';

@Injectable()
export class PlaywrightInspectionHandler {
  private readonly logger = new Logger(PlaywrightInspectionHandler.name);
  private readonly config: PlaywrightCliConfig;

  constructor(
    private readonly cliRunner: PlaywrightCliRunner,
    private readonly sessionManager: PlaywrightSessionManager,
    private readonly pageReader: PlaywrightPageReader,
    @Optional() config?: Partial<PlaywrightCliConfig>
  ) {
    this.config = { ...getDefaultPlaywrightConfig(), ...config };
  }

  async inspectState(dto: InspectBrowserStateDto): Promise<BrowserPageStateDto> {
    return this.inspectPageState(dto.runtimeSessionId || 'default');
  }

  async assertState(dto: AssertBrowserStateDto): Promise<BrowserPageAssertionResultDto> {
    const pageState = await this.inspectPageState(dto.runtimeSessionId || 'default');
    const selectorMatched = dto.selectorExists
      ? await this.checkSelectorExists(dto.runtimeSessionId || 'default', dto.selectorExists)
      : undefined;
    const textMatched = dto.textIncludes
      ? await this.checkTextIncludes(dto.runtimeSessionId || 'default', dto.textIncludes)
      : undefined;

    const details: Record<string, unknown> = {
      selectorMatched: selectorMatched ?? null,
      textMatched: textMatched ?? null,
    };

    const matched = this.matchPageAssertion(dto, pageState, selectorMatched, textMatched);
    return {
      matched,
      pageState,
      details,
    };
  }

  async handleScreenshot(
    sessionId: string,
    params: Record<string, unknown>
  ): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);

    const screenshotPath = path.join(this.config.artifactDir, `${sessionId}-${Date.now()}.png`);
    const target = this.cliRunner.readOptionalStringParam(params, ['target', 'selector']);
    const fullPage = resolveScreenshotFullPage({
      explicitFullPage: typeof params.fullPage === 'boolean' ? params.fullPage : undefined,
      captureProfile: params.captureProfile as Record<string, unknown> | undefined,
    });
    const visualReadyTimeoutMs = resolveScreenshotVisualReadyTimeoutMs(
      params.captureProfile as Record<string, unknown> | undefined
    );
    let result = await this.captureScreenshot(sessionId, screenshotPath, {
      target,
      fullPage,
      visualReadyTimeoutMs,
    });

    try {
      this.cliRunner.assertNoCliError(result, 'Screenshot failed');
    } catch (error: unknown) {
      if (target) {
        const errorMessage = error instanceof Error ? error.message : String(error || '');
        if (ELEMENT_NOT_FOUND_PATTERN.test(errorMessage) || /failed/i.test(errorMessage)) {
          try {
            result = await this.captureIframeScreenshotFallback(sessionId, screenshotPath, target);
            this.cliRunner.assertNoCliError(result, 'Iframe screenshot failed');
          } catch {
            throw error;
          }
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    const screenshotBase64 = await this.readScreenshotAsBase64(screenshotPath);

    return {
      status: 'success',
      command: 'screenshot',
      stdout: result.stdout,
      stderr: result.stderr,
      screenshot: screenshotBase64,
      snapshot: {
        id: path.basename(screenshotPath, '.png'),
        path: screenshotPath,
      },
      data: { path: screenshotPath },
    };
  }

  async captureIframeScreenshotFallback(
    sessionId: string,
    screenshotPath: string,
    target: string
  ): Promise<CliExecResult> {
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';

    const script = `async page => {
      const activePage = ${activePageExpr};
      const frames = activePage.frames();
      let locator = null;
      for (const frame of frames) {
        if (frame === activePage.mainFrame()) continue;
        const loc = frame.locator(${JSON.stringify(target)});
        if (await loc.count().catch(() => 0) > 0) {
          locator = loc.first();
          break;
        }
      }
      if (!locator) {
        throw new Error("Iframe fallback failed to find element for screenshot");
      }
      await locator.scrollIntoViewIfNeeded().catch(() => {});
      await locator.screenshot({
        path: ${JSON.stringify(screenshotPath)},
        timeout: ${this.config.cliActionTimeoutMs},
      });
      return JSON.stringify({ path: ${JSON.stringify(screenshotPath)}, target: ${JSON.stringify(target)}, iframe: true });
    }`;

    return this.cliRunner.execCli(sessionId, ['run-code', script]);
  }

  async ensureActiveTabSynced(sessionId: string): Promise<void> {
    const session = this.sessionManager.getOrCreateSession(sessionId);
    if (!session.preferLatestTab) {
      return;
    }
    const targetIndex =
      session.activeTabIndex !== undefined
        ? session.activeTabIndex
        : session.lastKnownPageCount && session.lastKnownPageCount > 1
          ? session.lastKnownPageCount - 1
          : undefined;

    if (targetIndex !== undefined) {
      await this.cliRunner.execCli(sessionId, ['tab-select', String(targetIndex)]).catch(() => {});
      session.activeTabIndex = targetIndex;
    }
  }

  async handleSnapshot(
    sessionId: string,
    params: Record<string, unknown>
  ): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);
    await this.ensureActiveTabSynced(sessionId);

    const snapshotPath = path.join(this.config.artifactDir, `${sessionId}-${Date.now()}.yaml`);
    const target = this.cliRunner.readOptionalStringParam(params, ['target', 'selector']);
    const args = ['snapshot'];

    if (target) {
      args.push(target);
    }

    args.push(`--filename=${snapshotPath}`);
    const result = await this.cliRunner.execCli(sessionId, args);
    this.cliRunner.assertNoCliError(result, 'Snapshot failed');
    const snapshotContent = await fs.readFile(snapshotPath, 'utf8');

    return {
      status: 'success',
      command: 'snapshot',
      stdout: result.stdout,
      stderr: result.stderr,
      snapshot: {
        id: path.basename(snapshotPath, '.yaml'),
        path: snapshotPath,
      },
      data: { path: snapshotPath, content: snapshotContent },
    };
  }

  async handleEvaluate(sessionId: string, script: string): Promise<CliActionResult> {
    await this.sessionManager.ensureSessionReady(sessionId);
    await this.ensureActiveTabSynced(sessionId);
    const result = await this.cliRunner.execCli(sessionId, ['--raw', 'eval', script]);
    this.cliRunner.assertNoCliError(result, 'Evaluate script failed');

    return {
      status: 'success',
      command: 'evaluate',
      stdout: result.stdout,
      stderr: result.stderr,
      data: { result: result.stdout.trim() },
    };
  }

  async inspectPageState(
    sessionId: string,
    options?: { includeHtml?: boolean; maxHtmlChars?: number }
  ): Promise<BrowserPageStateDto> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
    const includeHtml = options?.includeHtml === true;
    const configuredMaxHtmlChars = this.config.maxHtmlChars || 1_000_000;
    const maxHtmlChars =
      typeof options?.maxHtmlChars === 'number' && Number.isFinite(options.maxHtmlChars) && options.maxHtmlChars > 0
        ? Math.min(Math.floor(options.maxHtmlChars), configuredMaxHtmlChars)
        : configuredMaxHtmlChars;
    const script = `async page => {
      const activePage = ${activePageExpr};
      await activePage.bringToFront().catch(() => {});
      const title = await activePage.title().catch(() => '');
      const url = activePage.url();
      const readyState = await activePage.evaluate(() => document.readyState).catch(() => '');
      const metrics = await activePage.evaluate(() => {
        const doc = document;
        const body = doc.body;
        return {
          scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
          scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
          bodyLength: body ? (body.innerText || '').length : 0,
          hasModal: Boolean(doc.querySelector('[role="dialog"], [role="alertdialog"], .ant-modal, .el-dialog, .modal, [aria-modal="true"]')),
        };
      }).catch(() => ({ scrollX: 0, scrollY: 0, bodyLength: 0, hasModal: false }));

      let html = undefined;
      if (${includeHtml}) {
        html = await activePage.evaluate((maxChars) => {
          if (!document.documentElement) return '';
          try {
            const clone = document.documentElement.cloneNode(true);
            if (clone && typeof clone.querySelectorAll === 'function') {
              try {
                const suspenseDivs = clone.querySelectorAll('div[id^="S:"], div[id^="P:"], div[id^="rc_"], div[data-rsc-chunk]');
                suspenseDivs.forEach(div => {
                  const id = div.id;
                  const key = id.includes(':') ? id.split(':')[1] : id;
                  const template = clone.querySelector('[id="B:' + key + '"], [id="T:' + key + '"], [id="P:' + key + '"], [id="rc_' + key + '"]');
                  div.removeAttribute('hidden');
                  if (template && template.parentNode) {
                    template.parentNode.insertBefore(div, template);
                    template.remove();
                  }
                });
              } catch {}
              clone.querySelectorAll('style, script, noscript, template, iframe, svg, canvas').forEach(el => el.remove());
              clone.querySelectorAll('textarea[style*="display: none"], textarea[style*="display:none"], textarea[id*="css"], [id*="_css"]').forEach(el => el.remove());
              clone.querySelectorAll('input[type="hidden"]').forEach(el => el.remove());
              return clone.outerHTML.slice(0, maxChars);
            }
          } catch {}
          return document.documentElement.outerHTML.slice(0, maxChars);
        }, ${maxHtmlChars}).catch(() => undefined);
      }

      return JSON.stringify({
        pageUrl: url,
        pageTitle: title,
        readyState,
        scrollX: metrics.scrollX,
        scrollY: metrics.scrollY,
        bodyLength: metrics.bodyLength,
        hasModal: metrics.hasModal,
        html,
      });
    }`;
    const result = await this.cliRunner.execCli(sessionId, ['run-code', script]);
    this.cliRunner.assertNoCliError(result, 'Inspect page state failed');
    const payload = this.cliRunner.parseJsonStdout<Record<string, unknown>>(result.stdout);
    const pageUrl = typeof payload?.pageUrl === 'string' ? payload.pageUrl.trim() : '';
    const pageTitle = typeof payload?.pageTitle === 'string' ? payload.pageTitle.trim() : '';
    const readyState = typeof payload?.readyState === 'string' ? payload.readyState.trim() : '';
    const scrollX = typeof payload?.scrollX === 'number' ? payload.scrollX : undefined;
    const scrollY = typeof payload?.scrollY === 'number' ? payload.scrollY : undefined;
    const bodyLength = typeof payload?.bodyLength === 'number' ? payload.bodyLength : undefined;
    const hasModal = typeof payload?.hasModal === 'boolean' ? payload.hasModal : undefined;
    const html = typeof payload?.html === 'string' ? payload.html : undefined;
    if (pageUrl) {
      session.lastUrl = pageUrl;
    }
    return {
      runtimeSessionId: sessionId,
      pageUrl: pageUrl || session.lastUrl,
      pageTitle: pageTitle || undefined,
      pageFingerprint: this.buildPageFingerprint(pageUrl || session.lastUrl, pageTitle),
      readyState: readyState || undefined,
      observedAt: new Date().toISOString(),
      scrollX,
      scrollY,
      bodyLength,
      hasModal,
      ...(html ? { html } : {}),
    };
  }

  async checkSelectorExists(sessionId: string, selector: string): Promise<boolean> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
    const script = `async page => {
      const activePage = ${activePageExpr};
      let count = await activePage.locator(${JSON.stringify(selector)}).count().catch(() => 0);
      if (count === 0) {
        for (const frame of activePage.frames()) {
          if (frame === activePage.mainFrame()) continue;
          count = await frame.locator(${JSON.stringify(selector)}).count().catch(() => 0);
          if (count > 0) break;
        }
      }
      return JSON.stringify({ matched: count > 0 });
    }`;
    const result = await this.cliRunner.execCli(sessionId, ['run-code', script]);
    this.cliRunner.assertNoCliError(result, 'Check selector existence failed');
    const payload = this.cliRunner.parseJsonStdout<Record<string, unknown>>(result.stdout);
    return Boolean(payload?.matched);
  }

  async checkTextIncludes(sessionId: string, text: string): Promise<boolean> {
    await this.sessionManager.ensureSessionReady(sessionId);
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
    const script = `async page => {
      const activePage = ${activePageExpr};
      let bodyText = await activePage.evaluate(() => document.body?.innerText || '').catch(() => '');
      let matched = bodyText.includes(${JSON.stringify(text)});
      if (!matched) {
        for (const frame of activePage.frames()) {
          if (frame === activePage.mainFrame()) continue;
          const frameText = await frame.evaluate(() => document.body?.innerText || '').catch(() => '');
          if (frameText.includes(${JSON.stringify(text)})) {
            matched = true;
            break;
          }
        }
      }
      return JSON.stringify({ matched });
    }`;
    const result = await this.cliRunner.execCli(sessionId, ['run-code', script]);
    this.cliRunner.assertNoCliError(result, 'Check page text failed');
    const payload = this.cliRunner.parseJsonStdout<Record<string, unknown>>(result.stdout);
    return Boolean(payload?.matched);
  }

  stripResultArtifacts(result: CliActionResult): CliActionResult {
    const stripped: CliActionResult = { ...result };
    delete stripped.html;
    delete stripped.screenshot;

    if (stripped.data && typeof stripped.data === 'object') {
      const data = { ...stripped.data } as Record<string, unknown>;
      delete data.content;
      delete data.html;
      delete data.screenshot;
      stripped.data = data;
    }

    return stripped;
  }

  async enrichResultArtifacts(
    sessionId: string,
    result: CliActionResult,
    options?: {
      captureScreenshot?: boolean;
      captureProfile?: Record<string, unknown>;
    }
  ): Promise<CliActionResult> {
    const enriched: CliActionResult = { ...result };

    if (enriched.command === 'wait') {
      return enriched;
    }

    const profile = options?.captureProfile;
    const capture =
      profile && typeof profile === 'object' && 'capture' in profile
        ? (profile.capture as Record<string, unknown> | undefined)
        : undefined;

    const shouldCaptureHtml = capture?.html !== false;
    if (shouldCaptureHtml && !enriched.html && enriched.command !== 'screenshot') {
      enriched.html = await this.pageReader.readCurrentPageHtml(sessionId).catch(() => undefined);
    }

    const isExplicitReadPageCommand = enriched.command === 'read_page';
    const isMainContentExplicitlyEnabled = capture?.mainContent === true;

    if (
      enriched.html &&
      (isMainContentExplicitlyEnabled || (isExplicitReadPageCommand && capture?.mainContent !== false))
    ) {
      const extractedText = this.pageReader.extractMainTextFromHtml(enriched.html);
      if (extractedText) {
        const limits = profile?.limits as Record<string, unknown> | undefined;
        const limit = Math.max(1, Math.min(30000, Number(limits?.contentChars) || 30000));
        const mainContent = extractedText.slice(0, limit);
        if (!enriched.text && !enriched.data?.text) enriched.text = mainContent;
        enriched.data = {
          ...(enriched.data || {}),
          ...(!enriched.data?.text ? { text: mainContent } : {}),
          mainContent,
        };
      }
    }

    const shouldCaptureScreenshot = options?.captureScreenshot !== false;
    if (shouldCaptureScreenshot && !enriched.screenshot && enriched.command !== 'screenshot') {
      const fullPage = resolveScreenshotFullPage({ captureProfile: profile });
      const visualReadyTimeoutMs = resolveScreenshotVisualReadyTimeoutMs(profile);
      const screenshot = await this.captureInlineScreenshot(sessionId, {
        fullPage,
        visualReadyTimeoutMs,
      }).catch(() => undefined);
      if (screenshot?.base64) {
        enriched.screenshot = screenshot.base64;
      }
      if (screenshot?.path && !enriched.snapshot) {
        enriched.snapshot = {
          id: path.basename(screenshot.path, '.png'),
          path: screenshot.path,
        };
      }
      enriched.data = {
        ...(enriched.data || {}),
        ...(screenshot?.path ? { screenshotPath: screenshot.path } : {}),
      };
    }

    return enriched;
  }

  shouldCaptureScreenshot(params: {
    action: string;
    success?: boolean;
    shouldTakeover?: boolean;
    pageState?: BrowserPageStateDto;
    sessionId: string;
    captureProfile?: Record<string, unknown>;
  }): { capture: boolean; reason: string } {
    const profile = params.captureProfile;
    const capture =
      profile && typeof profile === 'object' && 'capture' in profile
        ? (profile.capture as Record<string, unknown> | undefined)
        : undefined;

    if (capture?.screenshot === false) {
      return { capture: false, reason: 'capture_profile_disabled' };
    }

    const rawPolicy =
      (profile as Record<string, unknown> | undefined)?.screenshotPolicy ||
      capture?.screenshotPolicy ||
      process.env.BROWSER_SCREENSHOT_POLICY ||
      'smart';
    const policy = String(rawPolicy).trim().toLowerCase();

    if (policy === 'all') {
      return { capture: true, reason: 'policy_all' };
    }

    const normalizedAction = String(params.action || '').trim().toLowerCase();

    // 1. Explicit screenshot or snapshot commands
    if (normalizedAction === 'screenshot' || normalizedAction === 'snapshot') {
      return { capture: true, reason: 'explicit_action' };
    }

    // 2. Step failure or takeover requested - preserve evidence!
    if (params.success === false || params.shouldTakeover === true) {
      return { capture: true, reason: 'failure_or_takeover' };
    }

    const session = this.sessionManager.getOrCreateSession(params.sessionId);
    const lastState = session.lastSnapshotState;

    // 3. First time observing the session
    if (!lastState) {
      return { capture: true, reason: 'initial_observation' };
    }

    const currentState = params.pageState;
    if (!currentState) {
      return { capture: false, reason: 'no_page_state' };
    }

    // 4. Navigation / URL change
    const currentUrl = (currentState.pageUrl || '').trim();
    const lastUrl = (lastState.url || '').trim();
    if (currentUrl && lastUrl && currentUrl !== lastUrl) {
      return { capture: true, reason: 'url_changed' };
    }
    if (normalizedAction === 'goto' || normalizedAction === 'navigate') {
      return { capture: true, reason: 'navigation_action' };
    }

    // 5. Explicit scroll action
    if (normalizedAction === 'scroll') {
      return { capture: true, reason: 'scroll_action' };
    }

    // 6. Viewport scroll offset moved >= 40px
    const currentScrollY = currentState.scrollY ?? 0;
    const lastScrollY = lastState.scrollY ?? 0;
    const currentScrollX = currentState.scrollX ?? 0;
    const lastScrollX = lastState.scrollX ?? 0;
    if (Math.abs(currentScrollY - lastScrollY) >= 40 || Math.abs(currentScrollX - lastScrollX) >= 40) {
      return { capture: true, reason: 'viewport_scrolled' };
    }

    // 7. Modal dialog appeared or disappeared
    if (typeof currentState.hasModal === 'boolean' && typeof lastState.hasModal === 'boolean') {
      if (currentState.hasModal !== lastState.hasModal) {
        return { capture: true, reason: 'modal_state_changed' };
      }
    } else if (currentState.hasModal === true && !lastState.hasModal) {
      return { capture: true, reason: 'modal_appeared' };
    }

    // 8. Page title changed
    const currentTitle = (currentState.pageTitle || (currentState as any).title || '').trim();
    const lastTitle = (lastState.title || '').trim();
    if (currentTitle && lastTitle && currentTitle !== lastTitle) {
      return { capture: true, reason: 'title_changed' };
    }

    // 9. Substantial page body text change (e.g. content loaded via AJAX >= 80 chars)
    const currentLen = currentState.bodyLength ?? 0;
    const lastLen = lastState.bodyLength ?? 0;
    if (currentLen > 0 && lastLen > 0 && Math.abs(currentLen - lastLen) >= 80) {
      return { capture: true, reason: 'dom_content_mutated' };
    }

    return { capture: false, reason: 'no_significant_change' };
  }

  updateLastSnapshotState(
    sessionId: string,
    state: Partial<BrowserSnapshotState>
  ): void {
    const session = this.sessionManager.getOrCreateSession(sessionId);
    session.lastSnapshotState = {
      ...(session.lastSnapshotState || { timestamp: Date.now() }),
      ...state,
      timestamp: Date.now(),
    };
  }

  getLastSnapshotState(sessionId: string): BrowserSnapshotState | undefined {
    return this.sessionManager.getOrCreateSession(sessionId).lastSnapshotState;
  }

  shouldEnrichCommandResult(
    command: string,
    index: number,
    totalCommands: number
  ): boolean {
    if (
      command === 'wait' ||
      command === 'list_search_results' ||
      command === 'evaluate' ||
      command === 'get_text' ||
      command === 'read_page'
    ) {
      return false;
    }

    if (command === 'screenshot' || command === 'snapshot') {
      return true;
    }

    return index === totalCommands - 1;
  }

  async captureInlineScreenshot(
    sessionId: string,
    options?: {
      fullPage?: boolean;
      visualReadyTimeoutMs?: number;
    }
  ): Promise<{ path: string; base64: string }> {
    const requestedFullPage = options?.fullPage === true;
    const visualReadyTimeoutMs = options?.visualReadyTimeoutMs ?? 0;
    const attempt = async (fullPage: boolean): Promise<{ path: string; base64: string }> => {
      const screenshotPath = path.join(this.config.artifactDir, `${sessionId}-${Date.now()}-auto.png`);
      const result = await this.captureScreenshot(sessionId, screenshotPath, {
        fullPage,
        visualReadyTimeoutMs,
        timeoutMs: this.config.cliAutoArtifactTimeoutMs,
      });
      this.cliRunner.assertNoCliError(result, 'Auto screenshot failed');
      const base64 = await this.readScreenshotAsBase64(screenshotPath);
      return { path: screenshotPath, base64 };
    };

    try {
      return await attempt(requestedFullPage);
    } catch {
      await this.cliRunner.execCli(sessionId, [
        'run-code',
        'async page => { await page.waitForLoadState("domcontentloaded").catch(() => {}); await page.waitForTimeout(250).catch(() => {}); return "ready"; }',
      ]);
      // Fall back to viewport capture if fullPage fails on an oversized/dynamic page.
      return attempt(false);
    }
  }

  async readFileAsBase64(filePath: string): Promise<string> {
    const buffer = await fs.readFile(filePath);
    return buffer.toString('base64');
  }

  async readScreenshotAsBase64(filePath: string): Promise<string> {
    try {
      const buffer = await fs.readFile(filePath);
      if (buffer.length <= this.config.screenshotCompressionThresholdBytes) {
        return buffer.toString('base64');
      }

      const metadata = await sharp(buffer).metadata();
      const width = metadata.width || 0;
      const height = metadata.height || 0;
      const maxDim = this.config.screenshotMaxDimension || 1600;
      const maxAspectRatio = this.config.screenshotMaxAspectRatio || 2.5;
      const maxFullPageHeight = this.config.screenshotMaxFullPageHeight || 8192;
      const isUltraTall = width > 0 && height > width * maxAspectRatio;

      let pipeline = sharp(buffer, { failOn: 'none' }).flatten({ background: '#ffffff' });
      if (isUltraTall) {
        // Preserve readable horizontal width for tall full-page captures instead
        // of squishing them into a narrow strip with fit: 'inside' on maxDim.
        const targetWidth = Math.min(width, maxDim);
        const scaledHeight = Math.round(height * (targetWidth / width));
        if (scaledHeight > maxFullPageHeight) {
          const cropHeight = Math.max(1, Math.min(height, Math.floor(maxFullPageHeight * (width / targetWidth))));
          pipeline = pipeline.extract({ left: 0, top: 0, width, height: cropHeight });
        }
        if (width > targetWidth) {
          pipeline = pipeline.resize({ width: targetWidth, withoutEnlargement: true });
        }
      } else if (width > maxDim || height > maxDim) {
        pipeline = pipeline.resize({
          width: maxDim,
          height: maxDim,
          fit: 'inside',
          withoutEnlargement: true,
        });
      }

      const compressed = await pipeline
        .jpeg({
          quality: this.config.screenshotJpegQuality,
          mozjpeg: true,
        })
        .toBuffer();

      return `data:image/jpeg;base64,${compressed.toString('base64')}`;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Screenshot compression failed, using original image: ${errorMessage}`);
      return this.readFileAsBase64(filePath);
    }
  }

  async captureScreenshot(
    sessionId: string,
    screenshotPath: string,
    options?: {
      target?: string;
      fullPage?: boolean;
      timeoutMs?: number;
      visualReadyTimeoutMs?: number;
    }
  ): Promise<CliExecResult> {
    const session = this.sessionManager.getOrCreateSession(sessionId);
    const target = options?.target;
    const fullPage = options?.fullPage === true;
    const timeoutMs = options?.timeoutMs ?? this.config.cliActionTimeoutMs;
    const visualReadyTimeoutMs = options?.visualReadyTimeoutMs ?? 0;
    const activePageExpr = session.preferLatestTab
      ? '(page.context().pages().length ? page.context().pages()[page.context().pages().length - 1] : page)'
      : 'page';
    const visualWaitSnippet = buildVisualReadyWaitSnippet(
      activePageExpr,
      visualReadyTimeoutMs,
      fullPage
    );
    const script = target
      ? `async page => {
          const activePage = ${activePageExpr};
          const locator = activePage.locator(${JSON.stringify(target)}).first();
          await locator.scrollIntoViewIfNeeded().catch(() => {});
          ${visualWaitSnippet}
          await locator.screenshot({
            path: ${JSON.stringify(screenshotPath)},
            timeout: ${timeoutMs},
          });
          return JSON.stringify({ path: ${JSON.stringify(screenshotPath)}, target: ${JSON.stringify(target)} });
        }`
      : `async page => {
          const activePage = ${activePageExpr};
          await activePage.bringToFront().catch(() => {});
          ${visualWaitSnippet}
          await activePage.screenshot({
            path: ${JSON.stringify(screenshotPath)},
            fullPage: ${fullPage ? 'true' : 'false'},
            timeout: ${timeoutMs},
          });
          return JSON.stringify({ path: ${JSON.stringify(screenshotPath)}, fullPage: ${fullPage ? 'true' : 'false'} });
        }`;

    return this.cliRunner.execCli(sessionId, ['run-code', script]);
  }

  buildPageFingerprint(url?: string, title?: string): string | undefined {
    const normalizedUrl = typeof url === 'string' ? url.trim() : '';
    const normalizedTitle = typeof title === 'string' ? title.trim() : '';
    if (!normalizedUrl && !normalizedTitle) {
      return undefined;
    }
    return createHash('sha256')
      .update(`${normalizedUrl}::${normalizedTitle}`)
      .digest('hex')
      .slice(0, 24);
  }

  matchPageAssertion(
    dto: AssertBrowserStateDto,
    pageState: BrowserPageStateDto,
    selectorMatched?: boolean,
    textMatched?: boolean
  ): boolean {
    if (dto.pageUrl && pageState.pageUrl !== dto.pageUrl) {
      return false;
    }
    if (dto.pageUrlIncludes && !String(pageState.pageUrl || '').includes(dto.pageUrlIncludes)) {
      return false;
    }
    if (dto.pageTitle && pageState.pageTitle !== dto.pageTitle) {
      return false;
    }
    if (
      dto.pageTitleIncludes &&
      !String(pageState.pageTitle || '').includes(dto.pageTitleIncludes)
    ) {
      return false;
    }
    if (dto.pageFingerprint && pageState.pageFingerprint !== dto.pageFingerprint) {
      return false;
    }
    if (dto.readyState && pageState.readyState !== dto.readyState) {
      return false;
    }
    if (dto.selectorExists && !selectorMatched) {
      return false;
    }
    if (dto.textIncludes && !textMatched) {
      return false;
    }

    return Boolean(
      dto.pageUrl ||
      dto.pageUrlIncludes ||
      dto.pageTitle ||
      dto.pageTitleIncludes ||
      dto.pageFingerprint ||
      dto.readyState ||
      dto.selectorExists ||
      dto.textIncludes
    );
  }
}

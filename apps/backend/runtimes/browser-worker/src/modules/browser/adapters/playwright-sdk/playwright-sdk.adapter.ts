import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { Locator, Page } from 'playwright';
import {
  resolveScreenshotFullPage,
  resolveScreenshotVisualReadyTimeoutMs,
  shouldCapturePageHtml,
  waitForVisualReadinessOnPage,
} from '../../application/browser-step-capture.util';
import {
  AssertBrowserStateDto,
  BrowserControlStateDto,
  BrowserPageAssertionResultDto,
  BrowserPageStateDto,
  ExecuteStepDto,
  ExecuteStepResultDto,
  FreezeBrowserSessionDto,
  InspectBrowserStateDto,
  ResumeBrowserSessionDto,
} from '../../../../dto/worker.dto';
import {
  BrowserExecutionAdapter,
  BrowserExecutionOptions,
  BrowserInitOptions,
  MCPCommand,
} from '../browser-execution.adapter';
import {
  classifySdkError,
  resolveStrictLocator,
  SdkActionErrorCode,
  SessionFrozenError,
  StepCancelledError,
} from './playwright-sdk-locator.resolver';
import {
  evaluatePostAssertions,
  prepareNetworkAssertionHandles,
} from './playwright-sdk-assertions';
import { waitForSdkPageReadiness } from './playwright-sdk-readiness';
import { PlaywrightSdkSessionManager } from './playwright-sdk-session.manager';
import { ActiveStepTrace, finishStepTrace, startStepTrace } from './playwright-sdk-tracing';

interface SdkActionOutput {
  status: 'success' | 'error';
  command: string;
  data?: Record<string, unknown>;
  errorCode?: SdkActionErrorCode;
  message?: string;
  elapsedMs: number;
}

@Injectable()
export class PlaywrightSdkAdapter implements BrowserExecutionAdapter {
  readonly backend = 'playwright-sdk' as const;
  private readonly logger = new Logger(PlaywrightSdkAdapter.name);
  private readonly artifactDir =
    process.env.PLAYWRIGHT_SDK_ARTIFACT_DIR?.trim() ||
    path.join(process.cwd(), 'temp', 'playwright-sdk-artifacts');

  constructor(
    @Optional()
    private readonly sessionManager: PlaywrightSdkSessionManager = new PlaywrightSdkSessionManager()
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.sessionManager.onModuleDestroy();
  }

  async initBrowser(options?: BrowserInitOptions): Promise<{ success: boolean; message: string }> {
    const sessionId = options?.runtimeSessionId || 'default';
    try {
      await this.sessionManager.ensureConnectedPage(sessionId, {
        initialUrl: options?.initialUrl,
      });
      return {
        success: true,
        message: `Playwright SDK session ${sessionId} initialized over CDP`,
      };
    } catch (error: unknown) {
      const classified = classifySdkError(error, true);
      this.logger.error(`Failed to initialize Playwright SDK session: ${classified.errorMessage}`);
      return { success: false, message: classified.errorMessage };
    }
  }

  async resetBrowser(options?: BrowserExecutionOptions): Promise<void> {
    await this.sessionManager.resetSession(options?.runtimeSessionId || 'default');
  }

  async executeCommands(
    commands: MCPCommand[],
    options?: BrowserExecutionOptions
  ): Promise<{ success: boolean; results: SdkActionOutput[]; message?: string }> {
    const sessionId = options?.runtimeSessionId || 'default';
    const results: SdkActionOutput[] = [];

    for (const command of commands) {
      const output = await this.runAction(sessionId, command.tool, {
        ...(command.params || {}),
        ...(command.locator ? { locator: command.locator } : {}),
      });
      results.push(output);
    }

    const firstFailure = results.find((item) => item.status === 'error');
    return {
      success: !firstFailure,
      results,
      ...(firstFailure
        ? {
            message: `Playwright SDK command failed: ${firstFailure.command}: ${firstFailure.message || firstFailure.errorCode}`,
          }
        : {}),
    };
  }

  async executeStep(dto: ExecuteStepDto, signal?: AbortSignal): Promise<ExecuteStepResultDto> {
    const sessionId = dto.runtimeSessionId || 'default';
    const startedAt = new Date().toISOString();
    const isNavigation = dto.action === 'goto' || dto.action === 'navigate';
    let activeTrace: ActiveStepTrace | null = null;
    let stepSucceeded = false;

    const onAbort = () => {
      void this.sessionManager.abortActiveWork(sessionId, 'AbortSignal triggered');
    };
    if (signal?.aborted) {
      await this.sessionManager.abortActiveWork(sessionId, 'AbortSignal already aborted');
      return {
        success: false,
        attemptedAt: startedAt,
        observedAt: new Date().toISOString(),
        executionState: 'failed',
        errorCode: 'STEP_CANCELLED',
        errorMessage: 'Browser step execution was cancelled before start',
        shouldTakeover: false,
        output: { status: 'error', command: dto.action, errorCode: 'STEP_CANCELLED' },
      };
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const { session, page } = await raceWithAbort(
        this.sessionManager.ensureConnectedPage(sessionId),
        signal
      );

      activeTrace = await startStepTrace({
        context: session.context ?? page.context(),
        artifactDir: this.artifactDir,
        executionId: dto.executionId,
        stepId: dto.stepId,
        config: dto.tracing,
      });

      const networkHandles = prepareNetworkAssertionHandles(
        page,
        dto.postAssertions,
        session.defaultActionTimeoutMs
      );

      const raw = await raceWithAbort(
        this.runAction(sessionId, dto.action, {
          ...(dto.target ? { target: dto.target } : {}),
          ...(dto.args || {}),
        }),
        signal
      );

      const readiness =
        raw.status === 'success'
          ? await raceWithAbort(
              waitForSdkPageReadiness(
                page,
                dto.action,
                dto.captureProfile as Record<string, unknown> | undefined
              ),
              signal
            )
          : { ready: false, required: false, reason: 'not_applicable' as const };

      const assertionOutcome =
        raw.status === 'success' && dto.postAssertions?.length
          ? await raceWithAbort(
              evaluatePostAssertions({
                page,
                assertions: dto.postAssertions,
                networkHandles,
              }),
              signal
            )
          : { allPassed: true, evidence: [] };

      const pageState = await this.collectPageState(sessionId, page, {
        includeHtml: shouldCapturePageHtml({
          action: dto.action,
          captureProfile: dto.captureProfile as Record<string, unknown> | undefined,
        }),
      });

      const navigationBlankFailed =
        isNavigation && (!pageState.pageUrl || pageState.pageUrl.startsWith('about:blank'));
      const requiredReadinessFailed = readiness.required && !readiness.ready;
      const assertionFailed = !assertionOutcome.allPassed;
      stepSucceeded =
        raw.status === 'success' &&
        !navigationBlankFailed &&
        !requiredReadinessFailed &&
        !assertionFailed;

      const traceArtifact = await finishStepTrace(activeTrace, stepSucceeded);
      activeTrace = null;

      const errorCode: SdkActionErrorCode | undefined = stepSucceeded
        ? undefined
        : navigationBlankFailed
          ? 'NAVIGATION_BLANK_PAGE'
          : raw.errorCode ||
            (assertionFailed
              ? 'BUSINESS_ASSERTION_FAILED'
              : requiredReadinessFailed
                ? 'PAGE_NOT_READY'
                : 'ACTION_FAILED');

      const failedAssertionMessage = assertionOutcome.evidence.find((e) => !e.passed)?.message;
      const errorMessage = stepSucceeded
        ? undefined
        : navigationBlankFailed
          ? '导航后页面为空白页 (about:blank)'
          : raw.message ||
            (assertionFailed
              ? failedAssertionMessage || '业务后置断言未通过'
              : requiredReadinessFailed
                ? '页面未达到声明的就绪条件'
                : '浏览器操作执行失败');

      const executionState: 'completed' | 'failed' | 'ambiguous' = stepSucceeded
        ? 'completed'
        : raw.status === 'success' && assertionFailed
          ? 'ambiguous'
          : 'failed';

      return {
        success: stepSucceeded,
        attemptedAt: startedAt,
        observedAt: pageState.observedAt,
        executionState,
        pageState,
        shouldTakeover: raw.errorCode === 'SESSION_FROZEN',
        ...(traceArtifact ? { artifacts: [traceArtifact] } : {}),
        ...(assertionOutcome.evidence.length > 0
          ? {
              postCheck: {
                inspected: true,
                evidence: assertionOutcome.evidence.map((item) => ({
                  code: item.code,
                  passed: item.passed,
                  expected: item.expected,
                  actual: item.actual,
                })),
              },
            }
          : {}),
        output: {
          ...raw,
          readiness,
          pageUrl: pageState.pageUrl,
          pageTitle: pageState.pageTitle,
          pageFingerprint: pageState.pageFingerprint,
          ...(raw.data ? { data: raw.data } : {}),
          ...(assertionOutcome.evidence.length > 0
            ? { postAssertions: assertionOutcome.evidence }
            : {}),
        },
        ...(errorCode ? { errorCode, errorMessage } : {}),
        ...(!readiness.ready && readiness.reason !== 'not_applicable'
          ? { warningCodes: ['PAGE_READINESS_TIMEOUT'] }
          : {}),
      };
    } catch (error: unknown) {
      const traceArtifact = await finishStepTrace(activeTrace, false);
      activeTrace = null;
      const classified = classifySdkError(error, isNavigation);
      return {
        success: false,
        attemptedAt: startedAt,
        observedAt: new Date().toISOString(),
        executionState: 'failed',
        errorCode: classified.errorCode,
        errorMessage: classified.errorMessage,
        shouldTakeover: error instanceof SessionFrozenError || classified.errorCode === 'SESSION_FROZEN',
        ...(traceArtifact ? { artifacts: [traceArtifact] } : {}),
        output: { status: 'error', command: dto.action, errorCode: classified.errorCode },
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (activeTrace) {
        await finishStepTrace(activeTrace, stepSucceeded);
      }
    }
  }

  async cancel(runtimeSessionId: string, reason?: string): Promise<void> {
    await this.sessionManager.abortActiveWork(runtimeSessionId, reason);
  }

  async inspectState(dto: InspectBrowserStateDto): Promise<BrowserPageStateDto> {
    const sessionId = dto.runtimeSessionId || 'default';
    const { page } = await this.sessionManager.ensureConnectedPage(sessionId);
    return this.collectPageState(sessionId, page, { includeHtml: false });
  }

  async assertState(dto: AssertBrowserStateDto): Promise<BrowserPageAssertionResultDto> {
    const sessionId = dto.runtimeSessionId || 'default';
    const { page } = await this.sessionManager.ensureConnectedPage(sessionId);
    const pageState = await this.collectPageState(sessionId, page, { includeHtml: false });
    const raw = dto as unknown as Record<string, unknown>;
    const assertions = Array.isArray(raw.assertions) ? raw.assertions : [];
    const details: Array<Record<string, unknown>> = [];
    let allMatched = true;

    for (const item of assertions) {
      const assertion = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const type = String(assertion.type || '');
      const expected = assertion.expected;
      let passed = true;
      let actual: unknown;

      if (type === 'url_contains' && typeof expected === 'string') {
        actual = pageState.pageUrl || '';
        passed = String(actual).includes(expected);
      } else if (type === 'title_contains' && typeof expected === 'string') {
        actual = pageState.pageTitle || '';
        passed = String(actual).includes(expected);
      } else if (type === 'visible' || type === 'hidden' || type === 'text' || type === 'value' || type === 'count') {
        const locator = resolveStrictLocator(page, {
          target: typeof assertion.selector === 'string' ? assertion.selector : undefined,
          locator: assertion.locator as Record<string, unknown> | undefined,
        });
        if (type === 'visible') {
          actual = await locator.isVisible();
          passed = actual === (expected !== false);
        } else if (type === 'hidden') {
          actual = await locator.isHidden();
          passed = actual === (expected !== false);
        } else if (type === 'text') {
          actual = (await locator.innerText()).trim();
          passed = String(actual).includes(String(expected ?? ''));
        } else if (type === 'value') {
          actual = await locator.inputValue();
          passed = actual === String(expected ?? '');
        } else if (type === 'count') {
          actual = await locator.count();
          passed = actual === Number(expected);
        }
      }

      if (!passed) allMatched = false;
      details.push({ type, expected, actual, passed });
    }

    return {
      matched: allMatched,
      pageState,
      details: {
        checks: details,
      },
    };
  }

  async freeze(dto: FreezeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.sessionManager.freeze(dto);
  }

  async resume(dto: ResumeBrowserSessionDto): Promise<BrowserControlStateDto> {
    return this.sessionManager.resume(dto);
  }

  private async runAction(
    sessionId: string,
    action: string,
    params: Record<string, unknown>
  ): Promise<SdkActionOutput> {
    const startedAt = Date.now();
    const isNavigation = action === 'goto' || action === 'navigate';

    try {
      const { session, page } = await this.sessionManager.ensureConnectedPage(sessionId);
      const timeout = readOptionalTimeout(params);
      const actionOpts = timeout !== undefined ? { timeout } : undefined;

      switch (action) {
        case 'goto':
        case 'navigate': {
          const url = readRequiredString(params, ['url', 'target']);
          await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: timeout ?? session.defaultNavigationTimeoutMs,
          });
          session.lastUrl = page.url();
          return {
            status: 'success',
            command: action,
            data: { url: page.url() },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'click': {
          const locator = this.locatorForParams(page, params);
          // Strict Mode + Actionability check enabled by default (no force:true, no .first())
          await locator.click(actionOpts);
          session.lastUrl = page.url();
          return {
            status: 'success',
            command: action,
            data: { url: page.url() },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'fill':
        case 'type_text': {
          const locator = this.locatorForParams(page, params);
          const value = readRequiredString(params, ['value', 'text']);
          await locator.fill(value, actionOpts);
          return {
            status: 'success',
            command: action,
            data: { filledLength: value.length },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'select':
        case 'selectOption': {
          const locator = this.locatorForParams(page, params);
          const value = readRequiredString(params, ['value', 'label', 'text']);
          const selected = await locator.selectOption(value, actionOpts);
          return {
            status: 'success',
            command: action,
            data: { selected },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'check': {
          const locator = this.locatorForParams(page, params);
          await locator.check(actionOpts);
          return {
            status: 'success',
            command: action,
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'hover': {
          const locator = this.locatorForParams(page, params);
          await locator.hover(actionOpts);
          return {
            status: 'success',
            command: action,
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'press':
        case 'press_key': {
          const key = readRequiredString(params, ['key', 'value']);
          if (params.target || params.selector || params.locator) {
            const locator = this.locatorForParams(page, params);
            await locator.press(key, actionOpts);
          } else {
            await page.keyboard.press(key);
          }
          return {
            status: 'success',
            command: action,
            data: { key },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'read_value':
        case 'get_text': {
          const locator = this.locatorForParams(page, params);
          const method = String(params.method || 'innerText');
          let value: string | boolean | null;
          if (method === 'value') {
            value = await locator.inputValue(actionOpts);
          } else if (method === 'textContent') {
            value = await locator.textContent(actionOpts);
          } else if (method === 'visible') {
            value = await locator.isVisible();
          } else if (method === 'attribute') {
            const attrName = readRequiredString(params, ['attribute']);
            value = await locator.getAttribute(attrName, actionOpts);
          } else {
            value = (await locator.innerText(actionOpts)).trim();
          }
          return {
            status: 'success',
            command: action,
            data: { text: value === null ? '' : String(value), value },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'read_page':
        case 'snapshot': {
          const text = await page.evaluate(() => (document.body?.innerText || '').trim());
          return {
            status: 'success',
            command: action,
            data: { url: page.url(), title: await page.title(), text },
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'wait': {
          const waitCfg =
            params.wait && typeof params.wait === 'object'
              ? (params.wait as Record<string, unknown>)
              : undefined;
          const waitType = String(waitCfg?.type || params.waitType || '');
          if (params.target || params.selector || params.locator || waitType === 'visible' || waitType === 'hidden') {
            const locator = this.locatorForParams(page, params);
            const state = waitType === 'hidden' ? 'hidden' : 'visible';
            await locator.waitFor({ state, timeout: timeout ?? session.defaultActionTimeoutMs });
          } else {
            const durationMs = Number(waitCfg?.value ?? params.durationMs ?? params.timeout ?? 0);
            if (durationMs > 0) {
              await page.waitForTimeout(Math.min(durationMs, 30_000));
            } else {
              await page.waitForLoadState('domcontentloaded', actionOpts);
            }
          }
          return {
            status: 'success',
            command: action,
            elapsedMs: Date.now() - startedAt,
          };
        }
        case 'screenshot': {
          await fs.mkdir(this.artifactDir, { recursive: true });
          const filename = `${sessionId}-${Date.now()}.png`;
          const filePath = path.join(this.artifactDir, filename);
          const fullPage = resolveScreenshotFullPage({
            explicitFullPage: typeof params.fullPage === 'boolean' ? params.fullPage : undefined,
            captureProfile: params.captureProfile as Record<string, unknown> | undefined,
          });
          const visualReadyTimeoutMs = resolveScreenshotVisualReadyTimeoutMs(
            params.captureProfile as Record<string, unknown> | undefined
          );
          await waitForVisualReadinessOnPage(page, visualReadyTimeoutMs, fullPage);
          await page.screenshot({ path: filePath, fullPage });
          return {
            status: 'success',
            command: action,
            data: { path: filePath, fullPage },
            elapsedMs: Date.now() - startedAt,
          };
        }
        default:
          return {
            status: 'error',
            command: action,
            errorCode: 'ACTION_FAILED',
            message: `Unsupported playwright-sdk action: ${action}`,
            elapsedMs: Date.now() - startedAt,
          };
      }
    } catch (error: unknown) {
      const classified = classifySdkError(error, isNavigation);
      return {
        status: 'error',
        command: action,
        errorCode: classified.errorCode,
        message: classified.errorMessage,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  private locatorForParams(page: Page, params: Record<string, unknown>): Locator {
    return resolveStrictLocator(page, {
      target:
        typeof params.target === 'string'
          ? params.target
          : typeof params.selector === 'string'
            ? params.selector
            : undefined,
      text: typeof params.text === 'string' ? params.text : undefined,
      locator: params.locator as Record<string, unknown> | undefined,
    });
  }

  private async collectPageState(
    sessionId: string,
    page: Page,
    options: { includeHtml: boolean }
  ): Promise<BrowserPageStateDto> {
    const pageUrl = page.url();
    const pageTitle = await page.title().catch(() => '');
    const metrics = await page
      .evaluate(() => ({
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
        bodyLength: document.body ? (document.body.innerText || '').trim().length : 0,
        hasModal: Boolean(
          document.querySelector('[role="dialog"], dialog[open], .modal.show, [aria-modal="true"]')
        ),
      }))
      .catch(() => ({ scrollX: 0, scrollY: 0, bodyLength: 0, hasModal: false }));
    const html = options.includeHtml ? await page.content().catch(() => undefined) : undefined;
    const fingerprint = createHash('sha256')
      .update(`${pageUrl}|${pageTitle}|${metrics.bodyLength}|${metrics.hasModal}`)
      .digest('hex')
      .slice(0, 16);

    return {
      runtimeSessionId: sessionId,
      pageUrl,
      pageTitle,
      pageFingerprint: fingerprint,
      scrollX: metrics.scrollX,
      scrollY: metrics.scrollY,
      bodyLength: metrics.bodyLength,
      hasModal: metrics.hasModal,
      ...(html ? { html } : {}),
      observedAt: new Date().toISOString(),
    };
  }
}

function readRequiredString(params: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  throw new Error(`Missing required parameter: ${keys.join(' or ')}`);
}

function readOptionalTimeout(params: Record<string, unknown>): number | undefined {
  const raw = params.timeoutMs ?? params.timeout;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    throw new StepCancelledError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new StepCancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

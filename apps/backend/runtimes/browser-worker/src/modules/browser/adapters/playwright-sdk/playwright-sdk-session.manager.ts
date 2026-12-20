import { Injectable, Logger, Optional } from '@nestjs/common';
import { lookup } from 'dns/promises';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type {
  BrowserControlStateDto,
  FreezeBrowserSessionDto,
  ResumeBrowserSessionDto,
} from '../../../../dto/worker.dto';
import { WorkerService } from '../../../worker/worker.service';
import { SessionFrozenError } from './playwright-sdk-locator.resolver';

export interface SdkSessionState {
  runtimeSessionId: string;
  cdpUrl?: string;
  browser?: Browser;
  context?: BrowserContext;
  page?: Page;
  controlMode: 'AGENT_RUNNING' | 'HUMAN_CONTROL';
  frozenReason?: string;
  lastUrl?: string;
  defaultActionTimeoutMs: number;
  defaultNavigationTimeoutMs: number;
}

export type CdpConnector = (cdpUrl: string, timeoutMs?: number) => Promise<Browser>;

@Injectable()
export class PlaywrightSdkSessionManager {
  private readonly logger = new Logger(PlaywrightSdkSessionManager.name);
  private readonly sessions = new Map<string, SdkSessionState>();
  private readonly defaultActionTimeoutMs = readPositiveInt(
    process.env.PLAYWRIGHT_SDK_ACTION_TIMEOUT_MS,
    10_000
  );
  private readonly defaultNavigationTimeoutMs = readPositiveInt(
    process.env.PLAYWRIGHT_SDK_NAVIGATION_TIMEOUT_MS,
    30_000
  );
  private readonly chromeRemoteDebuggingHost =
    process.env.CHROME_REMOTE_DEBUGGING_HOST || 'browser-chrome';
  private readonly chromeRemoteDebuggingPort = readPositiveInt(
    process.env.CHROME_REMOTE_DEBUGGING_PORT,
    9222
  );
  private readonly cdpConnector: CdpConnector;

  constructor(
    @Optional() private readonly workerService?: WorkerService,
    @Optional() cdpConnector?: CdpConnector
  ) {
    this.cdpConnector =
      cdpConnector ??
      ((cdpUrl: string, timeoutMs?: number) =>
        chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs ?? this.defaultNavigationTimeoutMs }));
  }

  getOrCreateSession(runtimeSessionId: string): SdkSessionState {
    let session = this.sessions.get(runtimeSessionId);
    if (!session) {
      session = {
        runtimeSessionId,
        controlMode: 'AGENT_RUNNING',
        defaultActionTimeoutMs: this.defaultActionTimeoutMs,
        defaultNavigationTimeoutMs: this.defaultNavigationTimeoutMs,
      };
      this.sessions.set(runtimeSessionId, session);
    }
    return session;
  }

  async ensureConnectedPage(
    runtimeSessionId: string,
    options?: { initialUrl?: string; cdpUrl?: string }
  ): Promise<{ session: SdkSessionState; page: Page }> {
    const session = this.getOrCreateSession(runtimeSessionId);
    if (session.controlMode === 'HUMAN_CONTROL') {
      throw new SessionFrozenError(session.frozenReason || 'Browser session is under human control');
    }

    this.workerService?.touchWorkerByRuntimeSessionId(runtimeSessionId);

    const browserAlive = Boolean(session.browser && session.browser.isConnected());
    if (!browserAlive) {
      const cdpUrl = options?.cdpUrl || (await this.resolveSessionCdpUrl(runtimeSessionId));
      const browser = await this.cdpConnector(cdpUrl, session.defaultNavigationTimeoutMs);
      session.cdpUrl = cdpUrl;
      session.browser = browser;
      session.context = browser.contexts()[0] ?? (await browser.newContext());
      session.page = session.context.pages()[0] ?? (await session.context.newPage());
      this.applyTimeouts(session.context, session.page, session);
      this.logger.debug(`Connected Playwright SDK session ${runtimeSessionId} over CDP: ${cdpUrl}`);
    }

    const context = session.context ?? session.browser!.contexts()[0] ?? (await session.browser!.newContext());
    session.context = context;
    let activePage = session.page;
    if (!activePage || activePage.isClosed()) {
      const openPages = context.pages().filter((p) => !p.isClosed());
      activePage = openPages.length > 0 ? openPages[openPages.length - 1]! : await context.newPage();
      session.page = activePage;
      this.applyTimeouts(context, activePage, session);
    }

    if (options?.initialUrl && options.initialUrl !== 'about:blank') {
      await activePage.goto(options.initialUrl, {
        waitUntil: 'domcontentloaded',
        timeout: session.defaultNavigationTimeoutMs,
      });
      session.lastUrl = activePage.url();
    }

    return { session, page: activePage };
  }

  async resolveSessionCdpUrl(sessionId: string): Promise<string> {
    if (this.workerService) {
      const wsUrl = await this.workerService.getPublicDebuggerWsUrl(sessionId);
      if (wsUrl) return wsUrl;
      const httpUrl = this.workerService.getPublicCdpHttpUrl(sessionId);
      if (httpUrl) return httpUrl;
    }

    const host = await this.resolveRemoteDebuggingHost();
    return `http://${host}:${this.chromeRemoteDebuggingPort}`;
  }

  async abortActiveWork(runtimeSessionId: string, reason?: string): Promise<void> {
    const session = this.sessions.get(runtimeSessionId);
    if (!session) return;
    if (session.page && !session.page.isClosed() && session.context) {
      try {
        const cdp = await session.context.newCDPSession(session.page);
        await cdp.send('Page.stopLoading').catch(() => undefined);
        await cdp.detach().catch(() => undefined);
      } catch {
        // Best-effort stopLoading before releasing the CDP transport
      }
    }
    this.logger.warn(
      `Cancelled Playwright SDK session ${runtimeSessionId}${reason ? `: ${reason}` : ''}`
    );
    await this.resetSession(runtimeSessionId);
  }

  async resetSession(runtimeSessionId: string): Promise<void> {
    const session = this.sessions.get(runtimeSessionId);
    if (!session) return;
    try {
      // Close CDP transport handle without killing externally managed sandbox Chrome.
      await session.browser?.close().catch(() => undefined);
    } finally {
      this.sessions.delete(runtimeSessionId);
    }
  }

  async freeze(dto: FreezeBrowserSessionDto): Promise<BrowserControlStateDto> {
    const session = this.getOrCreateSession(dto.runtimeSessionId);
    session.controlMode = 'HUMAN_CONTROL';
    session.frozenReason = dto.reason || 'Human takeover requested';
    return {
      runtimeSessionId: dto.runtimeSessionId,
      controlMode: session.controlMode,
      frozen: true,
      reason: session.frozenReason,
    };
  }

  async resume(dto: ResumeBrowserSessionDto): Promise<BrowserControlStateDto> {
    const session = this.getOrCreateSession(dto.runtimeSessionId);
    session.controlMode = 'AGENT_RUNNING';
    session.frozenReason = undefined;
    return {
      runtimeSessionId: dto.runtimeSessionId,
      controlMode: session.controlMode,
      frozen: false,
    };
  }

  async onModuleDestroy(): Promise<void> {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.resetSession(id);
    }
  }

  private applyTimeouts(context: BrowserContext, page: Page, session: SdkSessionState): void {
    context.setDefaultTimeout(session.defaultActionTimeoutMs);
    context.setDefaultNavigationTimeout(session.defaultNavigationTimeoutMs);
    page.setDefaultTimeout(session.defaultActionTimeoutMs);
    page.setDefaultNavigationTimeout(session.defaultNavigationTimeoutMs);
  }

  private async resolveRemoteDebuggingHost(): Promise<string> {
    if (
      this.chromeRemoteDebuggingHost === 'localhost' ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(this.chromeRemoteDebuggingHost)
    ) {
      return this.chromeRemoteDebuggingHost;
    }
    try {
      const result = await lookup(this.chromeRemoteDebuggingHost, { family: 4 });
      return result.address;
    } catch {
      return this.chromeRemoteDebuggingHost;
    }
  }
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

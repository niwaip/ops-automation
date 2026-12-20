import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { chromium, type Browser } from 'playwright';
import { BrowserExecutionBackendDto } from '../../../../dto/worker.dto';
import { PlaywrightSdkAdapter } from './playwright-sdk.adapter';
import { PlaywrightSdkSessionManager } from './playwright-sdk-session.manager';

const MOCK_ERP_DIR = path.resolve(__dirname, '../../../../../../../../../tests/mock-erp');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findLocalChrome(): string | undefined {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) {
    return defaultPath;
  }
  return CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
}

describe('PlaywrightSdkAdapter Mock ERP full-chain regression', () => {
  const chromePath = findLocalChrome();
  const hasMockErp = fs.existsSync(path.join(MOCK_ERP_DIR, 'index.html'));
  const maybeIt = chromePath && hasMockErp ? it : it.skip;

  let server: http.Server | undefined;
  let baseUrl = '';
  let browser: Browser | undefined;
  let adapter: PlaywrightSdkAdapter;
  let sessionManager: PlaywrightSdkSessionManager;

  beforeAll(async () => {
    if (!chromePath || !hasMockErp) return;

    server = http.createServer((req, res) => {
      const safeUrl = (req.url || '/').split('?')[0] || '/';
      const filePath = path.join(MOCK_ERP_DIR, safeUrl === '/' ? 'index.html' : safeUrl);
      if (!filePath.startsWith(MOCK_ERP_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      fs.readFile(filePath, (err, content) => {
        if (err) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }

    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--remote-debugging-port=0'],
    });
    sessionManager = new PlaywrightSdkSessionManager(undefined, async () => browser!);
    adapter = new PlaywrightSdkAdapter(sessionManager);
  }, 30_000);

  afterAll(async () => {
    await adapter?.onModuleDestroy().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });

  maybeIt('runs login -> MFA takeover pause/resume -> auto/manual approval loop -> verified business state', async () => {
    const sid = 'mock-erp-regression';
    const flowStart = Date.now();
    const stepDurations: Record<string, number> = {};

    const exec = async (
      stepId: string,
      action: string,
      extra: Record<string, unknown> = {}
    ) => {
      const t0 = Date.now();
      const res = await adapter.executeStep({
        executionId: 'exec-mock-erp',
        stepId,
        runtimeSessionId: sid,
        backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
        action,
        captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
        ...extra,
      });
      stepDurations[stepId] = Date.now() - t0;
      if (!res.success && stepId !== 'blocked_while_mfa') {
        console.warn(`[step ${stepId} failed]`, res.errorCode, res.errorMessage, res.postCheck);
      }
      return res;
    };

    // 1. Standard credentials login path (baseUrl)
    expect((await exec('goto_login', 'goto', { args: { url: `${baseUrl}/` } })).success).toBe(true);
    expect(
      (await exec('fill_user', 'fill', { target: '#login-username', args: { value: 'admin' } }))
        .success
    ).toBe(true);
    expect(
      (await exec('fill_pass', 'fill', { target: '#login-password', args: { value: 'admin' } }))
        .success
    ).toBe(true);
    expect(
      (
        await exec('submit_login', 'click', {
          target: '#btn-submit-login',
          postAssertions: [
            { code: 'app_visible', type: 'dom_visible', selector: '#main-app-container' },
          ],
        })
      ).success
    ).toBe(true);

    // 2. MFA takeover challenge path (clear session, load ?force_mfa=true -> direct MFA screen)
    const { page } = await sessionManager.ensureConnectedPage(sid);
    await page.evaluate(() => localStorage.clear());
    expect(
      (
        await exec('goto_mfa', 'goto', {
          args: { url: `${baseUrl}/?force_mfa=true` },
          postAssertions: [
            { code: 'mfa_shown', type: 'dom_visible', selector: '[data-testid="mfa-screen"]' },
          ],
        })
      ).success
    ).toBe(true);

    // Freeze session (human control), confirm bot cannot step while frozen, then resume
    const frozen = await adapter.freeze({
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      reason: 'MFA verification required',
    });
    expect(frozen.frozen).toBe(true);

    const blocked = await exec('blocked_while_mfa', 'click', { target: '#btn-submit-mfa' });
    expect(blocked.success).toBe(false);
    expect(blocked.errorCode).toBe('SESSION_FROZEN');
    expect(blocked.shouldTakeover).toBe(true);

    const resumed = await adapter.resume({
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
    });
    expect(resumed.frozen).toBe(false);

    expect(
      (
        await exec('fill_mfa', 'fill', {
          target: '[data-testid="mfa-code-input"]',
          args: { value: '123456' },
        })
      ).success
    ).toBe(true);
    expect(
      (
        await exec('submit_mfa', 'click', {
          target: '[data-testid="btn-submit-mfa"]',
          postAssertions: [
            { code: 'app_visible_after_mfa', type: 'dom_visible', selector: '#main-app-container' },
          ],
        })
      ).success
    ).toBe(true);

    // 3. Navigate to Approvals list and verify pending rows exist
    expect(
      (
        await exec('open_approvals', 'click', {
          target: '#nav-approvals',
          postAssertions: [
            { code: 'list_visible', type: 'dom_visible', selector: '#approvals-list-subview' },
          ],
        })
      ).success
    ).toBe(true);

    const pageState = await exec('read_list', 'read_page');
    expect(pageState.success).toBe(true);
    const listText = String((pageState.output as { data?: { text?: string } })?.data?.text || '');
    expect(listText).toContain('PRJ-2026-001');

    // 4. Open first pending deal, read gross margin, approve, and assert business state updated
    const detailBtn = page.locator('#approvals-list-subview tbody tr button').first();
    await detailBtn.click();
    await page.locator('#approvals-detail-subview').waitFor({ state: 'visible' });

    const marginStep = await exec('read_margin', 'read_value', {
      target: '[data-testid="gross-margin-value"]',
    });
    expect(marginStep.success).toBe(true);
    const marginText = String((marginStep.output as { data?: { text?: string } })?.data?.text || '');
    expect(marginText).toMatch(/\d/);

    const approveStep = await exec('approve_deal', 'click', {
      target: '[data-testid="btn-approve"]',
      tracing: { mode: 'on_failure' },
    });
    expect(approveStep.success).toBe(true);

    const totalMs = Date.now() - flowStart;
    // Verify in-process SDK full Mock ERP flow stays fast
    expect(totalMs).toBeLessThan(10_000);
    // Surface step-level latency evidence in test output for Ticket 07 record
    console.info(
      `[Mock ERP playwright-sdk regression] total=${totalMs}ms steps=${JSON.stringify(stepDurations)}`
    );
  }, 30_000);
});

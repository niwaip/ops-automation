import * as fs from 'fs';
import * as http from 'http';
import { chromium, type Browser } from 'playwright';
import { BrowserExecutionBackendDto } from '../../../../dto/worker.dto';
import { resolveDefaultBrowserBackend } from '../browser-execution.adapter';
import { PlaywrightSdkAdapter } from './playwright-sdk.adapter';
import { classifySdkError, parseRoleLocator } from './playwright-sdk-locator.resolver';
import { resolveSdkReadinessPolicy } from './playwright-sdk-readiness';
import { PlaywrightSdkSessionManager } from './playwright-sdk-session.manager';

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

describe('PlaywrightSdk helpers', () => {
  const originalDefaultBackend = process.env.BROWSER_DEFAULT_BACKEND;

  afterEach(() => {
    if (originalDefaultBackend === undefined) {
      delete process.env.BROWSER_DEFAULT_BACKEND;
    } else {
      process.env.BROWSER_DEFAULT_BACKEND = originalDefaultBackend;
    }
  });

  it('defaults to playwright-sdk and honors explicit rollback via BROWSER_DEFAULT_BACKEND', () => {
    delete process.env.BROWSER_DEFAULT_BACKEND;
    expect(resolveDefaultBrowserBackend()).toBe('playwright-sdk');

    process.env.BROWSER_DEFAULT_BACKEND = 'cli';
    expect(resolveDefaultBrowserBackend()).toBe('cli');

    process.env.BROWSER_DEFAULT_BACKEND = 'invalid-backend';
    expect(resolveDefaultBrowserBackend()).toBe('playwright-sdk');
  });

  it('parses durable role locators cleanly', () => {
    expect(parseRoleLocator('button[name="Approve"]')).toEqual({
      role: 'button',
      name: 'Approve',
    });
    expect(parseRoleLocator('textbox')).toEqual({ role: 'textbox' });
    expect(parseRoleLocator('#not-a-role')).toBeNull();
  });

  it('classifies strict mode, occlusion, timeout, and frozen errors structurally', () => {
    expect(
      classifySdkError(new Error('strict mode violation: getByRole("button") resolved to 2 elements'))
        .errorCode
    ).toBe('STRICT_MODE_VIOLATION');
    expect(
      classifySdkError(new Error('<div class="modal"></div> intercepts pointer events')).errorCode
    ).toBe('ELEMENT_OBSCURED_OR_DISABLED');
    expect(
      classifySdkError(new Error('Browser session is under human control')).errorCode
    ).toBe('SESSION_FROZEN');
    expect(classifySdkError(new Error('Timeout 5000ms exceeded')).errorCode).toBe(
      'ACTION_TIMEOUT'
    );
  });

  it('resolves readiness policy with safe bounds', () => {
    expect(
      resolveSdkReadinessPolicy({
        readiness: {
          waitUntil: 'domcontentloaded',
          timeoutMs: 120000,
          stableMs: 0,
          selector: '#ready-marker',
        },
      })
    ).toEqual({
      waitUntil: 'domcontentloaded',
      timeoutMs: 60000,
      stableMs: 0,
      minCount: 1,
      selector: '#ready-marker',
    });
  });
});

describe('PlaywrightSdkAdapter over real CDP', () => {
  const chromePath = findLocalChrome();
  const maybeIt = chromePath ? it : it.skip;

  let server: http.Server | undefined;
  let baseUrl = '';
  let launchedBrowser: Browser | undefined;
  let adapter: PlaywrightSdkAdapter;
  let sessionManager: PlaywrightSdkSessionManager;

  beforeAll(async () => {
    if (!chromePath) return;

    server = http.createServer((req, res) => {
      if (req.url === '/api/approve-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'APPROVED', dealId: 'D-101' }));
        return;
      }
      if (req.url === '/api/approve-fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'insufficient_margin' }));
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body>slow done</body></html>');
          }
        }, 5_000);
        return;
      }
      if (req.url === '/api-approval') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <html><body>
            <button id="ok-btn" onclick="fetch('/api/approve-ok', { method: 'POST' }).then(r => r.json()).then(d => { document.getElementById('res').textContent = d.status; })">Approve OK</button>
            <button id="fail-btn" onclick="fetch('/api/approve-fail', { method: 'POST' }).then(r => { document.getElementById('res').textContent = 'CLICKED'; })">Approve Fail</button>
            <div id="res">IDLE</div>
          </body></html>
        `);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/ambiguous') {
        res.end(`
          <html><body>
            <button>Approve</button>
            <button>Approve</button>
          </body></html>
        `);
        return;
      }
      if (req.url === '/obscured') {
        res.end(`
          <html><body style="margin:0">
            <button id="target-btn" style="position:fixed;top:20px;left:20px;width:120px;height:40px;">Submit</button>
            <div id="overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:999;"></div>
          </body></html>
        `);
        return;
      }
      if (req.url === '/delayed') {
        res.end(`
          <html><body>
            <div id="status">loading</div>
            <script>
              setTimeout(() => {
                const el = document.createElement('div');
                el.id = 'async-ready';
                el.textContent = 'Ready Now';
                document.body.appendChild(el);
              }, 120);
            </script>
          </body></html>
        `);
        return;
      }
      res.end(`
        <html><head><title>Mock ERP</title></head><body>
          <h1>Approval Portal</h1>
          <label for="note">Note</label>
          <input id="note" type="text" />
          <select id="dept">
            <option value="sales">Sales</option>
            <option value="ops">Ops</option>
          </select>
          <button type="button" id="approve-btn" onclick="document.getElementById('state').textContent = 'APPROVED:' + document.getElementById('note').value + ':' + document.getElementById('dept').value">Approve Deal</button>
          <div id="state">PENDING</div>
        </body></html>
      `);
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }

    launchedBrowser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--remote-debugging-port=0'],
    });

    sessionManager = new PlaywrightSdkSessionManager(undefined, async () => launchedBrowser!);
    adapter = new PlaywrightSdkAdapter(sessionManager);
  }, 30_000);

  afterAll(async () => {
    await adapter?.onModuleDestroy().catch(() => undefined);
    await launchedBrowser?.close().catch(() => undefined);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });

  maybeIt('executes goto -> fill -> select -> click -> read_value -> assertState in-process', async () => {
    const sid = 'sdk-e2e-flow';
    const start = Date.now();

    const gotoRes = await adapter.executeStep({
      executionId: 'exec-1',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });
    expect(gotoRes.success).toBe(true);
    expect(gotoRes.executionState).toBe('completed');

    const fillRes = await adapter.executeStep({
      executionId: 'exec-1',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'fill',
      target: '#note',
      args: { value: 'ok' },
    });
    expect(fillRes.success).toBe(true);

    const selectRes = await adapter.executeStep({
      executionId: 'exec-1',
      stepId: 'step_3',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'select',
      target: '#dept',
      args: { value: 'ops' },
    });
    expect(selectRes.success).toBe(true);

    const clickRes = await adapter.executeStep({
      executionId: 'exec-1',
      stepId: 'step_4',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'click',
      target: 'role=button[name="Approve Deal"]',
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });
    expect(clickRes.success).toBe(true);

    const readRes = await adapter.executeStep({
      executionId: 'exec-1',
      stepId: 'step_5',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'read_value',
      target: '#state',
    });
    expect(readRes.success).toBe(true);
    expect((readRes.output as { data?: { text?: string } })?.data?.text).toBe('APPROVED:ok:ops');

    const assertRes = await adapter.assertState({
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      assertions: [
        { type: 'text', selector: '#state', expected: 'APPROVED:ok:ops' },
      ],
    } as never);
    expect(assertRes.matched).toBe(true);

    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(5_000);
  });

  maybeIt('fails loudly on strict mode violations instead of silently clicking .first()', async () => {
    const sid = 'sdk-e2e-flow';
    await adapter.executeStep({
      executionId: 'exec-strict',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/ambiguous` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });

    const clickRes = await adapter.executeStep({
      executionId: 'exec-strict',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'click',
      target: 'role=button[name="Approve"]',
      args: { timeoutMs: 1_000 },
    });

    expect(clickRes.success).toBe(false);
    expect(clickRes.errorCode).toBe('STRICT_MODE_VIOLATION');
  });

  maybeIt('fails loudly when target button is obscured instead of forcing click', async () => {
    const sid = 'sdk-e2e-flow';
    await adapter.executeStep({
      executionId: 'exec-obscured',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/obscured` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });

    const clickRes = await adapter.executeStep({
      executionId: 'exec-obscured',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'click',
      target: '#target-btn',
      args: { timeoutMs: 800 },
    });

    expect(clickRes.success).toBe(false);
    expect(['ELEMENT_OBSCURED_OR_DISABLED', 'ACTION_TIMEOUT']).toContain(clickRes.errorCode);
  });

  maybeIt('waits genuinely for delayed selector readiness and fails when selector never appears', async () => {
    const sid = 'sdk-e2e-flow';
    const readyRes = await adapter.executeStep({
      executionId: 'exec-ready',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/delayed` },
      captureProfile: {
        readiness: {
          waitUntil: 'domcontentloaded',
          selector: '#async-ready',
          timeoutMs: 1_500,
        },
      },
    });
    expect(readyRes.success).toBe(true);

    const missingRes = await adapter.executeStep({
      executionId: 'exec-ready-miss',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/delayed` },
      captureProfile: {
        readiness: {
          waitUntil: 'domcontentloaded',
          selector: '#never-appears',
          timeoutMs: 600,
        },
      },
    });
    expect(missingRes.success).toBe(false);
    expect(missingRes.errorCode).toBe('PAGE_NOT_READY');
  });

  maybeIt('blocks execution while frozen and resumes cleanly afterwards', async () => {
    const sid = 'sdk-e2e-flow';
    const frozen = await adapter.freeze({
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      reason: 'Human verification required',
    });
    expect(frozen.frozen).toBe(true);

    const blockedStep = await adapter.executeStep({
      executionId: 'exec-frozen',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'read_page',
    });
    expect(blockedStep.success).toBe(false);
    expect(blockedStep.errorCode).toBe('SESSION_FROZEN');
    expect(blockedStep.shouldTakeover).toBe(true);

    const resumed = await adapter.resume({
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
    });
    expect(resumed.frozen).toBe(false);

    const afterResume = await adapter.executeStep({
      executionId: 'exec-resumed',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'read_page',
    });
    expect(afterResume.success).toBe(true);
  });

  maybeIt('verifies business post-assertions (network + DOM) and archives trace zip on failure', async () => {
    const sid = 'sdk-assert-trace';
    await adapter.executeStep({
      executionId: 'exec-assert',
      stepId: 'step_0',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/api-approval` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });

    // Success case with on_failure tracing: trace is NOT persisted
    const okRes = await adapter.executeStep({
      executionId: 'exec-assert',
      stepId: 'step_1',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'click',
      target: '#ok-btn',
      tracing: { mode: 'on_failure' },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
      postAssertions: [
        {
          code: 'approve_api_ok',
          type: 'network_response',
          urlPattern: '/api/approve-ok',
          method: 'POST',
          expectedStatus: 200,
          jsonPath: 'status',
          expectedValue: 'APPROVED',
        },
        {
          code: 'approve_dom_updated',
          type: 'dom_text',
          selector: '#res',
          expected: 'APPROVED',
          exact: true,
        },
      ],
    });
    expect(okRes.success).toBe(true);
    expect(okRes.executionState).toBe('completed');
    expect(okRes.artifacts).toBeUndefined();
    expect(okRes.postCheck?.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'approve_api_ok', passed: true }),
        expect.objectContaining({ code: 'approve_dom_updated', passed: true }),
      ])
    );

    // False-success case: click succeeds but backend returns HTTP 500 -> ambiguous + BUSINESS_ASSERTION_FAILED + trace artifact
    const failRes = await adapter.executeStep({
      executionId: 'exec-assert',
      stepId: 'step_2',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'click',
      target: '#fail-btn',
      tracing: { mode: 'on_failure' },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
      postAssertions: [
        {
          code: 'approve_api_fail',
          type: 'network_response',
          urlPattern: '/api/approve-fail',
          method: 'POST',
          expectedStatus: 200,
        },
      ],
    });
    expect(failRes.success).toBe(false);
    expect(failRes.executionState).toBe('ambiguous');
    expect(failRes.errorCode).toBe('BUSINESS_ASSERTION_FAILED');
    expect(failRes.postCheck?.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'approve_api_fail', passed: false }),
      ])
    );
    const traceArtifact = failRes.artifacts?.find((a) => a.type === 'trace');
    expect(traceArtifact).toBeDefined();
    const tracePath = (traceArtifact?.metadata as { path?: string } | undefined)?.path;
    expect(tracePath && fs.existsSync(tracePath)).toBe(true);
    if (tracePath && fs.existsSync(tracePath)) {
      fs.rmSync(tracePath, { force: true });
    }
  });

  maybeIt('cancels an in-flight step promptly via AbortSignal and releases session', async () => {
    const sid = 'sdk-cancel-session';
    const controller = new AbortController();
    const startedAt = Date.now();

    const stepPromise = adapter.executeStep(
      {
        executionId: 'exec-cancel',
        stepId: 'step_1',
        runtimeSessionId: sid,
        backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
        action: 'goto',
        args: { url: `${baseUrl}/slow`, timeoutMs: 10_000 },
      },
      controller.signal
    );

    setTimeout(() => controller.abort(), 150);
    const res = await stepPromise;
    const elapsedMs = Date.now() - startedAt;

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('STEP_CANCELLED');
    expect(elapsedMs).toBeLessThan(3_000);
  });
});

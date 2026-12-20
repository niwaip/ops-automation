import * as fs from 'fs';
import * as http from 'http';
import { chromium, type Browser } from 'playwright';
import { BrowserExecutionBackendDto } from '../../../../dto/worker.dto';
import { PlaywrightSdkAdapter } from './playwright-sdk.adapter';
import { PlaywrightSdkSessionManager } from './playwright-sdk-session.manager';
import {
  CandidateWritebackRecord,
  executeStepWithSelfHealing,
  HeuristicAccessibilityRelocator,
  SingleStepRelocatorPort,
} from './playwright-sdk-self-healing';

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

describe('Deterministic-first self-healing & candidate writeback', () => {
  const chromePath = findLocalChrome();
  const maybeIt = chromePath ? it : it.skip;

  let server: http.Server | undefined;
  let baseUrl = '';
  let browser: Browser | undefined;
  let sessionManager: PlaywrightSdkSessionManager;
  let adapter: PlaywrightSdkAdapter;

  beforeAll(async () => {
    if (!chromePath) return;

    server = http.createServer((req, res) => {
      if (req.url === '/api/approve') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'APPROVED' }));
        return;
      }
      if (req.url === '/api/approve-fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'FAILED' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/fail-after-click') {
        res.end(`
          <html><body>
            <button id="v2-btn" aria-label="Approve Deal" onclick="fetch('/api/approve-fail', { method: 'POST' })">Approve Deal</button>
          </body></html>
        `);
        return;
      }
      res.end(`
        <html><body>
          <button id="v2-btn" aria-label="Approve Deal" onclick="fetch('/api/approve', { method: 'POST' }).then(() => { document.getElementById('status').textContent = 'APPROVED'; })">Approve Deal</button>
          <div id="status">PENDING</div>
        </body></html>
      `);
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

  maybeIt('heals once via Accessibility Tree, writes back DRAFT candidate, then replays with 0 relocator calls', async () => {
    const sid = 'self-heal-e2e';
    const baseRelocator = new HeuristicAccessibilityRelocator();
    const relocateSpy = jest.fn((req) => baseRelocator.relocate(req));
    const relocator: SingleStepRelocatorPort = { relocate: relocateSpy };
    const writtenCandidates: CandidateWritebackRecord[] = [];
    const writeback = {
      submitCandidate: jest.fn(async (record: CandidateWritebackRecord) => {
        writtenCandidates.push(record);
        return { candidateId: `cand-${writtenCandidates.length}` };
      }),
    };

    await adapter.executeStep({
      executionId: 'exec-heal-1',
      stepId: 'step_0',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });

    // Run 1: old brittle selector fails -> triggers single-step relocation -> verifies 200 + DOM -> writes back candidate
    const run1 = await executeStepWithSelfHealing({
      dto: {
        executionId: 'exec-heal-1',
        stepId: 'step_approve',
        runtimeSessionId: sid,
        backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
        action: 'click',
        target: '#legacy-approve-btn',
        args: { timeoutMs: 500 },
        captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
        postAssertions: [
          {
            code: 'approve_200',
            type: 'network_response',
            urlPattern: '/api/approve',
            method: 'POST',
            expectedStatus: 200,
            jsonPath: 'status',
            expectedValue: 'APPROVED',
          },
          {
            code: 'status_dom',
            type: 'dom_text',
            selector: '#status',
            expected: 'APPROVED',
            exact: true,
          },
        ],
      },
      intentHint: 'Approve Deal',
      executeStep: (dto, signal) => adapter.executeStep(dto, signal),
      getPage: async () => (await sessionManager.ensureConnectedPage(sid)).page,
      relocator,
      writeback,
      writebackStatus: 'DRAFT',
    });

    expect(run1.selfHealed).toBe(true);
    expect(run1.relocatorInvoked).toBe(true);
    expect(run1.candidateWrittenBack).toBe(true);
    expect(run1.healedTarget).toBe('role=button[name="Approve Deal"]');
    expect(writtenCandidates).toHaveLength(1);
    expect(writtenCandidates[0]?.status).toBe('DRAFT');
    expect(writtenCandidates[0]?.source).toBe('self_healing');
    expect(relocateSpy).toHaveBeenCalledTimes(1);

    // Run 2: promote candidate locator -> deterministic fast path invokes relocator 0 times!
    relocateSpy.mockClear();
    const run2 = await executeStepWithSelfHealing({
      dto: {
        executionId: 'exec-heal-2',
        stepId: 'step_approve',
        runtimeSessionId: sid,
        backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
        action: 'click',
        target: writtenCandidates[0]!.healedTarget,
        args: { timeoutMs: 1_000 },
        captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
        postAssertions: [
          {
            code: 'approve_200',
            type: 'network_response',
            urlPattern: '/api/approve',
            method: 'POST',
            expectedStatus: 200,
            jsonPath: 'status',
            expectedValue: 'APPROVED',
          },
        ],
      },
      intentHint: 'Approve Deal',
      executeStep: (dto, signal) => adapter.executeStep(dto, signal),
      getPage: async () => (await sessionManager.ensureConnectedPage(sid)).page,
      relocator,
      writeback,
    });

    expect(run2.result.success).toBe(true);
    expect(run2.selfHealed).toBe(false);
    expect(run2.relocatorInvoked).toBe(false);
    expect(relocateSpy).toHaveBeenCalledTimes(0);
  });

  maybeIt('refuses to write back candidate locator when post-assertions fail after click', async () => {
    const sid = 'self-heal-negative';
    const relocator = new HeuristicAccessibilityRelocator();
    const writeback = {
      submitCandidate: jest.fn(async () => ({ candidateId: 'should-not-happen' })),
    };

    await adapter.executeStep({
      executionId: 'exec-heal-neg',
      stepId: 'step_0',
      runtimeSessionId: sid,
      backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
      action: 'goto',
      args: { url: `${baseUrl}/fail-after-click` },
      captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
    });

    const outcome = await executeStepWithSelfHealing({
      dto: {
        executionId: 'exec-heal-neg',
        stepId: 'step_approve',
        runtimeSessionId: sid,
        backend: BrowserExecutionBackendDto.PLAYWRIGHT_SDK,
        action: 'click',
        target: '#missing-btn',
        args: { timeoutMs: 400 },
        captureProfile: { readiness: { waitUntil: 'domcontentloaded', stableMs: 0 } },
        postAssertions: [
          {
            code: 'approve_200',
            type: 'network_response',
            urlPattern: '/api/approve-fail',
            method: 'POST',
            expectedStatus: 200,
          },
        ],
      },
      intentHint: 'Approve Deal',
      executeStep: (dto, signal) => adapter.executeStep(dto, signal),
      getPage: async () => (await sessionManager.ensureConnectedPage(sid)).page,
      relocator,
      writeback,
    });

    expect(outcome.selfHealed).toBe(false);
    expect(outcome.relocatorInvoked).toBe(true);
    expect(outcome.candidateWrittenBack).toBe(false);
    expect(outcome.result.shouldTakeover).toBe(true);
    expect(writeback.submitCandidate).not.toHaveBeenCalled();
  });
});

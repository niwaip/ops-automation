jest.mock('dockerode', () => jest.fn(() => ({})), { virtual: true });

import { TakeoverOrchestratorService } from './takeover-orchestrator.service';

describe('TakeoverOrchestratorService', () => {
  const createService = () => {
    const browserSessionService = {
      freeze: jest.fn().mockResolvedValue({}),
      resume: jest.fn().mockResolvedValue({}),
    };
    const browserCommandService = {
      inspectState: jest.fn().mockResolvedValue({
        pageUrl: 'https://example.com/dashboard',
        pageTitle: '控制台',
      }),
      executeCommands: jest.fn().mockResolvedValue({
        success: true,
        results: [
          {
            command: 'snapshot',
            snapshot: { path: '/tmp/runtime-1.yaml' },
            data: { path: '/tmp/runtime-1.yaml' },
          },
          {
            command: 'get_text',
            data: { text: '欢迎回来' },
          },
        ],
        steps: [
          {
            id: 'step-1',
            action: 'click',
            status: 'success',
            source: 'ai',
            backend: 'cli',
            timestamp: Date.now(),
          },
        ],
      }),
    };
    const recorderService = {
      startTakeoverRecording: jest.fn().mockResolvedValue({ sessionId: 'tk-1' }),
      stopTakeoverRecording: jest.fn().mockResolvedValue({
        rawScript: `await page.getByText('平台登录').click();`,
        recordedAt: '2026-05-20T10:00:00.000Z',
      }),
    };
    const parser = {
      parse: jest.fn().mockReturnValue([
        {
          id: 'patch_001',
          action: 'click',
          params: { text: '平台登录' },
          status: 'success',
          source: 'manual',
          backend: 'cli',
          timestamp: Date.now(),
        },
      ]),
    };
    const runtimeState = {
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      status: 'frozen',
      currentUrl: 'https://example.com/login',
      endpoints: {
        novnc: 'http://localhost:6080',
        cdp: 'ws://localhost:9222/devtools/browser/1',
      },
      updatedAt: new Date().toISOString(),
    };
    const registry = {
      get: jest.fn().mockReturnValue(runtimeState),
      patch: jest.fn(),
    };
    const workerService = {
      getWorkerByRuntimeSessionId: jest.fn().mockResolvedValue({
        endpoints: runtimeState.endpoints,
      }),
    };

    return {
      service: new TakeoverOrchestratorService(
        browserSessionService as any,
        browserCommandService as any,
        recorderService as any,
        parser as any,
        registry as any,
        workerService as any
      ),
      browserSessionService,
      browserCommandService,
      recorderService,
      parser,
      registry,
    };
  };

  it('startTakeover freezes session and starts recorder', async () => {
    const { service, browserSessionService, recorderService, registry } = createService();

    const result = await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      failedStepId: 'step-9',
      reason: 'AI step failed',
    });

    expect(browserSessionService.freeze).toHaveBeenCalledWith({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      reason: 'AI step failed',
    });
    expect(recorderService.startTakeoverRecording).toHaveBeenCalledWith('runtime-1', {
      startUrl: 'https://example.com/login',
      reuseExistingPage: true,
    });
    expect(registry.patch).toHaveBeenCalledWith(
      'runtime-1',
      expect.objectContaining({
        controlMode: 'HUMAN_CONTROL',
        takeoverStatus: 'recording',
        activeTakeoverSessionId: 'tk-1',
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        takeoverSessionId: 'tk-1',
        status: 'recording',
      })
    );
  });

  it('stopTakeover parses patch steps and captures observation', async () => {
    const { service, recorderService, parser, registry } = createService();
    await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      reason: 'AI step failed',
    });

    const result = await service.stopTakeover({
      runtimeSessionId: 'runtime-1',
      takeoverSessionId: 'tk-1',
    });

    expect(recorderService.stopTakeoverRecording).toHaveBeenCalledWith('runtime-1');
    expect(parser.parse).toHaveBeenCalledWith(
      `await page.getByText('平台登录').click();`,
      expect.objectContaining({
        backend: 'cli',
        source: 'manual_takeover',
        runtimeSessionId: 'runtime-1',
      })
    );
    expect(registry.patch).toHaveBeenCalledWith(
      'runtime-1',
      expect.objectContaining({
        takeoverStatus: 'ready_to_resume',
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        status: 'ready_to_resume',
        observation: expect.objectContaining({
          currentPageUrl: 'https://example.com/dashboard',
          title: '控制台',
          text: '欢迎回来',
        }),
      })
    );
  });

  it('resumeTakeover resumes session and executes resume commands', async () => {
    const { service, browserSessionService, browserCommandService, registry } = createService();
    await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
    });

    const result = await service.resumeTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      takeoverSessionId: 'tk-1',
      strategy: 'replace_failed_step',
      resumeCommands: [
        { tool: 'click', params: { text: '平台登录' }, description: '点击平台登录' },
      ],
    });

    expect(browserSessionService.resume).toHaveBeenCalledWith({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
    });
    expect(browserCommandService.executeCommands).toHaveBeenCalledWith(
      [{ tool: 'click', params: { text: '平台登录' }, description: '点击平台登录' }],
      expect.objectContaining({
        runtimeSessionId: 'runtime-1',
        backend: 'cli',
        includeSteps: true,
      })
    );
    expect(registry.patch).toHaveBeenCalledWith(
      'runtime-1',
      expect.objectContaining({
        controlMode: 'AGENT_RUNNING',
        takeoverStatus: 'resuming',
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        status: 'completed',
      })
    );
  });

  it('resumeTakeover pauses with gate_still_active when verifyCleared signal is still present', async () => {
    const { service, browserSessionService, browserCommandService, registry } = createService();

    await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      reason: 'MFA required',
    });

    browserCommandService.executeCommands.mockResolvedValueOnce({
      success: true,
      results: [{ command: 'read_page', data: { text: 'mfa' } }],
      steps: [],
    });

    const result = await service.resumeTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      takeoverSessionId: 'tk-1',
      resumeCommands: [{ tool: 'click', params: { text: '继续' } }],
      verifyCleared: {
        selector: 'body',
        method: 'attribute',
        attribute: 'data-auth-stage',
        expectedValue: 'mfa',
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        status: 'gate_still_active',
        gateActive: true,
      })
    );
    expect(browserSessionService.resume).not.toHaveBeenCalled();
    expect(registry.patch).toHaveBeenCalledWith(
      'runtime-1',
      expect.objectContaining({
        controlMode: 'HUMAN_CONTROL',
        takeoverStatus: 'ready_to_resume',
      })
    );
  });

  it('resumeTakeover proceeds when verifyCleared.force is true', async () => {
    const { service, browserSessionService } = createService();

    await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      reason: 'MFA required',
    });

    const result = await service.resumeTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'cli',
      takeoverSessionId: 'tk-1',
      resumeCommands: [{ tool: 'click', params: { text: '继续' } }],
      verifyCleared: {
        selector: 'body',
        method: 'attribute',
        attribute: 'data-auth-stage',
        expectedValue: 'mfa',
        force: true,
      },
    });

    expect(browserSessionService.resume).toHaveBeenCalled();
    expect(result.status).toBe('completed');
  });

  it('persists and reloads takeover sessions when TAKEOVER_STATE_FILE is configured', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-state-test-'));
    const stateFile = path.join(tmpDir, 'sessions.json');
    process.env.TAKEOVER_STATE_FILE = stateFile;

    try {
      const first = createService();
      await first.service.startTakeover({
        runtimeSessionId: 'runtime-1',
        backend: 'cli',
        reason: 'Persisted MFA',
      });

      const reloaded = createService();
      const loadedState = await reloaded.service.getTakeoverState('runtime-1');
      expect(loadedState.takeover).toEqual(
        expect.objectContaining({
          takeoverSessionId: 'tk-1',
          runtimeSessionId: 'runtime-1',
          reason: 'Persisted MFA',
        })
      );
    } finally {
      delete process.env.TAKEOVER_STATE_FILE;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('guards concurrent resumeTakeover calls and handles repeated completed resume idempotently', async () => {
    const { service, browserCommandService } = createService();
    await service.startTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'playwright-sdk',
      reason: 'Approval needed',
    });

    let resolveExec: ((value: unknown) => void) | undefined;
    browserCommandService.executeCommands.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExec = resolve;
        })
    );

    const firstResume = service.resumeTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'playwright-sdk',
      takeoverSessionId: 'tk-1',
      resumeCommands: [{ tool: 'click', params: { target: '#approve' } }],
    });

    // Wait one tick so firstResume acquires the lock
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(
      service.resumeTakeover({
        runtimeSessionId: 'runtime-1',
        backend: 'playwright-sdk',
        takeoverSessionId: 'tk-1',
        resumeCommands: [{ tool: 'click', params: { target: '#approve' } }],
      })
    ).rejects.toThrow(/already in progress/i);

    resolveExec!({
      success: true,
      results: [{ command: 'click', status: 'success' }],
      steps: [],
    });

    const firstResult = await firstResume;
    expect(firstResult.status).toBe('completed');

    // Repeated call after completion is safely idempotent without re-executing commands
    const callsBefore = browserCommandService.executeCommands.mock.calls.length;
    const duplicate = await service.resumeTakeover({
      runtimeSessionId: 'runtime-1',
      backend: 'playwright-sdk',
      takeoverSessionId: 'tk-1',
      resumeCommands: [{ tool: 'click', params: { target: '#approve' } }],
    });
    expect(duplicate.success).toBe(true);
    expect(duplicate.status).toBe('completed');
    expect(browserCommandService.executeCommands.mock.calls.length).toBe(callsBefore);
  });

  it('supports Redis RESP store contract against a mock RESP server', async () => {
    const net = await import('net');
    const { RedisRespTakeoverStateStore } = await import('../infrastructure/takeover-state.store');
    const kv = new Map<string, string>();
    const server = net.createServer((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('utf-8');
        const parts = raw.split('\r\n');
        if (parts.length < 3 || !raw.endsWith('\r\n')) return;
        const argc = Number(parts[0]!.slice(1));
        const args: string[] = [];
        let idx = 1;
        for (let i = 0; i < argc; i += 1) {
          idx += 1; // skip $<len>
          args.push(parts[idx] ?? '');
          idx += 1;
        }
        raw = '';
        const cmd = (args[0] || '').toUpperCase();
        if (cmd === 'GET') {
          const val = kv.get(args[1]!);
          if (val === undefined) {
            socket.write('$-1\r\n');
          } else {
            const buf = Buffer.from(val, 'utf-8');
            socket.write(`$${buf.length}\r\n${val}\r\n`);
          }
        } else if (cmd === 'SET') {
          const isNx = args.includes('NX');
          if (isNx && kv.has(args[1]!)) {
            socket.write('$-1\r\n');
          } else {
            kv.set(args[1]!, args[2]!);
            socket.write('+OK\r\n');
          }
        } else if (cmd === 'DEL') {
          const existed = kv.delete(args[1]!);
          socket.write(`:${existed ? 1 : 0}\r\n`);
        } else if (cmd === 'EVAL') {
          if (kv.get(args[3]!) === args[4]) {
            kv.delete(args[3]!);
            socket.write(':1\r\n');
          } else {
            socket.write(':0\r\n');
          }
        } else {
          socket.write('+OK\r\n');
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      const store = new RedisRespTakeoverStateStore({
        host: '127.0.0.1',
        port,
        keyPrefix: 'test:tk',
      });

      await store.set('rt-1', {
        takeoverSessionId: 'tk-redis',
        runtimeSessionId: 'rt-1',
        backend: 'playwright-sdk',
        status: 'recording',
        startedAt: '2026-12-20T00:00:00.000Z',
      });
      const loaded = await store.get('rt-1');
      expect(loaded?.takeoverSessionId).toBe('tk-redis');

      await store.withLock('rt-1', 5000, async () => {
        await expect(store.withLock('rt-1', 5000, async () => 'nested')).rejects.toThrow(
          /already in progress/i
        );
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

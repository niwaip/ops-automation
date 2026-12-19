import { ConflictException } from '@nestjs/common';
import { LockService } from '../src/modules/lock/lock.service';
import { UserSandboxHarnessService } from '../src/modules/user-sandbox/user-sandbox-harness.service';

/** Minimal in-memory Redis evaluator implementing the exact Lua contracts used by LockService. */
function createInMemoryRedisMock() {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  return {
    set: jest.fn(async (k: string, v: string) => {
      if (strings.has(k)) return null;
      strings.set(k, v);
      return 'OK' as const;
    }),
    get: jest.fn(async (k: string) => strings.get(k) ?? null),
    del: jest.fn(async (k: string) => (strings.delete(k) ? 1 : 0)),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      if (script.includes('ZREMRANGEBYSCORE') && script.includes('ZCARD') && keys.length === 2) {
        const [sessionKey, activeKey] = keys;
        const [token, ttlSecStr, maxStr, nowStr] = args;
        const now = Number(nowStr);
        const maxC = Number(maxStr);
        const expireMs = now + Number(ttlSecStr) * 1000;
        const active = zsets.get(activeKey) ?? new Map<string, number>();
        for (const [m, score] of active.entries()) {
          if (score <= now) active.delete(m);
        }
        zsets.set(activeKey, active);
        if (active.size >= maxC) return 0;
        if (strings.has(sessionKey)) return -1;
        strings.set(sessionKey, token);
        active.set(token, expireMs);
        return 1;
      }
      if (script.includes('ZREM') && keys.length === 2) {
        const [sessionKey, activeKey] = keys;
        const [token] = args;
        let released = 0;
        if (strings.get(sessionKey) === token) {
          strings.delete(sessionKey);
          released = 1;
        }
        zsets.get(activeKey)?.delete(token);
        return released;
      }
      if (script.includes('ZREMRANGEBYSCORE') && keys.length === 1) {
        const [activeKey] = keys;
        const now = Number(args[0]);
        const active = zsets.get(activeKey);
        if (!active) return 0;
        for (const [m, score] of active.entries()) {
          if (score <= now) active.delete(m);
        }
        return active.size;
      }
      if (script.includes('EXPIRE') && keys.length === 2) {
        const [sessionKey, activeKey] = keys;
        const [token, ttlSecStr, nowStr] = args;
        if (strings.get(sessionKey) !== token) return 0;
        zsets.get(activeKey)?.set(token, Number(nowStr) + Number(ttlSecStr) * 1000);
        return 1;
      }
      return 0;
    }),
  };
}

describe('UserSandboxHarnessService session-scoped concurrency', () => {
  const originalMax = process.env.USER_SANDBOX_MAX_CONCURRENT_EXECUTIONS;

  afterEach(() => {
    if (originalMax === undefined) delete process.env.USER_SANDBOX_MAX_CONCURRENT_EXECUTIONS;
    else process.env.USER_SANDBOX_MAX_CONCURRENT_EXECUTIONS = originalMax;
  });

  function setupHarness() {
    const redis = createInMemoryRedisMock();
    const lockService = new LockService(redis as any);
    const storage = {
      sanitizeUserId: (id: string) => id.trim().toLowerCase(),
      writeSessionHistory: jest.fn(),
      writeSessionAttachments: jest.fn(),
    } as any;
    const container = {
      recordActivity: jest.fn(),
      getContainerName: (u: string) => `ops-user-sandbox-${u}`,
      findContainer: jest.fn().mockResolvedValue(null),
    } as any;
    const harness = new UserSandboxHarnessService(storage, container, lockService);
    return { harness, lockService, container };
  }

  it('allows Web and WeChat sessions of the same user to execute concurrently', async () => {
    const { harness, lockService } = setupHarness();
    let releaseWeb!: () => void;
    const webGate = new Promise<void>((r) => (releaseWeb = r));
    const events: string[] = [];

    const webTask = harness.runHarness(
      'u1',
      '详细分析 cua 项目',
      {
        sessionId: 'web-session-1',
        waitTimeoutSeconds: 0,
        customEnv: {},
      },
      async () => {
        events.push('web_start');
        await webGate;
        events.push('web_end');
        return { exitCode: 0, stdout: 'web done', stderr: '', durationMs: 50, containerName: 'c' };
      }
    );

    // Give webTask a tick to acquire its session slot
    await new Promise((r) => setImmediate(r));
    expect(harness.isUserExecuting('u1')).toBe(true);
    expect(await lockService.hasActiveSandboxSessions('u1')).toBe(true);

    // WeChat weather query on a different session must NOT be blocked!
    const wechatRes = await harness.runHarness(
      'u1',
      '上海明天的天气',
      {
        sessionId: 'wechat:u1:s1',
        waitTimeoutSeconds: 0,
        customEnv: {},
      },
      async () => {
        events.push('wechat_start');
        events.push('wechat_end');
        return { exitCode: 0, stdout: 'sunny', stderr: '', durationMs: 5, containerName: 'c' };
      }
    );

    expect(wechatRes.success).toBe(true);
    expect(events).toEqual(['web_start', 'wechat_start', 'wechat_end']);
    // Stopping inactive/other session must NOT release web-session-1
    expect(await harness.stopSandboxExecution('u1', 'other-session')).toBe(false);
    expect(harness.isUserExecuting('u1')).toBe(true);

    releaseWeb();
    const webRes = await webTask;
    expect(webRes.success).toBe(true);
    expect(harness.isUserExecuting('u1')).toBe(false);
    expect(await lockService.hasActiveSandboxSessions('u1')).toBe(false);
  });

  it('serializes/rejects overlapping turns within the same session', async () => {
    const { harness } = setupHarness();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));

    const first = harness.runHarness(
      'u1',
      'turn 1',
      {
        sessionId: 'same-session',
        waitTimeoutSeconds: 0,
        customEnv: {},
      },
      async () => {
        await firstGate;
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 20, containerName: 'c' };
      }
    );
    await new Promise((r) => setImmediate(r));

    await expect(
      harness.runHarness(
        'u1',
        'turn 2',
        {
          sessionId: 'same-session',
          waitTimeoutSeconds: 0,
          customEnv: {},
        },
        async () => ({ exitCode: 0, stdout: 'dup', stderr: '', durationMs: 1, containerName: 'c' })
      )
    ).rejects.toThrow(ConflictException);

    releaseFirst();
    await first;
  });

  it('enforces bounded per-user concurrency cap across sessions', async () => {
    process.env.USER_SANDBOX_MAX_CONCURRENT_EXECUTIONS = '2';
    const { harness } = setupHarness();
    const releases: Array<() => void> = [];

    const startBlocking = (sid: string) =>
      harness.runHarness(
        'u1',
        `task ${sid}`,
        {
          sessionId: sid,
          waitTimeoutSeconds: 0,
          customEnv: {},
        },
        async () => {
          await new Promise<void>((r) => releases.push(r));
          return { exitCode: 0, stdout: sid, stderr: '', durationMs: 10, containerName: 'c' };
        }
      );

    const p1 = startBlocking('s1');
    const p2 = startBlocking('s2');
    await new Promise((r) => setImmediate(r));

    await expect(startBlocking('s3')).rejects.toThrow('并发任务已满');

    releases.forEach((fn) => fn());
    await Promise.all([p1, p2]);
  });
});

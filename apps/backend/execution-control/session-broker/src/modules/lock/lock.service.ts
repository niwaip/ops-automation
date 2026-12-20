import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from './redis.service';
import { v4 as uuidv4 } from 'uuid';

// Lock TTL: 7200 seconds (2 hours)
const LOCK_TTL_SECONDS = 7200;

// Lua script for safe lock release
const SAFE_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
else
    return 0
end
`;

// Lua script for safe lock extension
const SAFE_EXTEND_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('EXPIRE', KEYS[1], ARGV[2])
else
    return 0
end
`;

// Lua script: atomically acquire a per-session lock plus a bounded per-user active slot.
// Returns: 1 = acquired, 0 = per-user concurrency limit reached, -1 = same session already running.
const ACQUIRE_SESSION_SLOT_SCRIPT = `
local sessionKey = KEYS[1]
local activeKey = KEYS[2]
local token = ARGV[1]
local ttlSeconds = tonumber(ARGV[2])
local maxConcurrent = tonumber(ARGV[3])
local nowMs = tonumber(ARGV[4])
local expireMs = nowMs + (ttlSeconds * 1000)

redis.call('ZREMRANGEBYSCORE', activeKey, '-inf', nowMs)
local activeCount = redis.call('ZCARD', activeKey)
if activeCount >= maxConcurrent then
    return 0
end

local locked = redis.call('SET', sessionKey, token, 'EX', ttlSeconds, 'NX')
if not locked then
    return -1
end

redis.call('ZADD', activeKey, expireMs, token)
redis.call('EXPIRE', activeKey, ttlSeconds + 60)
return 1
`;

// Lua script: extend both the per-session lock and its slot lease in the active ZSET.
const EXTEND_SESSION_SLOT_SCRIPT = `
local sessionKey = KEYS[1]
local activeKey = KEYS[2]
local token = ARGV[1]
local ttlSeconds = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local expireMs = nowMs + (ttlSeconds * 1000)

if redis.call('GET', sessionKey) == token then
    redis.call('EXPIRE', sessionKey, ttlSeconds)
    redis.call('ZADD', activeKey, expireMs, token)
    redis.call('EXPIRE', activeKey, ttlSeconds + 60)
    return 1
else
    return 0
end
`;

// Lua script: release the per-session lock (if owned) and remove the slot token from the active ZSET.
const RELEASE_SESSION_SLOT_SCRIPT = `
local sessionKey = KEYS[1]
local activeKey = KEYS[2]
local token = ARGV[1]

local released = 0
if redis.call('GET', sessionKey) == token then
    redis.call('DEL', sessionKey)
    released = 1
end
redis.call('ZREM', activeKey, token)
return released
`;

// Lua script: prune expired leases and return active session count for a user.
const COUNT_ACTIVE_SLOTS_SCRIPT = `
local activeKey = KEYS[1]
local nowMs = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', activeKey, '-inf', nowMs)
return redis.call('ZCARD', activeKey)
`;

export function resolveMaxConcurrentSandboxExecutions(): number {
  const raw = parseInt(process.env.USER_SANDBOX_MAX_CONCURRENT_EXECUTIONS || '3', 10);
  if (!Number.isFinite(raw) || raw < 1) {
    return 3;
  }
  return Math.min(raw, 16);
}

export interface SandboxSessionLockResult {
  success: boolean;
  token: string;
  waitedMs?: number;
  aborted?: boolean;
  conflictReason?: 'session_busy' | 'user_concurrency_limit';
}

export interface LockAcquireResult {
  success: boolean;
  session_id: string;
  lock_key: string;
}

@Injectable()
export class LockService {
  private readonly logger = new Logger(LockService.name);

  constructor(private readonly redisService: RedisService) {}

  /**
   * Acquire profile write lock for a user
   * Key pattern: lock:profile:{user_id}
   * Returns 409 if lock already held by another session
   */
  async acquireProfileLock(userId: string, sessionId?: string): Promise<LockAcquireResult> {
    const lockKey = `lock:profile:${userId}`;
    const sid = sessionId || uuidv4();

    // SET with NX (only if not exists) and EX (expiration)
    const result = await this.redisService.set(lockKey, sid, LOCK_TTL_SECONDS);

    if (result === 'OK') {
      this.logger.log(`Lock acquired: user=${userId}, session=${sid}`);
      return {
        success: true,
        session_id: sid,
        lock_key: lockKey,
      };
    }

    // Lock already held - check who holds it
    const currentHolder = await this.redisService.get(lockKey);
    this.logger.warn(`Lock conflict: user=${userId}, held by session=${currentHolder}`);
    return {
      success: false,
      session_id: sid,
      lock_key: lockKey,
    };
  }

  /**
   * Release profile write lock (safe - only release if owned by this session)
   */
  async releaseProfileLock(userId: string, sessionId: string): Promise<boolean> {
    const lockKey = `lock:profile:${userId}`;

    // Use Lua script for safe release
    const result = await this.redisService.eval(SAFE_RELEASE_SCRIPT, [lockKey], [sessionId]);

    if (result === 1) {
      this.logger.log(`Lock released: user=${userId}, session=${sessionId}`);
      return true;
    }

    this.logger.warn(`Lock not released (not owned): user=${userId}, session=${sessionId}`);
    return false;
  }

  /**
   * Check if profile lock is held by a specific session
   */
  async checkProfileLock(userId: string, sessionId?: string): Promise<string | null> {
    const lockKey = `lock:profile:${userId}`;
    const holder = await this.redisService.get(lockKey);

    if (sessionId && holder === sessionId) {
      return sessionId;
    }

    return holder;
  }

  /**
   * Extend profile lock TTL (safe - only extend if owned by this session)
   */
  async extendProfileLock(userId: string, sessionId: string): Promise<boolean> {
    const lockKey = `lock:profile:${userId}`;

    const result = await this.redisService.eval(
      SAFE_EXTEND_SCRIPT,
      [lockKey],
      [sessionId, String(LOCK_TTL_SECONDS)]
    );

    if (result === 1) {
      this.logger.log(`Lock extended: user=${userId}, session=${sessionId}`);
      return true;
    }

    this.logger.warn(`Lock not extended (not owned): user=${userId}, session=${sessionId}`);
    return false;
  }

  /**
   * Get TTL remaining on a lock
   */
  async getLockTTL(userId: string): Promise<number> {
    const lockKey = `lock:profile:${userId}`;
    return this.redisService.ttl(lockKey);
  }

  /**
   * Acquire a per-session exclusive lock plus a bounded per-user active slot so
   * different sessions (e.g. Web research + WeChat weather) can run in parallel
   * while concurrent turns in the same session remain strictly serialized.
   */
  async acquireSandboxSessionLock(
    userId: string,
    sessionId: string,
    ttlSeconds: number = 420,
    waitTimeoutSeconds: number = 35,
    maxConcurrent: number = resolveMaxConcurrentSandboxExecutions(),
    onWaiting?: (waitedMs: number) => void,
    signal?: AbortSignal
  ): Promise<SandboxSessionLockResult> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const canonicalSessionId = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const sessionKey = `lock:sandbox:session:${canonicalUserId}:${canonicalSessionId}`;
    const activeKey = `lock:sandbox:active:${canonicalUserId}`;
    const token = uuidv4();
    const startTime = Date.now();
    const maxWaitMs = Math.max(0, waitTimeoutSeconds * 1000);
    const pollIntervalMs = 500;
    const boundedMax = Math.max(1, maxConcurrent);
    let hasNotifiedWaiting = false;

    for (;;) {
      if (signal?.aborted) {
        const elapsed = Date.now() - startTime;
        this.logger.log(
          `Sandbox session lock wait aborted for [${canonicalUserId}/${canonicalSessionId}] after ${elapsed}ms`
        );
        return { success: false, token: '', waitedMs: elapsed, aborted: true };
      }

      const code = await this.redisService.eval(
        ACQUIRE_SESSION_SLOT_SCRIPT,
        [sessionKey, activeKey],
        [token, String(ttlSeconds), String(boundedMax), String(Date.now())]
      );

      if (code === 1) {
        if (signal?.aborted) {
          await this.releaseSandboxSessionLock(canonicalUserId, canonicalSessionId, token).catch(() => {});
          return { success: false, token: '', waitedMs: Date.now() - startTime, aborted: true };
        }
        const waitedMs = Date.now() - startTime;
        this.logger.log(
          `Sandbox session lock acquired for [${canonicalUserId}/${canonicalSessionId}], token=${token}, waitedMs=${waitedMs}`
        );
        return { success: true, token, waitedMs };
      }

      const conflictReason: 'session_busy' | 'user_concurrency_limit' =
        code === -1 ? 'session_busy' : 'user_concurrency_limit';
      const elapsed = Date.now() - startTime;
      if (elapsed >= maxWaitMs) {
        this.logger.warn(
          `Sandbox session lock conflict (${conflictReason}) for [${canonicalUserId}/${canonicalSessionId}] after waiting ${elapsed}ms`
        );
        return { success: false, token: '', waitedMs: elapsed, conflictReason };
      }

      if (!hasNotifiedWaiting && onWaiting) {
        hasNotifiedWaiting = true;
        try {
          onWaiting(elapsed);
        } catch {
          // ignore callback error
        }
      }

      const sleepTime = Math.min(pollIntervalMs, maxWaitMs - elapsed);
      await new Promise((resolve) => setTimeout(resolve, sleepTime));
    }
  }

  async extendSandboxSessionLock(
    userId: string,
    sessionId: string,
    token: string,
    ttlSeconds: number
  ): Promise<boolean> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const canonicalSessionId = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const sessionKey = `lock:sandbox:session:${canonicalUserId}:${canonicalSessionId}`;
    const activeKey = `lock:sandbox:active:${canonicalUserId}`;
    return (
      (await this.redisService.eval(
        EXTEND_SESSION_SLOT_SCRIPT,
        [sessionKey, activeKey],
        [token, String(ttlSeconds), String(Date.now())]
      )) === 1
    );
  }

  async releaseSandboxSessionLock(
    userId: string,
    sessionId: string,
    token: string
  ): Promise<boolean> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const canonicalSessionId = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    const sessionKey = `lock:sandbox:session:${canonicalUserId}:${canonicalSessionId}`;
    const activeKey = `lock:sandbox:active:${canonicalUserId}`;
    const released =
      (await this.redisService.eval(
        RELEASE_SESSION_SLOT_SCRIPT,
        [sessionKey, activeKey],
        [token]
      )) === 1;
    if (released) {
      this.logger.log(
        `Sandbox session lock released for [${canonicalUserId}/${canonicalSessionId}]`
      );
    }
    return released;
  }

  async hasActiveSandboxSessions(userId: string): Promise<boolean> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const activeKey = `lock:sandbox:active:${canonicalUserId}`;
    const count = await this.redisService.eval(
      COUNT_ACTIVE_SLOTS_SCRIPT,
      [activeKey],
      [String(Date.now())]
    );
    return count > 0;
  }

  /**
   * Acquire execution lock for user personal sandbox to prevent concurrent overlapping dsh executions.
   * Supports retry spinning with waitTimeoutSeconds and onWaiting callback.
   */
  async acquireSandboxLock(
    userId: string,
    ttlSeconds: number = 180,
    waitTimeoutSeconds: number = 35,
    onWaiting?: (waitedMs: number) => void,
    signal?: AbortSignal
  ): Promise<{ success: boolean; token: string; waitedMs?: number; aborted?: boolean }> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const lockKey = `lock:sandbox:exec:${canonicalUserId}`;
    const token = uuidv4();
    const startTime = Date.now();
    const maxWaitMs = Math.max(0, waitTimeoutSeconds * 1000);
    const pollIntervalMs = 500;
    let hasNotifiedWaiting = false;

    for (;;) {
      if (signal?.aborted) {
        const elapsed = Date.now() - startTime;
        this.logger.log(
          `Sandbox execution lock wait aborted for user [${canonicalUserId}] after ${elapsed}ms`
        );
        return { success: false, token: '', waitedMs: elapsed, aborted: true };
      }

      const result = await this.redisService.set(lockKey, token, ttlSeconds);
      if (result === 'OK') {
        if (signal?.aborted) {
          await this.releaseSandboxLock(canonicalUserId, token).catch(() => {});
          return { success: false, token: '', waitedMs: Date.now() - startTime, aborted: true };
        }
        const waitedMs = Date.now() - startTime;
        this.logger.log(
          `Sandbox execution lock acquired for user [${canonicalUserId}], token=${token}, waitedMs=${waitedMs}`
        );
        return { success: true, token, waitedMs };
      }

      const elapsed = Date.now() - startTime;
      if (elapsed >= maxWaitMs) {
        this.logger.warn(
          `Sandbox execution lock conflict/timeout for user [${canonicalUserId}] after waiting ${elapsed}ms`
        );
        return { success: false, token: '', waitedMs: elapsed };
      }

      if (!hasNotifiedWaiting && onWaiting) {
        hasNotifiedWaiting = true;
        try {
          onWaiting(elapsed);
        } catch {
          // ignore callback error
        }
      }

      const sleepTime = Math.min(pollIntervalMs, maxWaitMs - elapsed);
      await new Promise((resolve) => setTimeout(resolve, sleepTime));
    }
  }

  /**
   * Release sandbox execution lock safely
   */
  async releaseSandboxLock(userId: string, token: string): Promise<boolean> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const lockKey = `lock:sandbox:exec:${canonicalUserId}`;
    const result = await this.redisService.eval(SAFE_RELEASE_SCRIPT, [lockKey], [token]);
    const released = result === 1;
    if (released) {
      this.logger.log(`Sandbox execution lock released for user [${canonicalUserId}]`);
    }
    return released;
  }

  async extendSandboxLock(userId: string, token: string, ttlSeconds: number): Promise<boolean> {
    const key = `lock:sandbox:exec:${userId.trim().toLowerCase()}`;
    return (await this.redisService.eval(SAFE_EXTEND_SCRIPT, [key], [token, String(ttlSeconds)])) === 1;
  }

  /**
   * Forcibly release sandbox execution lock regardless of token (e.g. on task cancellation, stop or timeout)
   */
  async forceReleaseSandboxLock(userId: string): Promise<boolean> {
    const canonicalUserId = (userId || '').trim().toLowerCase();
    const lockKey = `lock:sandbox:exec:${canonicalUserId}`;
    const result = await this.redisService.del(lockKey);
    const released = result > 0;
    if (released) {
      this.logger.log(`Sandbox execution lock forcibly released for user [${canonicalUserId}]`);
    }
    return released;
  }
}

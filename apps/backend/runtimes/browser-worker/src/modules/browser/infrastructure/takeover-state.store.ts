import { Injectable, Logger, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as tls from 'tls';
import { randomUUID } from 'crypto';
import type { TakeoverSessionState } from '../domain/takeover.types';

export interface TakeoverStateStore {
  readonly kind: 'redis' | 'file' | 'memory';
  get(runtimeSessionId: string): Promise<TakeoverSessionState | undefined>;
  set(runtimeSessionId: string, state: TakeoverSessionState): Promise<void>;
  delete(runtimeSessionId: string): Promise<void>;
  /**
   * Atomically transitions state only when `predicate` matches the current stored record.
   * Returns `{ swapped: true, current }` when updated, or `{ swapped: false, current }` when rejected.
   */
  compareAndSwap(
    runtimeSessionId: string,
    predicate: (current: TakeoverSessionState | undefined) => boolean,
    next: (current: TakeoverSessionState | undefined) => TakeoverSessionState
  ): Promise<{ swapped: boolean; current: TakeoverSessionState | undefined }>;
  withLock<T>(runtimeSessionId: string, ttlMs: number, fn: () => Promise<T>): Promise<T>;
}

export class TakeoverLockConflictError extends Error {
  constructor(runtimeSessionId: string) {
    super(`Takeover state transition already in progress for session: ${runtimeSessionId}`);
    this.name = 'TakeoverLockConflictError';
  }
}

export class InMemoryTakeoverStateStore implements TakeoverStateStore {
  readonly kind = 'memory' as const;
  private readonly records = new Map<string, TakeoverSessionState>();
  private readonly locks = new Map<string, string>();

  async get(runtimeSessionId: string): Promise<TakeoverSessionState | undefined> {
    const item = this.records.get(runtimeSessionId);
    return item ? structuredClone(item) : undefined;
  }

  async set(runtimeSessionId: string, state: TakeoverSessionState): Promise<void> {
    this.records.set(runtimeSessionId, structuredClone(state));
  }

  async delete(runtimeSessionId: string): Promise<void> {
    this.records.delete(runtimeSessionId);
  }

  async compareAndSwap(
    runtimeSessionId: string,
    predicate: (current: TakeoverSessionState | undefined) => boolean,
    next: (current: TakeoverSessionState | undefined) => TakeoverSessionState
  ): Promise<{ swapped: boolean; current: TakeoverSessionState | undefined }> {
    const current = await this.get(runtimeSessionId);
    if (!predicate(current)) {
      return { swapped: false, current };
    }
    const updated = next(current);
    await this.set(runtimeSessionId, updated);
    return { swapped: true, current: updated };
  }

  async withLock<T>(runtimeSessionId: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
    if (this.locks.has(runtimeSessionId)) {
      throw new TakeoverLockConflictError(runtimeSessionId);
    }
    const token = randomUUID();
    this.locks.set(runtimeSessionId, token);
    try {
      return await fn();
    } finally {
      if (this.locks.get(runtimeSessionId) === token) {
        this.locks.delete(runtimeSessionId);
      }
    }
  }
}

export class FileTakeoverStateStore implements TakeoverStateStore {
  readonly kind = 'file' as const;
  private readonly locks = new Map<string, string>();

  constructor(private readonly filePath: string) {}

  private loadAll(): Record<string, TakeoverSessionState> {
    if (!fs.existsSync(this.filePath)) {
      return {};
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, TakeoverSessionState>;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private saveAll(records: Record<string, TakeoverSessionState>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(records), 'utf-8');
    fs.renameSync(tmpPath, this.filePath);
  }

  async get(runtimeSessionId: string): Promise<TakeoverSessionState | undefined> {
    const all = this.loadAll();
    return all[runtimeSessionId];
  }

  async set(runtimeSessionId: string, state: TakeoverSessionState): Promise<void> {
    const all = this.loadAll();
    all[runtimeSessionId] = state;
    this.saveAll(all);
  }

  async delete(runtimeSessionId: string): Promise<void> {
    const all = this.loadAll();
    delete all[runtimeSessionId];
    this.saveAll(all);
  }

  async compareAndSwap(
    runtimeSessionId: string,
    predicate: (current: TakeoverSessionState | undefined) => boolean,
    next: (current: TakeoverSessionState | undefined) => TakeoverSessionState
  ): Promise<{ swapped: boolean; current: TakeoverSessionState | undefined }> {
    const all = this.loadAll();
    const current = all[runtimeSessionId];
    if (!predicate(current)) {
      return { swapped: false, current };
    }
    const updated = next(current);
    all[runtimeSessionId] = updated;
    this.saveAll(all);
    return { swapped: true, current: updated };
  }

  async withLock<T>(runtimeSessionId: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
    if (this.locks.has(runtimeSessionId)) {
      throw new TakeoverLockConflictError(runtimeSessionId);
    }
    const token = randomUUID();
    this.locks.set(runtimeSessionId, token);
    try {
      return await fn();
    } finally {
      if (this.locks.get(runtimeSessionId) === token) {
        this.locks.delete(runtimeSessionId);
      }
    }
  }
}

interface RedisEndpoint {
  host: string;
  port: number;
  password?: string;
  db?: number;
  tls?: boolean;
  keyPrefix: string;
}

/**
 * Lightweight zero-dependency Redis RESP2 store supporting persistent JSON records
 * and atomic distributed locking (`SET ... NX PX` + Lua unlock) across replicas.
 */
export class RedisRespTakeoverStateStore implements TakeoverStateStore {
  readonly kind = 'redis' as const;
  private readonly ttlSeconds: number;

  constructor(
    private readonly endpoint: RedisEndpoint,
    ttlSeconds = 86_400
  ) {
    this.ttlSeconds = ttlSeconds;
  }

  private stateKey(runtimeSessionId: string): string {
    return `${this.endpoint.keyPrefix}:state:${runtimeSessionId}`;
  }

  private lockKey(runtimeSessionId: string): string {
    return `${this.endpoint.keyPrefix}:lock:${runtimeSessionId}`;
  }

  async get(runtimeSessionId: string): Promise<TakeoverSessionState | undefined> {
    const raw = await this.exec(['GET', this.stateKey(runtimeSessionId)]);
    if (typeof raw !== 'string' || !raw) {
      return undefined;
    }
    return JSON.parse(raw) as TakeoverSessionState;
  }

  async set(runtimeSessionId: string, state: TakeoverSessionState): Promise<void> {
    await this.exec([
      'SET',
      this.stateKey(runtimeSessionId),
      JSON.stringify(state),
      'EX',
      String(this.ttlSeconds),
    ]);
  }

  async delete(runtimeSessionId: string): Promise<void> {
    await this.exec(['DEL', this.stateKey(runtimeSessionId)]);
  }

  async compareAndSwap(
    runtimeSessionId: string,
    predicate: (current: TakeoverSessionState | undefined) => boolean,
    next: (current: TakeoverSessionState | undefined) => TakeoverSessionState
  ): Promise<{ swapped: boolean; current: TakeoverSessionState | undefined }> {
    return this.withLock(runtimeSessionId, 5_000, async () => {
      const current = await this.get(runtimeSessionId);
      if (!predicate(current)) {
        return { swapped: false, current };
      }
      const updated = next(current);
      await this.set(runtimeSessionId, updated);
      return { swapped: true, current: updated };
    });
  }

  async withLock<T>(runtimeSessionId: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const key = this.lockKey(runtimeSessionId);
    const token = randomUUID();
    const acquired = await this.exec(['SET', key, token, 'NX', 'PX', String(Math.max(500, ttlMs))]);
    if (acquired !== 'OK') {
      throw new TakeoverLockConflictError(runtimeSessionId);
    }
    try {
      return await fn();
    } finally {
      const releaseLua =
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
      await this.exec(['EVAL', releaseLua, '1', key, token]).catch(() => undefined);
    }
  }

  private async exec(command: string[]): Promise<string | number | null> {
    const socket = this.endpoint.tls
      ? tls.connect({ host: this.endpoint.host, port: this.endpoint.port })
      : net.createConnection({ host: this.endpoint.host, port: this.endpoint.port });

    socket.setTimeout(5_000);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.once('timeout', () => reject(new Error('Redis connection timeout')));
    });

    try {
      if (this.endpoint.password) {
        await sendRespCommand(socket, ['AUTH', this.endpoint.password]);
      }
      if (this.endpoint.db && this.endpoint.db > 0) {
        await sendRespCommand(socket, ['SELECT', String(this.endpoint.db)]);
      }
      return await sendRespCommand(socket, command);
    } finally {
      socket.destroy();
    }
  }
}

function encodeResp(args: string[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf-8');
    parts.push(`$${buf.length}\r\n${arg}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf-8');
}

function sendRespCommand(socket: net.Socket, args: string[]): Promise<string | number | null> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);

    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const parsed = tryParseResp(buffer);
      if (!parsed.complete) return;
      cleanup();
      if (parsed.error) {
        reject(parsed.error);
      } else {
        resolve(parsed.value ?? null);
      }
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.write(encodeResp(args));
  });
}

function tryParseResp(buffer: Buffer): {
  complete: boolean;
  value?: string | number | null;
  error?: Error;
} {
  if (buffer.length < 3) return { complete: false };
  const lineEnd = buffer.indexOf('\r\n');
  if (lineEnd === -1) return { complete: false };

  const prefix = String.fromCharCode(buffer[0]!);
  const body = buffer.slice(1, lineEnd).toString('utf-8');

  if (prefix === '+') {
    return { complete: true, value: body };
  }
  if (prefix === '-') {
    return { complete: true, error: new Error(`Redis error: ${body}`) };
  }
  if (prefix === ':') {
    return { complete: true, value: Number(body) };
  }
  if (prefix === '$') {
    const len = Number(body);
    if (len < 0) return { complete: true, value: null };
    const start = lineEnd + 2;
    const end = start + len;
    if (buffer.length < end + 2) return { complete: false };
    return { complete: true, value: buffer.slice(start, end).toString('utf-8') };
  }
  return { complete: true, error: new Error(`Unsupported RESP reply prefix: ${prefix}`) };
}

export function resolveRedisEndpointFromEnv(): RedisEndpoint | null {
  const keyPrefix = process.env.TAKEOVER_REDIS_PREFIX?.trim() || 'ops:browser:takeover';
  const rawUrl = process.env.TAKEOVER_REDIS_URL?.trim() || process.env.REDIS_URL?.trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const dbStr = parsed.pathname.replace('/', '').trim();
      return {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 6379,
        ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
        ...(dbStr && Number.isInteger(Number(dbStr)) ? { db: Number(dbStr) } : {}),
        tls: parsed.protocol === 'rediss:',
        keyPrefix,
      };
    } catch {
      return null;
    }
  }

  const host = process.env.REDIS_HOST?.trim();
  if (!host) return null;
  return {
    host,
    port: Number(process.env.REDIS_PORT || '6379'),
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
    ...(process.env.REDIS_DB ? { db: Number(process.env.REDIS_DB) } : {}),
    keyPrefix,
  };
}

@Injectable()
export class TakeoverStateStoreProvider {
  private readonly logger = new Logger(TakeoverStateStoreProvider.name);
  readonly store: TakeoverStateStore;

  constructor(@Optional() injectedStore?: TakeoverStateStore) {
    if (injectedStore) {
      this.store = injectedStore;
      return;
    }

    const redisEndpoint = resolveRedisEndpointFromEnv();
    if (redisEndpoint) {
      this.store = new RedisRespTakeoverStateStore(redisEndpoint);
      this.logger.log(
        `Takeover state store initialized using Redis (${redisEndpoint.host}:${redisEndpoint.port})`
      );
      return;
    }

    const filePath = process.env.TAKEOVER_STATE_FILE?.trim();
    if (filePath) {
      this.store = new FileTakeoverStateStore(filePath);
      this.logger.warn(
        `Takeover state store falling back to local file (${filePath}); configure REDIS_URL/REDIS_HOST for multi-replica persistence`
      );
      return;
    }

    this.store = new InMemoryTakeoverStateStore();
    if (process.env.NODE_ENV !== 'test') {
      this.logger.warn(
        'Takeover state store using in-memory fallback; configure REDIS_URL/REDIS_HOST for durable persistence across restarts'
      );
    }
  }
}

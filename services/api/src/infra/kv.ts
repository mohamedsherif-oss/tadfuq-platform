import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

/**
 * Short-lived shared state: idempotency records, locks, rate limits and
 * one-time codes. Redis in every real deployment; an in-memory version for
 * unit tests and single-process demos. Nothing here is the system of record:
 * losing it must never lose money or audit history.
 */
export interface KeyValue {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  /** Sets only if absent. True when this call set it. */
  setIfAbsent(key: string, value: string, ttlSec: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Deletes only if the value still matches (safe lock release). */
  delIfEquals(key: string, value: string): Promise<boolean>;
  /** Increments a counter, starting its expiry on first use. Returns the new count. */
  incr(key: string, ttlSec: number): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export class RedisKeyValue implements KeyValue {
  readonly client: Redis;
  constructor(url: string, private readonly prefix = 'tadfuq:') {
    this.client = new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: false });
  }
  private k = (key: string) => this.prefix + key;
  async get(key: string) { return (await this.client.get(this.k(key))) ?? undefined; }
  async set(key: string, value: string, ttlSec: number) { await this.client.set(this.k(key), value, 'EX', ttlSec); }
  async setIfAbsent(key: string, value: string, ttlSec: number) {
    return (await this.client.set(this.k(key), value, 'EX', ttlSec, 'NX')) === 'OK';
  }
  async del(key: string) { await this.client.del(this.k(key)); }
  async delIfEquals(key: string, value: string) {
    const n = await this.client.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, this.k(key), value);
    return n === 1;
  }
  async incr(key: string, ttlSec: number) {
    const n = await this.client.eval(
      "local n = redis.call('incr', KEYS[1]) if n == 1 then redis.call('expire', KEYS[1], ARGV[1]) end return n", 1, this.k(key), ttlSec);
    return Number(n);
  }
  async ping() { try { return (await this.client.ping()) === 'PONG'; } catch { return false; } }
  async close() { await this.client.quit(); }
}

export class MemoryKeyValue implements KeyValue {
  private data = new Map<string, { v: string; exp: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  private live(key: string) {
    const e = this.data.get(key);
    if (e && e.exp <= this.now()) { this.data.delete(key); return undefined; }
    return e;
  }
  async get(key: string) { return this.live(key)?.v; }
  async set(key: string, v: string, ttlSec: number) { this.data.set(key, { v, exp: this.now() + ttlSec * 1000 }); }
  async setIfAbsent(key: string, v: string, ttlSec: number) {
    if (this.live(key)) return false;
    await this.set(key, v, ttlSec); return true;
  }
  async del(key: string) { this.data.delete(key); }
  async delIfEquals(key: string, v: string) {
    if (this.live(key)?.v !== v) return false;
    this.data.delete(key); return true;
  }
  async incr(key: string, ttlSec: number) {
    const e = this.live(key);
    if (!e) { await this.set(key, '1', ttlSec); return 1; }
    e.v = String(Number(e.v) + 1); return Number(e.v);
  }
  async ping() { return true; }
  async close() {}
}

export class LockBusyError extends Error {
  constructor(key: string) { super(`Another operation is already running on ${key}`); }
}

/** Runs fn while holding a lock; refuses (does not wait) if someone else holds it. */
export async function withLock<T>(kv: KeyValue, key: string, ttlSec: number, fn: () => Promise<T>): Promise<T> {
  const token = randomUUID();
  if (!(await kv.setIfAbsent(`lock:${key}`, token, ttlSec))) throw new LockBusyError(key);
  try { return await fn(); } finally { await kv.delIfEquals(`lock:${key}`, token); }
}

/** Fixed-window rate limit. Returns whether the call is allowed and how many remain. */
export async function rateLimit(kv: KeyValue, key: string, max: number, windowSec: number) {
  const n = await kv.incr(`rl:${key}`, windowSec);
  return { allowed: n <= max, remaining: Math.max(0, max - n) };
}

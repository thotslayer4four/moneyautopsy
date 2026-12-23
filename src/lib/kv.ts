import { redis } from "@/lib/redis";

/**
 * The handful of key-value operations discount codes and admin stats need, on Upstash Redis
 * when it's configured and in process memory otherwise (local development). Values are
 * JSON-serialised either way. Memory mode is per-process, like sessions in memory mode.
 */

type MemoryEntry = { value: unknown; expiresAt: number | null };
const globalStore = globalThis as unknown as { __moneyAutopsyKv?: Map<string, MemoryEntry> };
const memory = (globalStore.__moneyAutopsyKv ??= new Map<string, MemoryEntry>());

function memGet(key: string): unknown {
  const entry = memory.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return undefined;
  }
  return entry.value;
}

function memSet(key: string, value: unknown, ttlSeconds?: number) {
  memory.set(key, { value, expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null });
}

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export const kv = {
  async get<T>(key: string): Promise<T | null> {
    if (redis) return (await redis.get<T>(key)) ?? null;
    const value = memGet(key);
    return value === undefined ? null : clone(value as T);
  },

  async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    if (redis) {
      if (ttlSeconds) await redis.set(key, value, { ex: ttlSeconds });
      else await redis.set(key, value);
      return;
    }
    memSet(key, clone(value), ttlSeconds);
  },

  /** Sets the key only if it doesn't exist yet; true when this call set it. */
  async setIfAbsent(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    if (redis) return (await redis.set(key, value, { ex: ttlSeconds, nx: true })) === "OK";
    if (memGet(key) !== undefined) return false;
    memSet(key, clone(value), ttlSeconds);
    return true;
  },

  async del(key: string): Promise<void> {
    if (redis) {
      await redis.del(key);
      return;
    }
    memory.delete(key);
  },

  async incrBy(key: string, by: number, ttlSeconds?: number): Promise<number> {
    if (redis) {
      const next = await redis.incrby(key, by);
      if (ttlSeconds) await redis.expire(key, ttlSeconds);
      return next;
    }
    const next = Number(memGet(key) ?? 0) + by;
    memSet(key, next, ttlSeconds ?? undefined);
    return next;
  },

  async hincrBy(key: string, fields: Record<string, number>, ttlSeconds?: number): Promise<void> {
    const entries = Object.entries(fields).filter(([, by]) => by !== 0);
    if (!entries.length) return;
    if (redis) {
      const pipe = redis.pipeline();
      for (const [field, by] of entries) pipe.hincrby(key, field, by);
      if (ttlSeconds) pipe.expire(key, ttlSeconds);
      await pipe.exec();
      return;
    }
    const hash = { ...((memGet(key) as Record<string, number> | undefined) ?? {}) };
    for (const [field, by] of entries) hash[field] = (hash[field] ?? 0) + by;
    memSet(key, hash, ttlSeconds);
  },

  /** Several hashes at once, in the order asked (an empty object for a missing hash). */
  async hgetAllMany(keys: string[]): Promise<Record<string, number>[]> {
    if (!keys.length) return [];
    if (redis) {
      const pipe = redis.pipeline();
      for (const key of keys) pipe.hgetall(key);
      const results = (await pipe.exec()) as (Record<string, unknown> | null)[];
      return results.map((hash) =>
        Object.fromEntries(Object.entries(hash ?? {}).map(([field, value]) => [field, Number(value) || 0]))
      );
    }
    return keys.map((key) => ({ ...((memGet(key) as Record<string, number> | undefined) ?? {}) }));
  },

  async getMany<T>(keys: string[]): Promise<(T | null)[]> {
    if (!keys.length) return [];
    if (redis) return (await redis.mget<(T | null)[]>(...keys)).map((value) => value ?? null);
    return keys.map((key) => {
      const value = memGet(key);
      return value === undefined ? null : clone(value as T);
    });
  },

  async sadd(key: string, member: string): Promise<void> {
    if (redis) {
      await redis.sadd(key, member);
      return;
    }
    const set = new Set((memGet(key) as string[] | undefined) ?? []);
    set.add(member);
    memSet(key, [...set]);
  },

  async srem(key: string, member: string): Promise<void> {
    if (redis) {
      await redis.srem(key, member);
      return;
    }
    memSet(key, ((memGet(key) as string[] | undefined) ?? []).filter((m) => m !== member));
  },

  async smembers(key: string): Promise<string[]> {
    if (redis) return (await redis.smembers(key)).map(String);
    return [...((memGet(key) as string[] | undefined) ?? [])];
  },

  /** Adds to the front of a list and keeps only its newest `keep` items. */
  async pushCapped(key: string, value: unknown, keep: number): Promise<void> {
    if (redis) {
      const pipe = redis.pipeline();
      pipe.lpush(key, value);
      pipe.ltrim(key, 0, keep - 1);
      await pipe.exec();
      return;
    }
    memSet(key, [clone(value), ...((memGet(key) as unknown[] | undefined) ?? [])].slice(0, keep));
  },

  async list<T>(key: string, count: number): Promise<T[]> {
    if (redis) return redis.lrange<T>(key, 0, count - 1);
    return clone(((memGet(key) as T[] | undefined) ?? []).slice(0, count));
  },
};

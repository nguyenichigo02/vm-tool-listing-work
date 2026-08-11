import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { readPrintifyCooldownState } from "./request-gate";

const CATALOG_BUDGET_LIMIT = 80;
const CATALOG_BUDGET_WINDOW_MS = 60_000;
const DEFAULT_REFRESH_LOCK_TTL_MS = 30_000;
const DEFAULT_COMMERCIAL_LOCK_TTL_MS = 90_000;
const ACCOUNT_LAST_USED_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const RESERVE_BUDGET_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
redis.call("ZREMRANGEBYSCORE", key, 0, now - window)
local count = redis.call("ZCARD", key)
if count >= limit then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  if oldest[2] then
    return {0, tonumber(oldest[2]) + window}
  end
  return {0, now + window}
end
redis.call("ZADD", key, now, member)
redis.call("PEXPIRE", key, window)
return {1, 0}
`;

export interface CatalogRedis {
  set(key: string, value: string, ...args: Array<string | number>): Promise<string | null>;
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
  get(key: string): Promise<string | null>;
  pttl(key: string): Promise<number>;
  disconnect(): void;
}

export interface CatalogLease {
  key: string;
  token: string;
  release(): Promise<void>;
}

export type CatalogBudgetReservation = {
  allowed: boolean;
  retryAt: Date | null;
};

export function catalogRefreshLockKey(blueprintId: number, printProviderId: number): string {
  return `printify:catalog-refresh-lock:${blueprintId}:${printProviderId}:oos`;
}

export function commercialRefreshLockKey(
  printifyShopId: string,
  blueprintId: number,
  printProviderId: number,
): string {
  return `printify:commercial-refresh-lock:${printifyShopId}:${blueprintId}:${printProviderId}`;
}

export function catalogBudgetKey(accountId: string): string {
  return `printify:catalog-budget:${accountId}`;
}

export function catalogAccountLastUsedKey(accountId: string): string {
  return `printify:catalog-last-used:${accountId}`;
}

export async function acquireCatalogRefreshLease(input: {
  blueprintId: number;
  printProviderId: number;
  redis?: CatalogRedis;
  ttlMs?: number;
}): Promise<CatalogLease | null> {
  return acquireLease({
    key: catalogRefreshLockKey(input.blueprintId, input.printProviderId),
    redis: input.redis,
    ttlMs: input.ttlMs ?? DEFAULT_REFRESH_LOCK_TTL_MS,
  });
}

export async function acquireCommercialRefreshLease(input: {
  printifyShopId: string;
  blueprintId: number;
  printProviderId: number;
  redis?: CatalogRedis;
  ttlMs?: number;
}): Promise<CatalogLease | null> {
  return acquireLease({
    key: commercialRefreshLockKey(input.printifyShopId, input.blueprintId, input.printProviderId),
    redis: input.redis,
    ttlMs: input.ttlMs ?? DEFAULT_COMMERCIAL_LOCK_TTL_MS,
  });
}

export async function reserveCatalogBudget(input: {
  accountId: string;
  nowMs?: number;
  redis?: CatalogRedis;
}): Promise<CatalogBudgetReservation> {
  const redis = input.redis ?? createRedisClient();
  try {
    const nowMs = input.nowMs ?? Date.now();
    const result = await redis.eval(
      RESERVE_BUDGET_LUA,
      1,
      catalogBudgetKey(input.accountId),
      String(nowMs),
      String(CATALOG_BUDGET_WINDOW_MS),
      String(CATALOG_BUDGET_LIMIT),
      randomUUID(),
    );
    const values = Array.isArray(result) ? result : [];
    const allowed = Number(values[0]) === 1;
    const retryAtMs = Number(values[1]);
    return {
      allowed,
      retryAt: allowed || !Number.isFinite(retryAtMs) || retryAtMs <= 0 ? null : new Date(retryAtMs),
    };
  } finally {
    if (!input.redis) redis.disconnect();
  }
}

export async function readCatalogAccountLastUsed(
  accountId: string,
  redis?: CatalogRedis,
): Promise<number | null> {
  const client = redis ?? createRedisClient();
  try {
    const value = await client.get(catalogAccountLastUsedKey(accountId));
    if (!value) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  } finally {
    if (!redis) client.disconnect();
  }
}

export async function markCatalogAccountUsed(accountId: string, nowMs = Date.now(), redis?: CatalogRedis) {
  const client = redis ?? createRedisClient();
  try {
    await client.set(
      catalogAccountLastUsedKey(accountId),
      String(nowMs),
      "PX",
      ACCOUNT_LAST_USED_TTL_MS,
    );
  } finally {
    if (!redis) client.disconnect();
  }
}

export async function readCatalogAccountCooldown(
  accountId: string,
  redis?: CatalogRedis,
) {
  return readPrintifyCooldownState(accountId, redis);
}

async function acquireLease(input: {
  key: string;
  redis?: CatalogRedis;
  ttlMs: number;
}): Promise<CatalogLease | null> {
  const redis = input.redis ?? createRedisClient();
  const token = randomUUID();
  try {
    const acquired = await redis.set(input.key, token, "PX", input.ttlMs, "NX");
    if (acquired !== "OK") {
      if (!input.redis) redis.disconnect();
      return null;
    }
    return {
      key: input.key,
      token,
      async release() {
        await redis.eval(RELEASE_LEASE_LUA, 1, input.key, token);
        if (!input.redis) redis.disconnect();
      },
    };
  } catch (error) {
    if (!input.redis) redis.disconnect();
    throw error;
  }
}

function createRedisClient(): CatalogRedis {
  return new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
    lazyConnect: true,
    enableOfflineQueue: true,
    maxRetriesPerRequest: 1,
  }) as unknown as CatalogRedis;
}

import { randomUUID } from "node:crypto";
import Redis from "ioredis";

let redisClient: Redis | null = null;
const memoryLocks = new Map<string, { token: string; expiresAt: number }>();

function getRedis(): Redis | null {
  if (!process.env.REDIS_URL) return null;
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
    });
  }
  return redisClient;
}

export class FulfillmentLockError extends Error {
  constructor(
    public readonly lockKey: string,
    message = "Tác vụ khác đang xử lý cùng store/xưởng này. Vui lòng thử lại sau vài giây.",
  ) {
    super(message);
    this.name = "FulfillmentLockError";
  }
}

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/**
 * Acquire a per-(tenant, target, store) distributed lock to prevent concurrent
 * duplicate pushes to external Google Sheets or Shopify.
 */
export async function withFulfillmentLock<T>(
  lockKey: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const fullKey = `ffm:lock:${lockKey}`;
  const token = randomUUID();
  const redis = getRedis();

  if (redis) {
    const acquired = await redis.set(fullKey, token, "PX", ttlMs, "NX");
    if (acquired !== "OK") {
      throw new FulfillmentLockError(lockKey);
    }
    try {
      return await fn();
    } finally {
      await redis.eval(RELEASE_LUA, 1, fullKey, token).catch(() => {});
    }
  }

  // Fallback in-process lock when REDIS_URL is not configured (local dev/tests)
  const now = Date.now();
  const existing = memoryLocks.get(fullKey);
  if (existing && existing.expiresAt > now) {
    throw new FulfillmentLockError(lockKey);
  }
  memoryLocks.set(fullKey, { token, expiresAt: now + ttlMs });
  try {
    return await fn();
  } finally {
    const cur = memoryLocks.get(fullKey);
    if (cur?.token === token) {
      memoryLocks.delete(fullKey);
    }
  }
}

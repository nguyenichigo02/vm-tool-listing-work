import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const DEFAULT_PRINTIFY_RATE_LIMIT_DELAY_MS = Number(
  process.env.PRINTIFY_RATE_LIMIT_DELAY_MS ?? 60_000,
);

type RedisLike = Pick<Redis, "pttl" | "eval" | "disconnect">;

// Preserve the longest remaining cooldown across concurrent responses.
const EXTEND_COOLDOWN_LUA = `
local delay = tonumber(ARGV[1])
for _, key in ipairs(KEYS) do
  local ttl = redis.call("PTTL", key)
  if ttl ~= -1 and ttl < delay then
    redis.call("SET", key, ARGV[2], "PX", delay)
  end
end
return 1
`;

export interface PrintifyCooldownRedis {
  pttl(key: string): Promise<number>;
  disconnect(): void;
}

export type PrintifyCooldownState = {
  generalTtlMs: number;
  catalogTtlMs: number;
};

type PrintifyCooldownBucket = "general" | "catalog" | "product-publish";
type EndpointCategory = PrintifyCooldownBucket | "upload" | "other";

export class PrintifyCooldownActiveError extends Error {
  public readonly retryAt: Date;
  public readonly merchantAccountId: string;
  public readonly endpoint: string;
  public readonly method: string;

  constructor(input: {
    retryAt: Date;
    merchantAccountId: string;
    endpoint: string;
    method: string;
  }) {
    super("Printify Merchant account cooldown is active.");
    this.name = "PrintifyCooldownActiveError";
    this.retryAt = input.retryAt;
    this.merchantAccountId = input.merchantAccountId;
    this.endpoint = input.endpoint;
    this.method = input.method;
  }
}

export class PrintifyRequestGate {
  private merchantAccountId: string;
  private redis: RedisLike;
  private ownsRedis: boolean;

  constructor(input: { merchantAccountId: string; redis?: RedisLike }) {
    this.merchantAccountId = input.merchantAccountId;
    this.redis = input.redis ?? createRedisClient();
    this.ownsRedis = !input.redis;
  }

  async beforeRequest(input: { endpoint: string; method: string }): Promise<void> {
    try {
      const buckets = cooldownBucketsForEndpoint(input.endpoint);
      for (const bucket of buckets) {
        const ttlMs = await this.redis.pttl(printifyCooldownKey(this.merchantAccountId, bucket));
        if (ttlMs > 0) {
          throw new PrintifyCooldownActiveError({
            retryAt: new Date(Date.now() + ttlMs),
            merchantAccountId: this.merchantAccountId,
            endpoint: input.endpoint,
            method: input.method,
          });
        }
      }
    } catch (error) {
      if (error instanceof PrintifyCooldownActiveError) throw error;
      console.warn("[PrintifyRequestGate] Cooldown check failed; continuing without gate:", {
        merchantAccountId: this.merchantAccountId,
        endpoint: input.endpoint,
        method: input.method,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async afterRateLimit(input: {
    endpoint: string;
    method: string;
    retryAfterMs?: number | null;
  }): Promise<void> {
    const requestedDelay = input.retryAfterMs ??
      retryDelayWithJitter(DEFAULT_PRINTIFY_RATE_LIMIT_DELAY_MS);
    const delayMs = Number.isFinite(requestedDelay)
      ? Math.max(1, Math.ceil(requestedDelay))
      : 60_000;
    const category = endpointCategory(input.endpoint);
    const keys = [
      printifyCooldownKey(this.merchantAccountId, "general"),
    ];
    if (category === "catalog" || category === "product-publish") {
      keys.push(printifyCooldownKey(this.merchantAccountId, category));
    }
    await this.redis.eval(
      EXTEND_COOLDOWN_LUA,
      keys.length,
      ...keys,
      String(delayMs),
      String(Date.now() + delayMs),
    );
  }

  close(): void {
    if (this.ownsRedis) this.redis.disconnect();
  }
}

export async function readPrintifyCooldownState(
  merchantAccountId: string,
  redis?: PrintifyCooldownRedis,
): Promise<PrintifyCooldownState> {
  const client = redis ?? createRedisClient();
  try {
    const [generalTtlMs, catalogTtlMs] = await Promise.all([
      client.pttl(printifyCooldownKey(merchantAccountId, "general")),
      client.pttl(printifyCooldownKey(merchantAccountId, "catalog")),
    ]);
    return {
      generalTtlMs: Math.max(0, generalTtlMs),
      catalogTtlMs: Math.max(0, catalogTtlMs),
    };
  } finally {
    if (!redis) client.disconnect();
  }
}

export function printifyCooldownKey(
  merchantAccountId: string,
  bucket: PrintifyCooldownBucket,
): string {
  return `printify:cooldown:${merchantAccountId}:${bucket}`;
}

export function endpointCategory(endpoint: string): EndpointCategory {
  if (endpoint.includes("/uploads/images.json")) return "upload";
  if (endpoint.startsWith("/catalog/")) return "catalog";
  if (/\/shops\/[^/]+\/products\/[^/]+\/publish\.json$/.test(endpoint)) {
    return "product-publish";
  }
  return "other";
}

function cooldownBucketsForEndpoint(endpoint: string): PrintifyCooldownBucket[] {
  const category = endpointCategory(endpoint);
  if (category === "catalog" || category === "product-publish") {
    return ["general", category];
  }
  return ["general"];
}

function retryDelayWithJitter(baseDelayMs: number): number {
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelayMs * 0.2)));
  return baseDelayMs + jitter;
}

function createRedisClient(): Redis {
  return new Redis(REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: true,
    maxRetriesPerRequest: 1,
  });
}

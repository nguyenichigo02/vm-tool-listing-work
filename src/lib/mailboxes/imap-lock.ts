import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { gmailImapCooldownKey } from "./gmail-cooldown";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const DEFAULT_TTL_MS = Number(process.env.MAILBOX_IMAP_LOCK_TTL_MS ?? 900_000);
const DEFAULT_DEADLINE_MS = Number(process.env.MAILBOX_IMAP_LOCK_DEADLINE_MS ?? 840_000);
const DEFAULT_HEARTBEAT_MS = Number(process.env.MAILBOX_IMAP_LOCK_HEARTBEAT_MS ?? 60_000);
export const MAILBOX_IMAP_RETRY_DELAY_MS = Number(process.env.MAILBOX_IMAP_RETRY_DELAY_MS ?? 5_000);

const ACQUIRE_SCRIPT = `
local cooldownMs = redis.call("PTTL", KEYS[3])
if cooldownMs > 0 then return "cooldown:" .. cooldownMs end
local acquired = redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2], "NX")
if not acquired then return false end
return redis.call("INCR", KEYS[2])
`;
const ASSERT_OWNED_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call("GET", KEYS[2]) ~= ARGV[2] then return 0 end
return 1
`;
const RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call("PEXPIRE", KEYS[1], ARGV[2])
`;
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call("DEL", KEYS[1])
`;

export type MailboxImapRedis = {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
};

export interface MailboxImapLease {
  fencingToken: number;
  assertOwned(): Promise<void>;
  release(): Promise<void>;
}

export class MailboxImapRetryableError extends Error {
  readonly code: string;
  readonly retryAfterMs: number;

  constructor(code: string, retryAfterMs = MAILBOX_IMAP_RETRY_DELAY_MS) {
    super(code);
    this.name = "MailboxImapRetryableError";
    this.code = code;
    this.retryAfterMs = Math.max(1_000, Math.floor(retryAfterMs));
  }
}

export function isMailboxImapRetryableError(error: unknown): boolean {
  const code = error instanceof Error ? error.message : String(error);
  return ["gmail_imap_lock_busy", "gmail_imap_cooldown", "gmail_imap_lock_lost"].includes(code);
}

export function mailboxImapRetryAfterMs(error: unknown): number {
  const candidate = error as { retryAfterMs?: unknown } | null;
  const retryAfterMs = Number(candidate?.retryAfterMs);
  return Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? Math.floor(retryAfterMs)
    : MAILBOX_IMAP_RETRY_DELAY_MS;
}

export async function acquireMailboxImapLock(
  mailboxId: string,
  options: {
    redis?: MailboxImapRedis;
    ttlMs?: number;
    deadlineMs?: number;
    heartbeatMs?: number;
    onLost?: () => void;
  } = {},
): Promise<MailboxImapLease> {
  const redis = options.redis ?? createRedisClient();
  const ownsRedis = !options.redis;
  const lockKey = `gmail-imap:v1:${mailboxId}`;
  const fenceKey = `${lockKey}:fence`;
  const cooldownKey = gmailImapCooldownKey(mailboxId);
  const ownerToken = randomUUID();
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const heartbeatMs =
    options.heartbeatMs ?? Math.min(DEFAULT_HEARTBEAT_MS, Math.max(1_000, Math.floor(ttlMs / 3)));
  const rawFencingToken = await redis.eval(
    ACQUIRE_SCRIPT,
    3,
    lockKey,
    fenceKey,
    cooldownKey,
    ownerToken,
    ttlMs,
  );
  if (typeof rawFencingToken === "string" && rawFencingToken.startsWith("cooldown:")) {
    const retryAfterMs = Number(rawFencingToken.slice("cooldown:".length));
    if (ownsRedis) (redis as Redis).disconnect();
    throw new MailboxImapRetryableError(
      "gmail_imap_cooldown",
      Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : MAILBOX_IMAP_RETRY_DELAY_MS,
    );
  }
  if (rawFencingToken === false || rawFencingToken === null) {
    if (ownsRedis) (redis as Redis).disconnect();
    throw new MailboxImapRetryableError("gmail_imap_lock_busy");
  }

  const fencingToken = Number(rawFencingToken);
  if (!Number.isSafeInteger(fencingToken) || fencingToken <= 0) {
    if (ownsRedis) (redis as Redis).disconnect();
    throw new Error("gmail_imap_lock_invalid_fencing_token");
  }

  let released = false;
  let lost = false;
  let lostNotified = false;
  const notifyLost = () => {
    if (lostNotified) return;
    lostNotified = true;
    options.onLost?.();
  };
  const markLost = () => {
    lost = true;
    notifyLost();
  };
  const heartbeat = setInterval(() => {
    if (released || lost) return;
    void redis
      .eval(RENEW_SCRIPT, 1, lockKey, ownerToken, ttlMs)
      .then((result) => {
        if (!result) markLost();
      })
      .catch(() => markLost());
  }, heartbeatMs);
  const deadline = setTimeout(markLost, deadlineMs);

  return {
    fencingToken,
    async assertOwned() {
      if (released || lost) throw new MailboxImapRetryableError("gmail_imap_lock_lost");
      const owned = await redis.eval(
        ASSERT_OWNED_SCRIPT,
        2,
        lockKey,
        fenceKey,
        ownerToken,
        fencingToken,
      );
      if (!owned) {
        markLost();
        throw new MailboxImapRetryableError("gmail_imap_lock_lost");
      }
    },
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      clearTimeout(deadline);
      try {
        await redis.eval(RELEASE_SCRIPT, 1, lockKey, ownerToken);
      } finally {
        if (ownsRedis) (redis as Redis).disconnect();
      }
    },
  };
}

function createRedisClient(): Redis {
  return new Redis(REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: true,
    maxRetriesPerRequest: 1,
  });
}

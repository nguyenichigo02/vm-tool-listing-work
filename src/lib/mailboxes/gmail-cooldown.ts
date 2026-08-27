import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

function positiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export const GMAIL_IMAP_COOLDOWN_BASE_MS = positiveInteger("GMAIL_IMAP_COOLDOWN_BASE_MS", 60_000);
export const GMAIL_IMAP_COOLDOWN_MAX_MS = positiveInteger(
  "GMAIL_IMAP_COOLDOWN_MAX_MS",
  15 * 60_000,
);
const GMAIL_IMAP_COOLDOWN_ATTEMPTS_TTL_MS = positiveInteger(
  "GMAIL_IMAP_COOLDOWN_ATTEMPTS_TTL_MS",
  GMAIL_IMAP_COOLDOWN_MAX_MS,
);
const GMAIL_IMAP_COOLDOWN_MAX_EXPONENT = 30;

export type MailboxCooldownRedis = {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
};

const RECORDED_COOLDOWN_DELAY_PROPERTY = "gmailImapCooldownDelayMs";

const RECORD_COOLDOWN_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
redis.call("PEXPIRE", KEYS[1], ARGV[3])
local exponent = math.min(count - 1, tonumber(ARGV[4]))
local delay = math.min(tonumber(ARGV[1]) * (2 ^ exponent), tonumber(ARGV[2]))
redis.call("SET", KEYS[2], delay, "PX", delay)
return delay
`;

export function gmailImapCooldownKey(mailboxId: string): string {
  return `gmail-imap:v1:${mailboxId}:cooldown`;
}

export function gmailCooldownDelayMs(
  attempt: number,
  baseMs = GMAIL_IMAP_COOLDOWN_BASE_MS,
  maxMs = GMAIL_IMAP_COOLDOWN_MAX_MS,
): number {
  const normalizedAttempt = Math.max(1, Math.floor(attempt));
  const exponent = Math.min(normalizedAttempt - 1, GMAIL_IMAP_COOLDOWN_MAX_EXPONENT);
  return Math.min(baseMs * 2 ** exponent, maxMs);
}

export function markGmailImapCooldown(error: unknown, delayMs: number): void {
  if (!error || typeof error !== "object") return;
  Object.assign(error, { [RECORDED_COOLDOWN_DELAY_PROPERTY]: delayMs });
}

export function recordedGmailImapCooldown(error: unknown): number | undefined {
  const value = Number(
    (error as { gmailImapCooldownDelayMs?: unknown } | null)?.gmailImapCooldownDelayMs,
  );
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export async function recordGmailImapCooldown(
  mailboxId: string,
  options: {
    redis?: MailboxCooldownRedis;
    baseMs?: number;
    maxMs?: number;
    attemptsTtlMs?: number;
  } = {},
): Promise<number> {
  const redis = options.redis ?? createRedisClient();
  const ownsRedis = !options.redis;
  try {
    const rawDelay = await redis.eval(
      RECORD_COOLDOWN_SCRIPT,
      2,
      `${gmailImapCooldownKey(mailboxId)}-attempts`,
      gmailImapCooldownKey(mailboxId),
      options.baseMs ?? GMAIL_IMAP_COOLDOWN_BASE_MS,
      options.maxMs ?? GMAIL_IMAP_COOLDOWN_MAX_MS,
      options.attemptsTtlMs ?? GMAIL_IMAP_COOLDOWN_ATTEMPTS_TTL_MS,
      GMAIL_IMAP_COOLDOWN_MAX_EXPONENT,
    );
    const delay = Number(rawDelay);
    if (!Number.isSafeInteger(delay) || delay <= 0) {
      throw new Error("gmail_cooldown_record_invalid");
    }
    return delay;
  } finally {
    if (ownsRedis) (redis as Redis).disconnect();
  }
}

function createRedisClient(): Redis {
  return new Redis(REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: true,
    maxRetriesPerRequest: 1,
  });
}

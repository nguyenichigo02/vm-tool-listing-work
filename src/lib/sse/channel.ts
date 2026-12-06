/**
 * SSE Channel — in-memory EventEmitter bridged across PM2 processes via Redis Pub/Sub
 * (with graceful fallback to local in-memory when Redis is unavailable).
 */

import { EventEmitter } from "node:events";
import Redis from "ioredis";

export interface SSEEvent {
  type: string;
  data: unknown;
}

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const CHANNEL_PREFIX = "vm:sse:";

function createRedisClient(): Redis {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    retryStrategy: (times: number) => Math.min(times * 500, 10_000),
  });
  client.on("error", () => {
    // Non-fatal: local EventEmitter still works if Redis is temporarily unreachable
  });
  return client;
}

class SSEChannelManager {
  private emitters = new Map<string, EventEmitter>();
  private subscribedChannels = new Set<string>();
  private instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  private pub: Redis | null = null;
  private sub: Redis | null = null;

  private getPub(): Redis | null {
    if (process.env.NODE_ENV === "test") return null;
    if (!this.pub) {
      this.pub = createRedisClient();
    }
    return this.pub;
  }

  private getSub(): Redis | null {
    if (process.env.NODE_ENV === "test") return null;
    if (!this.sub) {
      const sub = createRedisClient();
      sub.on("message", (redisChannel: string, raw: string) => {
        if (!redisChannel.startsWith(CHANNEL_PREFIX)) return;
        const channelId = redisChannel.slice(CHANNEL_PREFIX.length);
        const emitter = this.emitters.get(channelId);
        if (!emitter) return;
        try {
          const parsed = JSON.parse(raw) as { origin?: string; event?: SSEEvent };
          if (parsed.origin === this.instanceId || !parsed.event) return;
          emitter.emit("message", parsed.event);
        } catch {
          // Ignore malformed pub/sub messages
        }
      });
      this.sub = sub;
    }
    return this.sub;
  }

  getOrCreate(channelId: string): EventEmitter {
    let emitter = this.emitters.get(channelId);
    if (!emitter) {
      emitter = new EventEmitter();
      emitter.setMaxListeners(20);
      this.emitters.set(channelId, emitter);
    }
    const redisChannel = `${CHANNEL_PREFIX}${channelId}`;
    if (!this.subscribedChannels.has(redisChannel)) {
      this.subscribedChannels.add(redisChannel);
      const sub = this.getSub();
      if (sub) {
        void sub.subscribe(redisChannel).catch(() => {
          this.subscribedChannels.delete(redisChannel);
        });
      }
    }
    return emitter;
  }

  emit(channelId: string, event: SSEEvent): void {
    const emitter = this.emitters.get(channelId);
    if (emitter) {
      emitter.emit("message", event);
    }
    const pub = this.getPub();
    if (pub) {
      const payload = JSON.stringify({ origin: this.instanceId, event });
      void pub.publish(`${CHANNEL_PREFIX}${channelId}`, payload).catch(() => {
        // Ignore publish failure when Redis is unavailable
      });
    }
  }

  cleanupIfEmpty(channelId: string): void {
    const emitter = this.emitters.get(channelId);
    if (emitter && emitter.listenerCount("message") === 0) {
      this.emitters.delete(channelId);
      const redisChannel = `${CHANNEL_PREFIX}${channelId}`;
      if (this.subscribedChannels.delete(redisChannel) && this.sub) {
        void this.sub.unsubscribe(redisChannel).catch(() => {});
      }
    }
  }

  remove(channelId: string): void {
    const emitter = this.emitters.get(channelId);
    if (emitter) {
      emitter.removeAllListeners();
      this.emitters.delete(channelId);
    }
    const redisChannel = `${CHANNEL_PREFIX}${channelId}`;
    if (this.subscribedChannels.delete(redisChannel) && this.sub) {
      void this.sub.unsubscribe(redisChannel).catch(() => {});
    }
  }
}

// HMR-safe singleton — survives Turbopack module re-evaluation.
// Same pattern as Prisma in db.ts: globalThis persists across HMR reloads,
// so workers and SSE routes always share the same EventEmitter instances.
const globalForSSE = globalThis as unknown as {
  sseChannels?: SSEChannelManager;
};

export const sseChannels = globalForSSE.sseChannels ?? new SSEChannelManager();

if (process.env.NODE_ENV !== "production") {
  globalForSSE.sseChannels = sseChannels;
}

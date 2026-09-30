import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Redis from "ioredis";
import { PrintifyRequestGate, printifyCooldownKey } from "./request-gate";

test("atomic cooldown retains the longest TTL and isolates accounts", {
  skip: !process.env.REDIS_SERVER_BINARY,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "printify-gate-test-"));
  const socket = join(directory, "redis.sock");
  const server = spawn(process.env.REDIS_SERVER_BINARY!, [
    "--port", "0", "--unixsocket", socket, "--save", "", "--appendonly", "no",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const stopped = new Promise<void>((resolve) => server.once("exit", () => resolve()));
  let redis: Redis | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Redis startup timed out")), 5_000);
      const ready = (data: Buffer) => {
        if (data.toString().toLowerCase().includes("ready to accept connections")) {
          clearTimeout(timer);
          resolve();
        }
      };
      server.stdout.on("data", ready);
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      server.once("exit", () => { clearTimeout(timer); reject(new Error("Redis exited")); });
    });
    redis = new Redis(socket);
    const gate = new PrintifyRequestGate({ merchantAccountId: "account-A", redis });
    const publish = { endpoint: "/shops/1/products/p1/publish.json", method: "POST" };
    await gate.afterRateLimit({ ...publish, retryAfterMs: 60_000 });
    await Promise.all([
      gate.afterRateLimit({ ...publish, retryAfterMs: 1_000 }),
      gate.afterRateLimit({ endpoint: "/catalog/blueprints.json", method: "GET", retryAfterMs: 2_000 }),
    ]);
    assert.ok(await redis.pttl(printifyCooldownKey("account-A", "general")) > 55_000);
    assert.ok(await redis.pttl(printifyCooldownKey("account-A", "product-publish")) > 55_000);
    await gate.afterRateLimit({ ...publish, retryAfterMs: 120_000 });
    assert.ok(await redis.pttl(printifyCooldownKey("account-A", "general")) > 115_000);
    await assert.rejects(gate.beforeRequest({
      endpoint: "/shops/2/products/p2.json", method: "GET",
    }), { name: "PrintifyCooldownActiveError" });
    const otherGate = new PrintifyRequestGate({ merchantAccountId: "account-B", redis });
    await assert.doesNotReject(otherGate.beforeRequest(publish));
  } finally {
    redis?.disconnect();
    server.kill("SIGTERM");
    await stopped;
    await rm(directory, { recursive: true, force: true });
  }
});

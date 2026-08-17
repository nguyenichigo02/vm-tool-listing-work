import { describe, expect, it } from "vitest";
import {
  effectiveResponseStartAt,
  elapsedResponseMs,
  isResponseStartDeferred,
} from "./response-time-policy";

describe("mailbox response start policy", () => {
  it.each([
    ["2026-08-17T15:00:00.000Z", "2026-08-17T15:00:00.000Z"], // Mon 22:00 ICT
    ["2026-08-21T11:00:00.000Z", "2026-08-21T11:00:00.000Z"], // Fri 18:00 ICT
    ["2026-08-21T11:00:01.000Z", "2026-08-24T01:00:00.000Z"], // Fri 18:00:01 ICT
    ["2026-08-22T03:00:00.000Z", "2026-08-24T01:00:00.000Z"], // Sat 10:00 ICT
    ["2026-08-23T08:00:00.000Z", "2026-08-24T01:00:00.000Z"], // Sun 15:00 ICT
  ])("maps %s to %s", (messageAt, expectedStart) => {
    expect(effectiveResponseStartAt(new Date(messageAt)).toISOString()).toBe(expectedStart);
  });

  it("does not defer Monday through Thursday late-night messages", () => {
    expect(isResponseStartDeferred(new Date("2026-08-17T15:00:00.000Z"))).toBe(false);
  });

  it("clamps a reply before a deferred start to zero", () => {
    expect(
      elapsedResponseMs(new Date("2026-08-24T01:00:00.000Z"), new Date("2026-08-23T12:00:00.000Z")),
    ).toBe(BigInt(0));
  });
});

import { describe, expect, it } from "vitest";
import { formatRelativeTime } from "./relative-time";

describe("formatRelativeTime", () => {
  const now = new Date("2026-08-11T12:00:00.000Z");

  it("formats recent reply times with human-friendly relative units", () => {
    expect(formatRelativeTime("2026-08-11T11:59:45.000Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-08-11T11:57:00.000Z", now)).toBe("3 minutes ago");
    expect(formatRelativeTime("2026-08-11T09:00:00.000Z", now)).toBe("3 hours ago");
  });

  it("uses days, weeks, months, and years for older replies", () => {
    expect(formatRelativeTime("2026-08-09T12:00:00.000Z", now)).toBe("2 days ago");
    expect(formatRelativeTime("2026-07-28T12:00:00.000Z", now)).toBe("2 weeks ago");
    expect(formatRelativeTime("2026-06-11T12:00:00.000Z", now)).toBe("2 months ago");
    expect(formatRelativeTime("2024-08-11T12:00:00.000Z", now)).toBe("2 years ago");
  });

  it("returns an empty label for invalid timestamps", () => {
    expect(formatRelativeTime("not-a-date", now)).toBe("");
  });
});

import { describe, expect, it } from "vitest";
import { getLatestVisibleThreadId, preserveExpandedThreadIds } from "./thread-expansion";

const threads = [
  { id: "first", displayType: "customer" },
  { id: "admin", displayType: "app_reply" },
  { id: "latest", displayType: "customer" },
  { id: "note", displayType: "internal" },
];

describe("mailbox thread expansion", () => {
  it("finds the latest visible message without expanding internal notes", () => {
    expect(getLatestVisibleThreadId(threads)).toBe("latest");
  });

  it("keeps a manually expanded message when refreshed thread objects arrive", () => {
    const refreshedThreads = threads.map((thread) => ({ ...thread }));

    expect(preserveExpandedThreadIds(["latest", "first"], refreshedThreads)).toEqual([
      "latest",
      "first",
    ]);
  });

  it("keeps all messages collapsed when that was the user choice", () => {
    expect(preserveExpandedThreadIds([], threads)).toEqual([]);
  });

  it("falls back to the latest message if the expanded message disappears", () => {
    expect(preserveExpandedThreadIds(["first"], threads.slice(1))).toEqual(["latest"]);
  });
});

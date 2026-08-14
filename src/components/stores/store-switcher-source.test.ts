import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sharedSource = readFileSync("src/components/stores/StoreSwitcherPanel.tsx", "utf8");
const pageSources = [
  readFileSync("src/app/(authed)/mockups/MockupsClient.tsx", "utf8"),
  readFileSync("src/app/(authed)/designs/DesignsClient.tsx", "utf8"),
  readFileSync("src/app/(authed)/admin/mailboxes/page.tsx", "utf8"),
];
const mailboxConfigSource = pageSources[2];

describe("shared store picker contract", () => {
  it("renders an interactive search input and filters by store name or domain", () => {
    expect(sharedSource).toMatch(/<input[\s\S]*type="search"[\s\S]*Search stores/);
    expect(sharedSource).toContain("stores.filter");
    expect(sharedSource).toContain("store.name}");
    expect(sharedSource).toContain("store.domain}");
  });

  it("bounds the store list and enables vertical scrolling", () => {
    expect(sharedSource).toMatch(/const storeList[\s\S]*maxHeight:[\s\S]*overflowY:\s*"auto"/);
  });

  it("is consumed by Mockups, Designs, and Mailbox Config", () => {
    for (const source of pageSources) {
      expect(source).toContain('from "@/components/stores/StoreSwitcherPanel"');
      expect(source).toContain("<StoreSwitcherPanel");
    }
    expect(mailboxConfigSource).not.toContain("stores.slice(3, 8)");
  });
});

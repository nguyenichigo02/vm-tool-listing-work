import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox store access contract", () => {
  const pageSource = readFileSync("src/app/(authed)/mailboxes/page.tsx", "utf8");
  const proxySource = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");

  it("lists every non-deleted tenant store regardless of commerce connection health", () => {
    const storeQuery = pageSource.slice(
      pageSource.indexOf("const stores = await prisma.store.findMany"),
      pageSource.indexOf("// Serialize for client component"),
    );

    expect(storeQuery).toContain("tenantId: session.tenantId");
    expect(storeQuery).toContain("deletedAt: null");
    expect(storeQuery).not.toContain('status: "ACTIVE"');
  });

  it("authorizes mailbox reads by tenant and deletion state, not store health", () => {
    const storeGuard = proxySource.slice(
      proxySource.indexOf("async function requireStoreAccess"),
      proxySource.indexOf("async function requireMailbox"),
    );

    expect(storeGuard).toContain("where: { id: storeId, tenantId, deletedAt: null }");
    expect(storeGuard).not.toContain('status: "ACTIVE"');
  });
});

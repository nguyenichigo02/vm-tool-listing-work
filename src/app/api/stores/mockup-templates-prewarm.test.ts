import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createTemplate: vi.fn(),
  enqueueCatalogRefresh: vi.fn(),
  findStore: vi.fn(),
  findTemplate: vi.fn(),
  requireFeature: vi.fn(),
  updateTemplate: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({ requireFeature: mocks.requireFeature }));
vi.mock("@/lib/auth/session", () => ({ validateSession: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    printifyVariantCache: { findMany: vi.fn() },
    store: { findFirst: mocks.findStore },
    storeMockupTemplate: { findFirst: mocks.findTemplate },
  },
}));
vi.mock("@/lib/printify/catalog-queue", () => ({
  enqueueCatalogRefresh: mocks.enqueueCatalogRefresh,
}));
vi.mock("@/lib/stores/store-service", () => ({
  createTemplate: mocks.createTemplate,
  deleteTemplate: vi.fn(),
  loadTemplateDefaultCollections: vi.fn(),
  loadTemplateDefaultTags: vi.fn(),
  updateTemplate: mocks.updateTemplate,
  updateTemplatePlacement: vi.fn(),
}));

import { PATCH } from "./[id]/mockup-templates/[templateId]/route";
import { POST } from "./[id]/mockup-templates/route";

describe("mockup template catalog prewarm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireFeature.mockResolvedValue({
      session: { tenantId: "tenant-1" },
      response: null,
    });
    mocks.findStore.mockResolvedValue({
      id: "store-1",
      printifyShop: { printifyAccountId: "account-1" },
    });
    mocks.findTemplate.mockResolvedValue({
      id: "template-1",
      storeId: "store-1",
      printifyBlueprintId: 12,
      printifyPrintProviderId: 99,
    });
    mocks.createTemplate.mockResolvedValue({ id: "template-1" });
    mocks.updateTemplate.mockResolvedValue({ id: "template-1" });
    mocks.enqueueCatalogRefresh.mockResolvedValue(undefined);
  });

  it("prewarms the selected blueprint and provider after template creation", async () => {
    const response = await POST(
      new Request("http://localhost/api/stores/store-1/mockup-templates", {
        method: "POST",
        body: JSON.stringify({
          name: "V-neck",
          printifyBlueprintId: 3851,
          printifyPrintProviderId: 52,
        }),
      }),
      { params: Promise.resolve({ id: "store-1" }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.enqueueCatalogRefresh).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      blueprintId: 3851,
      printProviderId: 52,
      includeOutOfStock: true,
      preferredAccountId: "account-1",
    });
  });

  it("prewarms only when an update changes the blueprint/provider pair", async () => {
    const changedResponse = await PATCH(
      new Request("http://localhost/api/stores/store-1/mockup-templates/template-1", {
        method: "PATCH",
        body: JSON.stringify({
          printifyBlueprintId: 3851,
          printifyPrintProviderId: 52,
        }),
      }),
      { params: Promise.resolve({ id: "store-1", templateId: "template-1" }) },
    );

    expect(changedResponse.status).toBe(200);
    expect(mocks.enqueueCatalogRefresh).toHaveBeenCalledTimes(1);

    mocks.enqueueCatalogRefresh.mockClear();
    await PATCH(
      new Request("http://localhost/api/stores/store-1/mockup-templates/template-1", {
        method: "PATCH",
        body: JSON.stringify({
          printifyBlueprintId: 12,
          printifyPrintProviderId: 99,
        }),
      }),
      { params: Promise.resolve({ id: "store-1", templateId: "template-1" }) },
    );

    expect(mocks.enqueueCatalogRefresh).not.toHaveBeenCalled();
  });
});

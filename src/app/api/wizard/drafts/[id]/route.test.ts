import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildChecklist as buildChecklistImpl } from "./checklist";

const validVariantLimit = {
  selectedCount: 100,
  limit: 100,
  excessCount: 0,
  exceeded: false,
  enabledVariantIds: Array.from({ length: 100 }, (_, index) => index + 1),
};

function buildChecklist(draft: any) {
  return buildChecklistImpl(draft, { variantLimit: validVariantLimit });
}

const placement = {
  version: "2.1",
  variants: {
    _default: {
      front: {
        xMm: 77.8,
        yMm: 78.2,
        widthMm: 100,
        heightMm: 100,
        rotationDeg: 0,
        lockAspect: true,
        placementMode: "preserve",
        mirrored: false,
      },
    },
  },
};

type ImageInput = {
  colorName: string;
  included: boolean;
  compositeUrl?: string | null;
  sourceUrl?: string | null;
};

function makeImages(images: ImageInput[]) {
  return images;
}

function legacyDraftWithMockups(images: ImageInput[]) {
  return {
    designId: "design_1",
    enabledColorIds: ["blue", "gold"],
    placementOverride: placement,
    store: {
      colors: [
        { id: "blue", name: "Royal Blue" },
        { id: "gold", name: "Gold" },
      ],
      template: {
        defaultPlacement: placement,
      },
    },
    aiContent: {
      title: "Title",
      description: "Description",
      tags: ["tag"],
    },
    design: {
      id: "design_1",
      width: 1000,
      height: 1000,
      dpi: 300,
    },
    draftDesigns: [
      {
        id: "draft-design-legacy",
        designId: "design_1",
        sortOrder: 0,
        aiContent: { title: "Title" },
        design: { id: "design_1", name: "Design 1" },
      },
    ],
    mockupsStale: false,
    mockupJobs: [
      {
        id: "job-legacy",
        draftDesignId: "draft-design-legacy",
        designId: "design_1",
        status: "completed",
        createdAt: "2026-05-24T10:00:00.000Z",
        images,
      },
    ],
  };
}

function multiDesignDraft() {
  return {
    designId: "design_a",
    enabledColorIds: ["blue", "gold"],
    placementOverride: placement,
    store: {
      colors: [
        { id: "blue", name: "Royal Blue" },
        { id: "gold", name: "Gold" },
      ],
      template: {
        defaultPlacement: placement,
      },
    },
    aiContent: {
      title: "Title",
      description: "Description",
      tags: ["tag"],
    },
    design: {
      id: "design_a",
      width: 1000,
      height: 1000,
      dpi: 300,
    },
    draftDesigns: [
      {
        id: "draft-design-a",
        designId: "design_a",
        sortOrder: 0,
        aiContent: { title: "Design A" },
        design: {
          id: "design_a",
          name: "Design A",
          storagePath: "designs/a.png",
          previewPath: null,
        },
      },
      {
        id: "draft-design-b",
        designId: "design_b",
        sortOrder: 1,
        aiContent: { title: "Design B" },
        design: {
          id: "design_b",
          name: "Design B",
          storagePath: "designs/b.png",
          previewPath: null,
        },
      },
    ],
    mockupsStale: false,
  };
}

describe("buildChecklist", () => {
  it("blocks a ready draft when the exact selection exceeds the Printify limit", async () => {
    const checklist = await buildChecklistImpl(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/blue.png",
          },
          {
            colorName: "Gold",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
        ]),
      ),
      {
        variantLimit: {
          selectedCount: 106,
          limit: 100,
          excessCount: 6,
          exceeded: true,
          enabledVariantIds: Array.from({ length: 106 }, (_, index) => index + 1),
        },
      },
    );

    assert.equal(checklist.variantCount, 106);
    assert.equal(checklist.variantExcessCount, 6);
    assert.equal(checklist.variantLimitValid, false);
    assert.equal(checklist.variantLimitCheckAvailable, true);
    assert.equal(checklist.readyToPublish, false);
  });

  it("returns one variant result per listing, including a pair and an independent design", async () => {
    const units = [
      { unitType: "PAIR" as const, unitId: "pair", label: "Get In Loser", selectedCount: 106, limit: 100, excessCount: 6, exceeded: true },
      { unitType: "DESIGN" as const, unitId: "solo", label: "Solo", selectedCount: 82, limit: 100, excessCount: 0, exceeded: false },
    ];
    const checklist = await buildChecklistImpl(legacyDraftWithMockups([]), {
      variantLimit: { ...validVariantLimit, selectedCount: 106, excessCount: 6, exceeded: true, unitResults: units },
    });
    assert.deepEqual(checklist.variantUnits, units);
    assert.ok(checklist.variantSelectionKey);
    assert.equal(checklist.variantLimitValid, false);
  });

  it("keeps the limit check available while commercial cache refreshes", async () => {
    const checklist = await buildChecklistImpl(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/blue.png",
          },
          {
            colorName: "Gold",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
        ]),
      ),
      {
        variantLimit: {
          ...validVariantLimit,
          commercialCacheFresh: false,
        },
      },
    );

    assert.equal(checklist.variantLimitCheckAvailable, true);
    assert.equal(checklist.variantLimitCacheFresh, false);
    assert.equal(checklist.readyToPublish, true);
  });

  it("marks the limit check as refreshing while the catalog snapshot is stale", async () => {
    const checklist = await buildChecklistImpl(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/blue.png",
          },
          {
            colorName: "Gold",
            included: true,
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
        ]),
      ),
      {
        variantLimit: {
          ...validVariantLimit,
          catalogFreshness: "stale",
        },
      },
    );

    assert.equal(checklist.variantLimitCheckAvailable, true);
    assert.equal(checklist.variantLimitCacheFresh, false);
    assert.equal(checklist.readyToPublish, true);
  });

  it("blocks publish when the Printify variant check is unavailable", async () => {
    const checklist = await buildChecklistImpl(legacyDraftWithMockups([]), {
      variantLimit: null,
    });

    assert.equal(checklist.variantCount, null);
    assert.equal(checklist.variantLimitCheckAvailable, false);
    assert.equal(checklist.readyToPublish, false);
  });

  it("counts included mockup images per selected color for the legacy single design", async () => {
    const checklist = await buildChecklist(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            compositeUrl: "https://images-api.printify.com/mockup/blue.png",
            sourceUrl: "https://images-api.printify.com/mockup/blue.png",
          },
          {
            colorName: "Gold",
            included: true,
            compositeUrl: "https://images-api.printify.com/mockup/gold.png",
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
          { colorName: "Gold", included: false },
        ]),
      ),
    );

    assert.equal(checklist.mockupsMatchColors, true);
    assert.equal(checklist.readyToPublish, true);
  });

  it("requires every selected design to have matching mockups", async () => {
    const draft = multiDesignDraft();
    const checklist = await buildChecklist({
      ...draft,
      mockupJobs: [
        {
          id: "job-a",
          draftDesignId: "draft-design-a",
          designId: "design_a",
          status: "completed",
          createdAt: "2026-05-24T10:00:00.000Z",
          images: makeImages([
            {
              colorName: "Royal Blue",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/a-blue.png",
              sourceUrl: "https://images-api.printify.com/mockup/a-blue.png",
            },
            {
              colorName: "Gold",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/a-gold.png",
              sourceUrl: "https://images-api.printify.com/mockup/a-gold.png",
            },
          ]),
        },
        {
          id: "job-b",
          draftDesignId: "draft-design-b",
          designId: "design_b",
          status: "completed",
          createdAt: "2026-05-24T11:00:00.000Z",
          images: makeImages([
            {
              colorName: "Royal Blue",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/b-blue.png",
              sourceUrl: "https://images-api.printify.com/mockup/b-blue.png",
            },
            {
              colorName: "Gold",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/b-gold.png",
              sourceUrl: "https://images-api.printify.com/mockup/b-gold.png",
            },
          ]),
        },
      ],
    });

    assert.equal(checklist.mockupsMatchColors, true);
    assert.equal(checklist.readyToPublish, true);
  });

  it("fails when any selected design is missing one of the selected colors", async () => {
    const draft = multiDesignDraft();
    const checklist = await buildChecklist({
      ...draft,
      mockupJobs: [
        {
          id: "job-a",
          draftDesignId: "draft-design-a",
          designId: "design_a",
          status: "completed",
          createdAt: "2026-05-24T10:00:00.000Z",
          images: makeImages([
            {
              colorName: "Royal Blue",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/a-blue.png",
              sourceUrl: "https://images-api.printify.com/mockup/a-blue.png",
            },
            {
              colorName: "Gold",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/a-gold.png",
              sourceUrl: "https://images-api.printify.com/mockup/a-gold.png",
            },
          ]),
        },
        {
          id: "job-b",
          draftDesignId: "draft-design-b",
          designId: "design_b",
          status: "completed",
          createdAt: "2026-05-24T11:00:00.000Z",
          images: makeImages([
            {
              colorName: "Royal Blue",
              included: true,
              compositeUrl: "https://images-api.printify.com/mockup/b-blue.png",
              sourceUrl: "https://images-api.printify.com/mockup/b-blue.png",
            },
            { colorName: "Gold", included: false },
          ]),
        },
      ],
    });

    assert.equal(checklist.mockupsMatchColors, false);
    assert.equal(checklist.readyToPublish, false);
  });

  it("requires real remote Printify mockups when strict real flag is enabled", async () => {
    const checklist = await buildChecklist(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            compositeUrl: "mockups/local-blue.png",
            sourceUrl: "mockup://solid/front",
          },
          {
            colorName: "Gold",
            included: true,
            compositeUrl: "https://images-api.printify.com/mockup/gold.png",
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
        ]),
      ),
    );

    assert.equal(checklist.mockupsMatchColors, false);
    assert.equal(checklist.readyToPublish, false);
  });

  it("accepts local cached media when the original source is a real Printify URL", async () => {
    const checklist = await buildChecklist(
      legacyDraftWithMockups(
        makeImages([
          {
            colorName: "Royal Blue",
            included: true,
            compositeUrl: "mockups/printify-blue.png",
            sourceUrl: "https://images-api.printify.com/mockup/blue.png",
          },
          {
            colorName: "Gold",
            included: true,
            compositeUrl: "mockups/printify-gold.png",
            sourceUrl: "https://images-api.printify.com/mockup/gold.png",
          },
        ]),
      ),
    );

    assert.equal(checklist.mockupsMatchColors, true);
    assert.equal(checklist.readyToPublish, true);
  });

  it("marks contentComplete when only title is provided (description and tags optional)", async () => {
    // Override aiContent to only have title
    const draft = legacyDraftWithMockups(
      makeImages([
        {
          colorName: "Royal Blue",
          included: true,
          compositeUrl: "https://images-api.printify.com/mockup/blue.png",
          sourceUrl: "https://images-api.printify.com/mockup/blue.png",
        },
        {
          colorName: "Gold",
          included: true,
          compositeUrl: "https://images-api.printify.com/mockup/gold.png",
          sourceUrl: "https://images-api.printify.com/mockup/gold.png",
        },
      ]),
    );
    draft.aiContent = { title: "My Product" } as typeof draft.aiContent;
    const titleOnlyChecklist = await buildChecklist(draft);
    assert.equal(titleOnlyChecklist.contentComplete, true);
    assert.equal(titleOnlyChecklist.readyToPublish, true);
  });
});

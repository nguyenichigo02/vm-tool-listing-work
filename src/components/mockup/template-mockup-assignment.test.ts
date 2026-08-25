import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAssignMockupsToColorsOperations,
  buildAssignMockupToColorOperations,
  buildTemplateColorSelection,
  shouldDeferTemplateMockupAssignment,
} from "./template-mockup-assignment";

const item = (id: string, mockupId: string, appliesToColorIds: string[]) => ({
  id,
  mockupId,
  appliesToColorIds,
});

test("creates a color-specific attachment for a new mockup", () => {
  assert.deepEqual(buildAssignMockupToColorOperations([], "mockup-1", "color-red"), [
    { type: "post", mockupId: "mockup-1", appliesToColorIds: ["color-red"] },
  ]);
});

test("patches an existing mockup attachment when assigning the same mockup to a second color", () => {
  assert.deepEqual(
    buildAssignMockupToColorOperations(
      [item("item-1", "mockup-1", ["color-red"])],
      "mockup-1",
      "color-blue",
    ),
    [{ type: "patch", itemId: "item-1", appliesToColorIds: ["color-red", "color-blue"] }],
  );
});

test("replacing a color mockup removes that color from the old item and attaches the chosen mockup", () => {
  assert.deepEqual(
    buildAssignMockupToColorOperations(
      [
        item("old-item", "mockup-old", ["color-red", "color-blue"]),
        item("new-item", "mockup-new", ["color-green"]),
      ],
      "mockup-new",
      "color-red",
    ),
    [
      { type: "patch", itemId: "old-item", appliesToColorIds: ["color-blue"] },
      { type: "patch", itemId: "new-item", appliesToColorIds: ["color-green", "color-red"] },
    ],
  );
});

test("removing the last color from an old item deletes it instead of patching appliesToColorIds to empty", () => {
  assert.deepEqual(
    buildAssignMockupToColorOperations(
      [item("old-item", "mockup-old", ["color-red"])],
      "mockup-new",
      "color-red",
    ),
    [
      { type: "delete", itemId: "old-item" },
      { type: "post", mockupId: "mockup-new", appliesToColorIds: ["color-red"] },
    ],
  );
});

test("preserves persisted store color ids while adding an unsaved catalog color", () => {
  assert.deepEqual(
    buildTemplateColorSelection({
      selectedColorNames: ["Black", "Heather Autumn"],
      currentColors: [
        {
          id: "template-color-black",
          templateId: "template-1",
          colorId: "store-color-black",
          color: { id: "store-color-black", name: "Black", hex: "#111111" },
        },
      ],
      storeColors: [{ id: "store-color-black", name: "Black", hex: "#000000" }],
      catalogColors: [
        { color: "Black", colorHex: "#000000" },
        { color: "Heather Autumn", colorHex: "#9a4a2a" },
      ],
      templateId: "template-1",
    }),
    [
      {
        id: "template-color-black",
        templateId: "template-1",
        colorId: "store-color-black",
        color: { id: "store-color-black", name: "Black", hex: "#000000" },
      },
      {
        id: "",
        templateId: "template-1",
        colorId: "",
        color: { id: "", name: "Heather Autumn", hex: "#9a4a2a" },
      },
    ],
  );
});

test("defers mockup assignment for new templates and unsaved edit colors only", () => {
  assert.equal(shouldDeferTemplateMockupAssignment("new", "color:black"), true);
  assert.equal(shouldDeferTemplateMockupAssignment("template-1", "color:heather autumn"), true);
  assert.equal(shouldDeferTemplateMockupAssignment("template-1", "store-color-black"), false);
});

test("merges multiple deferred colors into one persisted attachment operation", () => {
  assert.deepEqual(
    buildAssignMockupsToColorsOperations(
      [item("item-1", "mockup-1", ["store-color-black"])],
      [
        { mockupId: "mockup-1", colorId: "store-color-autumn" },
        { mockupId: "mockup-1", colorId: "store-color-orange" },
      ],
    ),
    [
      {
        type: "patch",
        itemId: "item-1",
        appliesToColorIds: ["store-color-black", "store-color-autumn", "store-color-orange"],
      },
    ],
  );
});

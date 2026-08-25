export interface TemplateMockupAssignmentItem {
  id: string;
  mockupId: string;
  appliesToColorIds: string[];
}

export interface TemplateColorSelectionItem {
  id: string;
  templateId: string;
  colorId: string;
  color: {
    id: string;
    name: string;
    hex: string;
  };
}

interface StoreColorIdentity {
  id: string;
  name: string;
  hex: string;
}

interface CatalogColorIdentity {
  color: string;
  colorHex: string;
}

export type TemplateMockupAssignmentOperation =
  | { type: "delete"; itemId: string }
  | { type: "patch"; itemId: string; appliesToColorIds: string[] }
  | { type: "post"; mockupId: string; appliesToColorIds: string[] };

export function buildTemplateColorSelection(input: {
  selectedColorNames: string[];
  currentColors: TemplateColorSelectionItem[];
  storeColors: StoreColorIdentity[];
  catalogColors: CatalogColorIdentity[];
  templateId: string;
}): TemplateColorSelectionItem[] {
  const currentByName = new Map(
    input.currentColors.map((entry) => [normalizeColorName(entry.color.name), entry]),
  );
  const storeByName = new Map(
    input.storeColors.map((color) => [normalizeColorName(color.name), color]),
  );
  const catalogByName = new Map(
    input.catalogColors.map((color) => [normalizeColorName(color.color), color]),
  );

  return input.selectedColorNames.map((name) => {
    const key = normalizeColorName(name);
    const current = currentByName.get(key);
    const storeColor = storeByName.get(key);
    const catalogColor = catalogByName.get(key);
    const colorId = current?.color.id || current?.colorId || storeColor?.id || "";

    return {
      id: current?.id ?? "",
      templateId: current?.templateId ?? input.templateId,
      colorId,
      color: {
        id: colorId,
        name,
        hex: catalogColor?.colorHex || current?.color.hex || storeColor?.hex || "#EEEEEE",
      },
    };
  });
}

export function shouldDeferTemplateMockupAssignment(templateId: string, colorId: string): boolean {
  return templateId === "new" || colorId === "" || colorId.startsWith("color:");
}

export function buildAssignMockupsToColorsOperations(
  items: TemplateMockupAssignmentItem[],
  assignments: Array<{ mockupId: string; colorId: string }>,
): TemplateMockupAssignmentOperation[] {
  const originalByMockupId = new Map(items.map((item) => [item.mockupId, item]));
  const finalColorIdsByMockupId = new Map(
    items.map((item) => [item.mockupId, [...item.appliesToColorIds]]),
  );

  for (const assignment of assignments) {
    for (const [mockupId, colorIds] of finalColorIdsByMockupId) {
      if (mockupId === assignment.mockupId) continue;
      finalColorIdsByMockupId.set(
        mockupId,
        colorIds.filter((colorId) => colorId !== assignment.colorId),
      );
    }

    const chosenColorIds = finalColorIdsByMockupId.get(assignment.mockupId) ?? [];
    if (!chosenColorIds.includes(assignment.colorId)) {
      chosenColorIds.push(assignment.colorId);
    }
    finalColorIdsByMockupId.set(assignment.mockupId, chosenColorIds);
  }

  const operations: TemplateMockupAssignmentOperation[] = [];
  for (const item of items) {
    const nextColorIds = finalColorIdsByMockupId.get(item.mockupId) ?? [];
    if (sameStringArray(item.appliesToColorIds, nextColorIds)) continue;
    if (nextColorIds.length === 0) {
      operations.push({ type: "delete", itemId: item.id });
    } else {
      operations.push({
        type: "patch",
        itemId: item.id,
        appliesToColorIds: nextColorIds,
      });
    }
  }

  for (const [mockupId, colorIds] of finalColorIdsByMockupId) {
    if (originalByMockupId.has(mockupId) || colorIds.length === 0) continue;
    operations.push({ type: "post", mockupId, appliesToColorIds: colorIds });
  }

  return operations;
}

export function buildAssignMockupToColorOperations(
  items: TemplateMockupAssignmentItem[],
  chosenMockupId: string,
  colorId: string,
): TemplateMockupAssignmentOperation[] {
  return buildAssignMockupsToColorsOperations(items, [{ mockupId: chosenMockupId, colorId }]);
}

function normalizeColorName(name: string): string {
  return name.trim().toLowerCase();
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

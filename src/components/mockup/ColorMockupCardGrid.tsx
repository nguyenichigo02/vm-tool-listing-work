"use client";

import { ArrowRight, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useWizardStore } from "@/lib/wizard/use-wizard-store";
import { type CardSource, ColorMockupCard, getCardState } from "./ColorMockupCard";
import { UploadMockupModal, type UploadMockupModalValue } from "./UploadMockupModal";

// --- Types ---

interface ColorInfo { id: string; name: string; hex: string }

interface PickMockupData {
  id: string;
  name: string;
  storagePath: string;
  previewPath: string | null;
  width: number;
  height: number;
  view: string;
  sceneType: string;
  renderMode: string;
  compositeRegionPx: unknown;
}

interface PickData {
  id: string;
  templateMockupItemId?: string;
  mockupId?: string;
  colorId: string;
  isPrimary: boolean;
  sortOrder: number;
  compositeRegionPx: unknown;
  sourceScope?: "TEMPLATE" | "DRAFT";
  mockup?: PickMockupData | null;
  templateMockupItem?: {
    id: string;
    mockupId: string;
    appliesToColorIds: unknown;
    mockup: PickMockupData;
  } | null;
}

interface TemplateMockupItemData {
  id: string;
  templateId: string;
  mockupId: string;
  appliesToColorIds: unknown;
  sortOrder: number;
  isPrimary: boolean;
  mockup: {
    id: string;
    name: string;
    storagePath: string;
    previewPath: string | null;
    width: number;
    height: number;
    view: string;
    sceneType: string;
    renderMode: string;
    compositeRegionPx: unknown;
  };
}

interface DesignPair {
  id: string;
  draftId: string;
  baseName: string;
  lightDraftDesignId: string;
  darkDraftDesignId: string;
}

interface DraftDesignEntry {
  id: string;
  designId: string;
  sortOrder: number;
  design?: { id: string; name?: string | null; previewPath?: string | null } | null;
}

interface MockupImageEntry {
  colorName?: string;
  compositeUrl?: string | null;
  colorId?: string | null;
  draftDesignId?: string;
}

interface GridRow {
  key: string;
  color: ColorInfo;
  mappedDraftDesignId: string;
  mappedDesignName: string;
  mappedDesignId: string;
  mappedMockupName: string;
  source: CardSource | null;
  generatedOutputUrl: string | null;
  isHighlighted: boolean;
  activeInspectDesignName: string;
  designPairBaseName?: string;
}

type SourceWithColor = CardSource & {
  colorId?: string | null;
  colorName?: string | null;
  color?: { name?: string | null } | null;
};

// --- Helpers ---

function pickToCardSource(pick: PickData): SourceWithColor {
  const m = pick.templateMockupItem?.mockup ?? pick.mockup;
  if (!m) {
    throw new Error(`Mockup pick ${pick.id} is missing its mockup data`);
  }
  const region = pick.compositeRegionPx ?? m.compositeRegionPx;
  return {
    id: pick.id,
    colorId: pick.colorId,
    scope: pick.sourceScope ?? (pick.templateMockupItem ? "TEMPLATE" : "DRAFT"),
    label: m.name,
    imageUrl: `/api/files/${m.storagePath}`,
    outputUrl: null,
    imageWidth: m.width,
    imageHeight: m.height,
    compositeRegionPx: region && typeof region === "object"
      ? {
          x: (region as Record<string, number>).x ?? 0,
          y: (region as Record<string, number>).y ?? 0,
          width: (region as Record<string, number>).width ?? 0,
          height: (region as Record<string, number>).height ?? 0,
          rotationDeg: (region as Record<string, number>).rotationDeg ?? 0,
          imageWidth: m.width,
          imageHeight: m.height,
        }
      : null,
  };
}

function findMockupItemForColor(colorId: string, items: TemplateMockupItemData[]): TemplateMockupItemData | null {
  const exact = items.find((item) => {
    const ids = Array.isArray(item.appliesToColorIds) ? item.appliesToColorIds : [];
    return ids.includes(colorId);
  });
  if (exact) return exact;
  const generic = items.find((item) => {
    const ids = Array.isArray(item.appliesToColorIds) ? item.appliesToColorIds : [];
    return ids.length === 0;
  });
  if (generic) return generic;
  return items.find((item) => item.isPrimary) || items[0] || null;
}

// --- Pure logic (exported for tests) ---

export function findSourceForColor(
  colorId: string,
  sources: SourceWithColor[],
  colors?: ColorInfo[],
): SourceWithColor | null {
  const exactSources = sources.filter((s) => s.colorId === colorId);
  const byId = exactSources.find((s) => s.scope === "DRAFT") ?? exactSources[0];
  if (byId) return byId;
  if (!colors) return null;
  const colorName = colors.find((c) => c.id === colorId)?.name;
  if (!colorName) return null;
  return sources.find((s) => s.colorName === colorName || s.color?.name === colorName) ?? null;
}

export interface ReadinessResult {
  readyCount: number;
  totalCount: number;
  allReady: boolean;
}

export function computeReadiness(
  rows: GridRow[],
  generatedByRowKey: Map<string, string | null>,
): ReadinessResult;
/** Backward-compatible signature used by the focused pure-logic tests. */
export function computeReadiness(
  colors: ColorInfo[],
  sourcesByColorId: Map<string, SourceWithColor>,
  generatedByColorId: Map<string, string | null>,
): ReadinessResult;
export function computeReadiness(
  rowsOrColors: GridRow[] | ColorInfo[],
  generatedOrSources: Map<string, string | null> | Map<string, SourceWithColor>,
  generatedByColorId?: Map<string, string | null>,
): ReadinessResult {
  if (generatedByColorId) {
    let readyCount = 0;
    for (const color of rowsOrColors as ColorInfo[]) {
      const source = (generatedOrSources as Map<string, SourceWithColor>).get(color.id);
      const generated = generatedByColorId.get(color.id) ?? null;
      const state = getCardState(source ?? null, generated);
      if (state === "READY" || state === "GENERATED") readyCount++;
    }
    return {
      readyCount,
      totalCount: rowsOrColors.length,
      allReady: readyCount === rowsOrColors.length,
    };
  }

  const rows = rowsOrColors as GridRow[];
  const generatedByRowKey = generatedOrSources as Map<string, string | null>;
  let readyCount = 0;
  for (const row of rows) {
    const gen = generatedByRowKey.get(row.key) ?? null;
    const state = getCardState(row.source, gen);
    const isReady = state === "READY" || state === "GENERATED";
    if (isReady) readyCount++;
  }
  return { readyCount, totalCount: rows.length, allReady: readyCount === rows.length };
}

// --- Component ---

interface ColorMockupCardGridProps {
  draftId: string;
  templateId: string;
  storeId: string;
  selectedColors: ColorInfo[];
  designImageUrl?: string | null;
  mockupImages: MockupImageEntry[];
  onGenerate: () => void;
  isGenerating: boolean;
  generateButtonLabel: string;
  hasRenderedMockups: boolean;
  onNextStep: () => Promise<void>;
  onDeselectColor?: (colorId: string) => void;
  onMockupsStale?: () => void;
  onMockupCoverageChanged?: (colorId: string) => void;
  printAreaMm?: { widthMm: number; heightMm: number } | null;
  // Design pair / mapping props
  activeDraftDesignId?: string | null;
  designPairs?: DesignPair[];
  effectiveColorGroups?: Map<string, string>;
  draftDesigns?: DraftDesignEntry[];
}

export function ColorMockupCardGrid({
  draftId,
  templateId,
  storeId,
  selectedColors,
  designImageUrl,
  mockupImages,
  onGenerate,
  isGenerating,
  generateButtonLabel,
  hasRenderedMockups,
  onNextStep,
  onDeselectColor,
  onMockupsStale,
  onMockupCoverageChanged,
  printAreaMm,
  activeDraftDesignId,
  designPairs,
  effectiveColorGroups,
  draftDesigns,
}: ColorMockupCardGridProps) {
  const [loading, setLoading] = useState(true);
  const [picks, setPicks] = useState<PickData[]>([]);
  const [templateItems, setTemplateItems] = useState<TemplateMockupItemData[]>([]);
  const [uploadColorId, setUploadColorId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);

  // Tự tải lại picks khi wizard store lưu xong (saving: true → false)
  const saving = useWizardStore((s) => s.saving);
  const prevSavingRef = useRef(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [picksRes, itemsRes] = await Promise.all([
        fetch(`/api/wizard/drafts/${draftId}/mockup-library-picks`),
        fetch(`/api/stores/${storeId}/mockup-templates/${templateId}/mockups`),
      ]);
      if (picksRes.ok) {
        const data = await picksRes.json();
        setPicks(data.picks ?? []);
      }
      if (itemsRes.ok) {
        const data = await itemsRes.json();
        setTemplateItems(data.items ?? []);
      }
    } catch {
      toast.error("Không tải được mockup sources");
    } finally {
      setLoading(false);
    }
  }, [draftId, storeId, templateId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Reload picks khi save hoàn tất (saving chuyển true → false)
  useEffect(() => {
    if (prevSavingRef.current && !saving) {
      void loadData();
    }
    prevSavingRef.current = saving;
  }, [saving, loadData]);

  // --- Compute gridRows: stable per-color mapping ---
  const gridRows = useMemo<GridRow[]>(() => {
    const pairs = designPairs ?? [];
    const designs = draftDesigns ?? [];
    const colorGroups = effectiveColorGroups ?? new Map();
    const designById = new Map(designs.map((d) => [d.id, d]));
    const designNameById = new Map(designs.map((d) => [d.id, d.design?.name ?? d.id]));
    const activeDesign =
      designs.find((design) => design.id === activeDraftDesignId) ?? designs[0] ?? null;
    const activePair = pairs.find(
      (pair) =>
        pair.lightDraftDesignId === activeDesign?.id ||
        pair.darkDraftDesignId === activeDesign?.id,
    );
    const activeIndependentDesign = activeDesign && !activePair ? activeDesign : null;

    if (activePair) {
      return selectedColors.map((color) => {
        const colorGroup = colorGroups.get(color.id) ?? "dark";
        const mappedDraftDesignId =
          colorGroup === "light"
            ? activePair.lightDraftDesignId
            : activePair.darkDraftDesignId;
        const mappedDesign = designById.get(mappedDraftDesignId);
        const mappedDesignName = designNameById.get(mappedDraftDesignId) ?? mappedDraftDesignId;
        const mappedDesignId = mappedDesign?.designId ?? "";
        const mockupItem = findMockupItemForColor(color.id, templateItems);
        const pickSource = picks
          .filter((pick) => pick.colorId === color.id)
          .map(pickToCardSource);

        return {
          key: `${activePair.id}_${color.id}`,
          color,
          mappedDraftDesignId,
          mappedDesignName,
          mappedDesignId,
          mappedMockupName: pickSource[0]?.label ?? mockupItem?.mockup.name ?? "",
          source: findSourceForColor(color.id, pickSource, selectedColors),
          generatedOutputUrl: null,
          isHighlighted: !activeDraftDesignId || mappedDraftDesignId === activeDraftDesignId,
          activeInspectDesignName: activeDesign?.design?.name ?? "",
          designPairBaseName: activePair.baseName,
        };
      });
    }

    if (!activeIndependentDesign) return [];

    const mappedDraftDesignId = activeIndependentDesign.id;
    const mappedDesignName = designNameById.get(mappedDraftDesignId) ?? "";
    const mappedDesignId = activeIndependentDesign.designId;

    return selectedColors.map((color) => {
      const mockupItem = findMockupItemForColor(color.id, templateItems);
      const pickSource = picks
        .filter((p) => p.colorId === color.id)
        .map(pickToCardSource);
      const source = findSourceForColor(color.id, pickSource, selectedColors);
      const mappedMockupName = pickSource[0]?.label ?? mockupItem?.mockup.name ?? "";

      return {
        key: `${mappedDraftDesignId}_${color.id}`,
        color,
        mappedDraftDesignId,
        mappedDesignName,
        mappedDesignId,
        mappedMockupName,
        source,
        generatedOutputUrl: null,
        isHighlighted: true,
        activeInspectDesignName: activeIndependentDesign.design?.name ?? "",
      };
    });
  }, [selectedColors, designPairs, draftDesigns, effectiveColorGroups, picks, templateItems, activeDraftDesignId]);

  // --- Fill generatedOutputUrl by matching draftDesignId + color ---
  const gridRowsWithOutput = useMemo(() => {
    return gridRows.map((row) => {
      const img = mockupImages.find(
        (m) =>
          m.draftDesignId === row.mappedDraftDesignId &&
          (m.colorId === row.color.id || m.colorName?.toLowerCase() === row.color.name.toLowerCase()),
      );
      return { ...row, generatedOutputUrl: img?.compositeUrl ?? null };
    });
  }, [gridRows, mockupImages]);

  // --- Readiness ---
  const generatedByRowKey = useMemo(() => {
    return new Map(gridRowsWithOutput.map((r) => [r.key, r.generatedOutputUrl]));
  }, [gridRowsWithOutput]);

  const readiness = useMemo(
    () => computeReadiness(gridRowsWithOutput, generatedByRowKey),
    [gridRowsWithOutput, generatedByRowKey],
  );

  // --- Actions ---
  type DraftMockupAssignment = {
    mockupId: string;
    colorId: string;
    compositeRegionPx?: unknown;
    isPrimary?: boolean;
    sortOrder?: number;
  };

  const savePickSelection = useCallback(async (options: {
    templateMockupItemIds?: string[];
    draftMockupAssignments?: DraftMockupAssignment[];
    placementsByPickId?: Record<string, unknown>;
  } = {}) => {
    const uniqueIds = options.templateMockupItemIds
      ? [...new Set(options.templateMockupItemIds)]
      : undefined;
    if (
      uniqueIds !== undefined &&
      uniqueIds.length === 0 &&
      (options.draftMockupAssignments?.length ?? 0) === 0 &&
      !options.placementsByPickId
    ) {
      return;
    }
    const response = await fetch(`/api/wizard/drafts/${draftId}/mockup-library-picks`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(uniqueIds !== undefined ? { templateMockupItemIds: uniqueIds } : {}),
        ...(options.draftMockupAssignments !== undefined
          ? { draftMockupAssignments: options.draftMockupAssignments }
          : {}),
        ...(options.placementsByPickId ? { placementsByPickId: options.placementsByPickId } : {}),
      }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error || "Không lưu được mockup đã chọn");
    }
  }, [draftId]);

  async function handleUploadSave(value: UploadMockupModalValue) {
    if (value.file) {
      const form = new FormData();
      form.set("file", value.file);
      form.set("storeId", storeId);
      form.set("name", value.file.name.replace(/\.[^.]+$/, ""));
      form.set("view", "front");
      form.set("sceneType", "flat_lay");
      form.set("renderMode", "COMPOSITE");
      if (value.compositeRegionPx) form.set("compositeRegionPx", JSON.stringify(value.compositeRegionPx));

      const uploadRes = await fetch("/api/mockups", { method: "POST", body: form });
      if (!uploadRes.ok) throw new Error((await uploadRes.json().catch(() => ({}))).error || "Upload thất bại");
      const uploaded = await uploadRes.json();

      // The uploaded asset is intentionally assigned to this draft only.
      // Never call the template attachment endpoint from the listing flow.
      const currentTemplateIds = picks
        .map((pick) => pick.templateMockupItemId)
        .filter((id): id is string => Boolean(id));
      const currentDraftAssignments = picks
        .filter((pick) => pick.mockupId)
        .map((pick) => ({
          mockupId: pick.mockupId as string,
          colorId: pick.colorId,
          compositeRegionPx: pick.compositeRegionPx,
          isPrimary: pick.isPrimary,
          sortOrder: pick.sortOrder,
        }));
      // The modal uploads one front mockup at a time. Replace an older
      // listing-only assignment for that color instead of leaving two
      // competing sources in the draft.
      const nextDraftAssignments = value.colorId
        ? currentDraftAssignments.filter((assignment) => assignment.colorId !== value.colorId)
        : currentDraftAssignments;
      await savePickSelection({
        templateMockupItemIds: currentTemplateIds,
        draftMockupAssignments: value.colorId
          ? [
              ...nextDraftAssignments,
              {
                mockupId: uploaded.id,
                colorId: value.colorId,
                compositeRegionPx: value.compositeRegionPx,
                isPrimary: true,
                sortOrder: 0,
              },
            ]
          : nextDraftAssignments,
      });
      if (value.colorId) onMockupCoverageChanged?.(value.colorId);
      toast.success("Đã upload mockup cho listing này");
    }
    setUploadOpen(false);
    setUploadColorId(null);
    await loadData();
    onMockupsStale?.();
  }

  const handleSaveTemplatePlacement = useCallback(
    async (sourceId: string, region: { x: number; y: number; width: number; height: number; rotationDeg: number; imageWidth: number; imageHeight: number }) => {
      await savePickSelection({ placementsByPickId: { [sourceId]: region } });
      await loadData();
      onMockupsStale?.();
    },
    [loadData, onMockupsStale, savePickSelection],
  );

  // Design preview URL for the mapped design per row
  const designPreviewUrlsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of draftDesigns ?? []) {
      if (d.design?.previewPath) map.set(d.designId, `/api/files/${d.design.previewPath}`);
    }
    return map;
  }, [draftDesigns]);

  if (loading) {
    return (
      <div className="card" style={{ padding: 32, textAlign: "center", opacity: 0.5 }}>
        <Loader2 size={20} className="animate-spin" style={{ margin: "0 auto" }} />
      </div>
    );
  }

  return (
    <div data-listing-mockup-cards="true">
      <div className="flex items-center justify-between" style={{ marginBottom: 16 }}>
        <div>
          <h3 style={{ margin: 0, fontWeight: 700, fontSize: "1rem" }}>Mockup & Vị trí design</h3>
          <p style={{ margin: "2px 0 0", fontSize: "0.78rem", opacity: 0.55 }}>
            {readiness.readyCount}/{readiness.totalCount} màu sẵn sàng
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={`btn ${hasRenderedMockups ? "btn-secondary" : "btn-primary"}`}
            onClick={onGenerate}
            disabled={isGenerating || !readiness.allReady}
            style={(!readiness.allReady || isGenerating) ? { opacity: 0.5, cursor: "not-allowed" } : {}}
          >
            {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {generateButtonLabel}
          </button>
          {hasRenderedMockups && (
            <button type="button" className="btn btn-primary" onClick={onNextStep} disabled={isGenerating}
              style={isGenerating ? { opacity: 0.5, cursor: "not-allowed" } : {}}>
              Tiếp theo <ArrowRight size={14} />
            </button>
          )}
        </div>
      </div>

      <div style={{ display: "grid", gap: 12 }}>
        {gridRowsWithOutput.map((row) => (
          <ColorMockupCard
            key={row.key}
            color={row.color}
            source={row.source}
            generatedOutputUrl={row.generatedOutputUrl}
            designImageUrl={designPreviewUrlsById.get(row.mappedDesignId) ?? designImageUrl}
            draftId={draftId}
            onUploadClick={() => { setUploadColorId(row.color.id); setUploadOpen(true); }}
            onPlacementSaved={async () => { await loadData(); onMockupsStale?.(); }}
            onDeselectColor={onDeselectColor ? () => onDeselectColor(row.color.id) : undefined}
            onSaveTemplatePlacement={handleSaveTemplatePlacement}
            printAreaMm={printAreaMm}
            mappedDesignName={row.mappedDesignName}
            mappedMockupName={row.mappedMockupName}
            isHighlightedByActiveDesign={row.isHighlighted}
          />
        ))}
      </div>

      {uploadOpen && (
        <UploadMockupModal
          open={uploadOpen}
          scope="DRAFT"
          draftId={draftId}
          onClose={() => { setUploadOpen(false); setUploadColorId(null); }}
          onSave={handleUploadSave}
          templates={[]}
          lockedTemplateId={templateId}
          lockedColorId={uploadColorId}
          draftColor={selectedColors.find((color) => color.id === uploadColorId) ?? null}
          designImageUrl={designImageUrl}
          printAreaMm={printAreaMm}
        />
      )}
    </div>
  );
}

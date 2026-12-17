"use client";

import {
  AlertTriangle,
  Ban,
  Check,
  CheckCircle2,
  CheckSquare,
  Edit3,
  ExternalLink,
  KeyRound,
  Layers,
  Loader2,
  Palette,
  RefreshCw,
  Rocket,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  TrendingUp,
  Upload,
  Wand2,
  X,
  Zap,
  ZoomIn,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { AutoQueueGates, BatchColorMode, ColorTone } from "@/lib/auto-queue/preflight";
import { computeMaxColorsForSizes } from "@/lib/auto-queue/preflight";
import { getMockupFrameTopDropRatio } from "@/lib/mockup/top-drop";

interface StoreSummary {
  id: string;
  name: string;
  shopifyDomain: string;
  defaultPriceUsd: number;
}

interface StoreColorItem {
  id: string;
  name: string;
  hex: string;
  tone: ColorTone;
}

interface TemplateSummary {
  id: string;
  name: string;
  isDefault: boolean;
  enabledSizes: string[];
  colors?: StoreColorItem[];
}

interface AutoQueueConfigDto {
  id: string;
  storeId: string;
  sheetName: string;
  sheetUrl: string | null;
  larkWikiToken: string | null;
  larkTableId: string | null;
  publishMode: "draft_batch" | "auto_active_gated";
  defaultTemplateId: string | null;
  blockPrintifyMockups: boolean;
  autoTrimWhitespace: boolean;
  minDpi: number;
  minMarginUsd: number;
  trademarkBlacklist: string[];
  lastSyncedAt: string | null;
}

interface QueueItemDto {
  id: string;
  storeId: string;
  designId: string;
  templateId: string | null;
  wizardDraftId: string | null;
  publishedListingId: string | null;
  publishState?: "NONE" | "IN_WIZARD" | "PUBLISHED";
  publishedAt?: string | null;
  sheetRowKey: string;
  status: "READY_DRAFT" | "FLAGGED" | "BLOCKED" | "APPROVED" | "REJECTED";
  title: string;
  descriptionHtml: string;
  tags: string[];
  collections: string[];
  altText: string;
  aiGenerated: boolean;
  selectedColors: string[];
  retailPriceUsd: number;
  costPriceUsd: number;
  autoTrimmed: boolean;
  blockPrintifyMockups: boolean;
  flowType: "STANDARD" | "AI_UPSCALE";
  sheetNote: string | null;
  scaleMetadata: {
    originalWidth: number;
    originalHeight: number;
    targetWidth: number;
    targetHeight: number;
    targetDpi: number;
    engine: string;
    summary: string;
  } | null;
  gates: AutoQueueGates & {
    ignoredWarning?: boolean;
    returnedReason?: string;
  };
  issueType: string | null;
  flaggedKeyword: string | null;
  issueMessage: string | null;
  design: {
    id: string;
    name: string;
    previewPath: string | null;
    storagePath: string;
    width: number;
    height: number;
    dpi: number | null;
  };
  darkDesign?: {
    id: string;
    name: string;
    previewPath: string | null;
    storagePath: string;
    width: number;
    height: number;
    dpi: number | null;
  } | null;
}

interface WinnerDto {
  listingId: string;
  title: string;
  designId: string;
  darkDesignId?: string | null;
  designPairStatus?: "both" | "light_only" | "dark_only" | "none";
  templateId: string | null;
  printifyProductId: string | null;
  shopifyProductId?: string | null;
  priceUsd: number;
  createdAt?: string;
  existingTemplateIds: string[];
  existingTemplates?: Array<{ id: string; name: string; onShopify: boolean }>;
  availableTemplates: Array<{ id: string; name: string }>;
  totalTemplatesCount?: number;
  shopifyVerified?: boolean;
  canClone?: boolean;
  sales30dUnits?: number;
  sales30dOrders?: number;
}

interface ShopifyCatalogMetaDto {
  ok: boolean;
  totalProductsChecked: number;
  checkedAt: string;
  error: string | null;
}

interface Sales30dMetaDto {
  ok: boolean;
  source: "shopify" | "db" | "none";
  days: number;
  totalOrdersChecked: number;
  checkedAt: string;
  error: string | null;
}

interface MockupOverlayEntry {
  url: string;
  width: number;
  height: number;
  region: {
    x: number;
    y: number;
    width: number;
    height: number;
    imageWidth?: number;
    imageHeight?: number;
  } | null;
}

interface StoreQuotaDto {
  applies: boolean;
  checkFailed: boolean;
  totalVariants: number | null;
  budget: number;
  needed: number;
  used: number;
  remaining: number;
  resetAt: string | null;
  decision: "NOW" | "SCHEDULE" | "TOO_LARGE";
  scheduledFor: string | null;
}

interface AutoQueuePayload {
  stores: StoreSummary[];
  activeStoreId: string | null;
  config: AutoQueueConfigDto | null;
  items: QueueItemDto[];
  storeColors: StoreColorItem[];
  allStoreColors?: StoreColorItem[];
  mockupByColor?: Record<string, MockupOverlayEntry>;
  mockupByTemplate?: Record<string, Record<string, MockupOverlayEntry>>;
  templates: TemplateSummary[];
  winners: WinnerDto[];
  storeQuota?: StoreQuotaDto | null;
  shopifyCatalogMeta?: ShopifyCatalogMetaDto | null;
  sales30dMeta?: Sales30dMetaDto | null;
}

function formatQuotaResetLabel(iso: string): string {
  const target = new Date(iso);
  if (!Number.isFinite(target.getTime())) return "";
  const timeStr = target.toLocaleTimeString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateStr = target.toLocaleDateString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
  });
  const diffMs = target.getTime() - Date.now();
  if (diffMs <= 0) return `Reset ${timeStr} ${dateStr}`;
  const totalMins = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  const countdown = hours > 0 ? `${hours}g${mins > 0 ? ` ${mins}p` : ""}` : `${mins}p`;
  return `Reset ${timeStr} ${dateStr} (còn ${countdown})`;
}

function normalizeWinnerMatchKey(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(
      /\b(?:comfort\s*colors(?:\s*1717)?(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|v[\s-]*neck(?:\s*(?:t[\s-]?shirt|tee|shirt))?|(?:women'?s?|ladies'?|lady)\s*(?:t[\s-]?shirt|tee|shirt)|long\s*sleeve(?:\s*(?:t[\s-]?shirt|tee|shirt))?|crewneck\s*sweatshirt|sweatshirt|crewneck|hoodie|tank\s*top|unisex\s*(?:graphic\s*)?(?:t[\s-]?shirt|tee|shirt)|graphic\s*(?:t[\s-]?shirt|tee)|t[\s-]?shirt|tee|shirt)\b/gi,
      " ",
    )
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export default function AutoQueueClient() {
  const [data, setData] = useState<AutoQueuePayload | null>(null);
  const [storeId, setStoreId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [activeTab, setActiveTab] = useState<"review" | "published" | "winners">("review");
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [lastClickedItemId, setLastClickedItemId] = useState<string | null>(null);
  const [lightboxItem, setLightboxItem] = useState<QueueItemDto | null>(null);

  // Modals
  const [editingItem, setEditingItem] = useState<QueueItemDto | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescHtml, setEditDescHtml] = useState("");
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editTagInput, setEditTagInput] = useState("");
  const [editCollections, setEditCollections] = useState<string[]>([]);
  const [editColInput, setEditColInput] = useState("");
  const [editAltText, setEditAltText] = useState("");
  const [editPrice, setEditPrice] = useState("32.99");
  const [editColors, setEditColors] = useState<string[]>([]);
  const [toneFilter, setToneFilter] = useState<"all" | "light" | "dark">("all");

  const [batchColorOpen, setBatchColorOpen] = useState(false);
  const [batchColorMode, setBatchColorMode] = useState<BatchColorMode>("replace");
  const [batchPickedColors, setBatchPickedColors] = useState<string[]>([]);
  const [larkTableInput, setLarkTableInput] = useState("");
  const [aiDriveUrlInput, setAiDriveUrlInput] = useState("");
  const [larkTables, setLarkTables] = useState<Array<{ tableId: string; name: string }>>([]);

  // Lark / Trello credentials modal (shared across all stores of tenant)
  const [credsOpen, setCredsOpen] = useState(false);
  const [credsSaving, setCredsSaving] = useState(false);
  const [credsStatus, setCredsStatus] = useState<{
    larkAppId: string | null;
    hasLarkAppSecret: boolean;
    hasTrelloApiKey: boolean;
    hasTrelloToken: boolean;
    isLarkConfigured: boolean;
    isTrelloConfigured: boolean;
  } | null>(null);
  const [larkAppIdInput, setLarkAppIdInput] = useState("");
  const [larkAppSecretInput, setLarkAppSecretInput] = useState("");
  const [trelloApiKeyInput, setTrelloApiKeyInput] = useState("");
  const [trelloTokenInput, setTrelloTokenInput] = useState("");

  // Winner / Catalog expansion selection & search
  const [winnerPicks, setWinnerPicks] = useState<Record<string, string[]>>({});
  // Per-listing, per-template color picks when expanding catalogs
  const [winnerColorPicks, setWinnerColorPicks] = useState<
    Record<string, Record<string, string[]>>
  >({});
  const [catalogSearch, setCatalogSearch] = useState("");
  const [queueSortOrder, setQueueSortOrder] = useState<"sheet" | "newest">("sheet");
  const [catalogFilter, setCatalogFilter] = useState<"hot30d" | "missing" | "single" | "all">(
    "missing",
  );
  const [hotSaleMin, setHotSaleMin] = useState(15);
  const [catalogMissingTplFilter, setCatalogMissingTplFilter] = useState<string>("ALL");
  const [winnerPasteOpen, setWinnerPasteOpen] = useState(false);
  const [winnerPasteText, setWinnerPasteText] = useState("");
  const [selectedWinnerIds, setSelectedWinnerIds] = useState<Set<string>>(new Set());
  const [bulkTargetTplIds, setBulkTargetTplIds] = useState<string[]>([]);
  const [bulkCloningProgress, setBulkCloningProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [catalogPage, setCatalogPage] = useState(1);
  const [reviewTemplateFilter, setReviewTemplateFilter] = useState<string>("ALL");
  const [refreshingLive, setRefreshingLive] = useState(false);
  const [uploadingCatalogDesignId, setUploadingCatalogDesignId] = useState<string | null>(null);
  // Per-card active preview shirt color (defaults to item.selectedColors[0])
  const [previewColorByItemId, setPreviewColorByItemId] = useState<Record<string, string>>({});
  const [lastSyncErrors, setLastSyncErrors] = useState<string[]>([]);
  const [seoProgress, setSeoProgress] = useState<{ done: number; total: number } | null>(null);

  const patchItemsInState = useCallback((updatedList: QueueItemDto[]) => {
    if (updatedList.length === 0) return;
    const byId = new Map(updatedList.map((u) => [u.id, u]));
    setData((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((it) => byId.get(it.id) ?? it),
          }
        : prev,
    );
  }, []);

  const removeItemsFromState = useCallback((ids: string[]) => {
    const idSet = new Set(ids);
    setData((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.filter((it) => !idSet.has(it.id)),
          }
        : prev,
    );
  }, []);

  const fetchAbortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef(0);
  const activeStoreIdRef = useRef<string | null>(null);

  const fetchQueue = useCallback(
    async (
      targetStoreId?: string,
      opts?: { silent?: boolean; refreshQuota?: boolean; refreshCatalog?: boolean },
    ) => {
      fetchAbortRef.current?.abort();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      const seq = ++fetchSeqRef.current;

      if (!opts?.silent) setLoading(true);
      try {
        const params = new URLSearchParams();
        if (targetStoreId) params.set("storeId", targetStoreId);
        if (opts?.refreshQuota) params.set("refreshQuota", "1");
        if (opts?.refreshCatalog) params.set("refreshCatalog", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const res = await fetch(`/api/auto-queue${qs}`, {
          cache: "no-store",
          signal: controller.signal,
        });
      if (!res.ok) throw new Error("Không tải được dữ liệu Auto Queue");
      const json: AutoQueuePayload = await res.json();
      if (seq !== fetchSeqRef.current) return;
      if (activeStoreIdRef.current && activeStoreIdRef.current !== json.activeStoreId) {
        setSelectedIds(new Set());
        setLastClickedItemId(null);
        setWinnerPicks({});
        setWinnerColorPicks({});
        setSelectedWinnerIds(new Set());
        setBulkTargetTplIds([]);
        setCatalogMissingTplFilter("ALL");
        setWinnerPasteText("");
        setWinnerPasteOpen(false);
        setReviewTemplateFilter("ALL");
        setPreviewColorByItemId({});
        setLastSyncErrors([]);
      }
      activeStoreIdRef.current = json.activeStoreId;
      setData(json);
      if (json.activeStoreId) setStoreId(json.activeStoreId);
      setLarkTableInput(json.config?.larkTableId ?? "");
      setAiDriveUrlInput(json.config?.sheetUrl ?? "");
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (seq !== fetchSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "Lỗi tải Auto Queue");
    } finally {
      if (!opts?.silent && seq === fetchSeqRef.current) setLoading(false);
    }
  }, []);

  const fetchCredsStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/auto-queue/credentials", { cache: "no-store" });
      if (!res.ok) return;
      const status = await res.json();
      setCredsStatus(status);
      setLarkAppIdInput(status.larkAppId ?? "");
    } catch {
      // ignore non-fatal credentials status fetch error
    }
  }, []);

  const fetchLarkTables = useCallback(async () => {
    try {
      const res = await fetch("/api/auto-queue/lark-tables", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      if (Array.isArray(json.tables)) {
        setLarkTables(json.tables);
      }
    } catch {
      // ignore non-fatal table list fetch error
    }
  }, []);

  async function handleSaveCredentials(e: React.FormEvent) {
    e.preventDefault();
    setCredsSaving(true);
    try {
      const res = await fetch("/api/auto-queue/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          larkAppId: larkAppIdInput.trim() || undefined,
          larkAppSecret: larkAppSecretInput.trim() || undefined,
          trelloApiKey: trelloApiKeyInput.trim() || undefined,
          trelloToken: trelloTokenInput.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Không lưu được cấu hình Lark / Trello");
      setCredsStatus(json);
      setLarkAppSecretInput("");
      setTrelloApiKeyInput("");
      setTrelloTokenInput("");
      toast.success("Đã lưu mã hóa cấu hình Lark & Trello cho toàn bộ store!");
      setCredsOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi lưu cấu hình");
    } finally {
      setCredsSaving(false);
    }
  }

  useEffect(() => {
    void fetchQueue();
    void fetchCredsStatus();
    void fetchLarkTables();
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, [fetchQueue, fetchCredsStatus, fetchLarkTables]);

  // Close open modals / lightbox with Escape key
  useEffect(() => {
    if (!lightboxItem && !editingItem && !batchColorOpen && !credsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (lightboxItem) setLightboxItem(null);
      else if (editingItem) setEditingItem(null);
      else if (batchColorOpen) setBatchColorOpen(false);
      else if (credsOpen) setCredsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxItem, editingItem, batchColorOpen, credsOpen]);

  const colorByName = useMemo(() => {
    const map = new Map<string, StoreColorItem>();
    for (const c of data?.allStoreColors ?? data?.storeColors ?? []) map.set(c.name, c);
    return map;
  }, [data?.allStoreColors, data?.storeColors]);

  const templateById = useMemo(() => {
    const map = new Map<string, TemplateSummary>();
    for (const t of data?.templates ?? []) map.set(t.id, t);
    return map;
  }, [data?.templates]);

  const allItems = data?.items ?? [];
  const publishedItems = useMemo(
    () => allItems.filter((i) => i.publishState === "PUBLISHED"),
    [allItems],
  );
  const items = useMemo(
    () => allItems.filter((i) => i.publishState !== "PUBLISHED"),
    [allItems],
  );
  const readyItems = useMemo(() => items.filter((i) => i.status === "READY_DRAFT"), [items]);
  const needsFixItems = useMemo(
    () => items.filter((i) => i.status === "FLAGGED" || i.status === "BLOCKED"),
    [items],
  );
  const approvedItems = useMemo(() => items.filter((i) => i.status === "APPROVED"), [items]);
  const aiUpscaledItems = useMemo(() => items.filter((i) => i.flowType === "AI_UPSCALE"), [items]);
  const storeQuota = data?.storeQuota ?? null;

  const getItemVariantCount = useCallback(
    (item: QueueItemDto) => {
      const tpl = item.templateId ? templateById.get(item.templateId) : null;
      const sizeCount = tpl?.enabledSizes.length || 8;
      return item.selectedColors.length * sizeCount;
    },
    [templateById],
  );

  const selectedReadyItems = useMemo(
    () => readyItems.filter((r) => selectedIds.has(r.id)),
    [selectedIds, readyItems],
  );
  const selectedReadyVariants = useMemo(
    () => selectedReadyItems.reduce((sum, item) => sum + getItemVariantCount(item), 0),
    [selectedReadyItems, getItemVariantCount],
  );
  const defaultTemplateVariantEstimate = useMemo(() => {
    const defTpl =
      (data?.config?.defaultTemplateId
        ? templateById.get(data.config.defaultTemplateId)
        : data?.templates[0]) ?? null;
    const sizeCount = defTpl?.enabledSizes.length || 8;
    const colorCount = Math.min(data?.storeColors.length || 5, 8);
    return Math.max(1, colorCount * sizeCount);
  }, [data?.config?.defaultTemplateId, data?.templates, data?.storeColors.length, templateById]);
  const winners = data?.winners ?? [];
  const scalableWinners = useMemo(
    () => winners.filter((w) => w.availableTemplates.length > 0),
    [winners],
  );
  const hotScalableWinners = useMemo(
    () =>
      winners.filter(
        (w) => w.availableTemplates.length > 0 && (w.sales30dUnits ?? 0) >= hotSaleMin,
      ),
    [winners, hotSaleMin],
  );
  const singleCatalogWinners = useMemo(
    () =>
      winners.filter(
        (w) =>
          w.availableTemplates.length > 0 &&
          (w.existingTemplates?.length ?? w.existingTemplateIds.length) <= 1,
      ),
    [winners],
  );
  const pastedWinnerLines = useMemo(
    () =>
      winnerPasteText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 2),
    [winnerPasteText],
  );

  const pastedWinnerMatchers = useMemo(
    () =>
      pastedWinnerLines.map((raw) => ({
        raw,
        lower: raw.toLowerCase(),
        base: normalizeWinnerMatchKey(raw),
      })),
    [pastedWinnerLines],
  );

  const missingCountByTemplate = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of winners) {
      for (const t of w.availableTemplates) {
        counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
      }
    }
    return (data?.templates ?? [])
      .map((t) => ({ id: t.id, name: t.name, count: counts.get(t.id) ?? 0 }))
      .filter((t) => t.count > 0);
  }, [winners, data?.templates]);

  const filteredCatalogWinners = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return winners.filter((w) => {
      if (
        catalogFilter === "hot30d" &&
        !(w.availableTemplates.length > 0 && (w.sales30dUnits ?? 0) >= hotSaleMin)
      ) {
        return false;
      }
      if (catalogFilter === "missing" && w.availableTemplates.length === 0) return false;
      if (
        catalogFilter === "single" &&
        !(
          w.availableTemplates.length > 0 &&
          (w.existingTemplates?.length ?? w.existingTemplateIds.length) <= 1
        )
      ) {
        return false;
      }
      if (
        catalogMissingTplFilter !== "ALL" &&
        !w.availableTemplates.some((t) => t.id === catalogMissingTplFilter)
      ) {
        return false;
      }
      if (pastedWinnerMatchers.length > 0) {
        const titleLower = w.title.toLowerCase();
        const titleBase = normalizeWinnerMatchKey(w.title);
        const matchesPasted = pastedWinnerMatchers.some(
          (m) =>
            titleLower.includes(m.lower) ||
            (m.base.length >= 3 &&
              (titleBase === m.base || titleBase.includes(m.base) || m.base.includes(titleBase))),
        );
        if (!matchesPasted) return false;
      }
      if (!q) return true;
      return (
        w.title.toLowerCase().includes(q) ||
        (w.printifyProductId ?? "").toLowerCase().includes(q) ||
        (w.shopifyProductId ?? "").toLowerCase().includes(q) ||
        w.availableTemplates.some((t) => t.name.toLowerCase().includes(q)) ||
        (w.existingTemplates ?? []).some((t) => t.name.toLowerCase().includes(q))
      );
    });
  }, [winners, catalogFilter, hotSaleMin, catalogMissingTplFilter, pastedWinnerMatchers, catalogSearch]);

  const unmatchedPastedLines = useMemo(() => {
    if (pastedWinnerMatchers.length === 0) return [];
    const winnerIndex = winners.map((w) => ({
      lower: w.title.toLowerCase(),
      base: normalizeWinnerMatchKey(w.title),
    }));
    return pastedWinnerMatchers
      .filter(
        (m) =>
          !winnerIndex.some(
            (wi) =>
              wi.lower.includes(m.lower) ||
              (m.base.length >= 3 &&
                (wi.base === m.base || wi.base.includes(m.base) || m.base.includes(wi.base))),
          ),
      )
      .map((m) => m.raw);
  }, [pastedWinnerMatchers, winners]);

  const selectedClonableWinners = useMemo(
    () =>
      winners.filter(
        (w) =>
          selectedWinnerIds.has(w.listingId) &&
          w.canClone !== false &&
          w.availableTemplates.length > 0,
      ),
    [winners, selectedWinnerIds],
  );

  const bulkAvailableTemplates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of selectedClonableWinners) {
      for (const t of w.availableTemplates) {
        counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
      }
    }
    return (data?.templates ?? [])
      .map((t) => ({ id: t.id, name: t.name, count: counts.get(t.id) ?? 0 }))
      .filter((t) => t.count > 0);
  }, [selectedClonableWinners, data?.templates]);

  const bulkPlannedNewItemCount = useMemo(() => {
    if (bulkTargetTplIds.length === 0 || selectedClonableWinners.length === 0) return 0;
    const pickedSet = new Set(bulkTargetTplIds);
    let total = 0;
    for (const w of selectedClonableWinners) {
      total += w.availableTemplates.filter((t) => pickedSet.has(t.id)).length;
    }
    return total;
  }, [selectedClonableWinners, bulkTargetTplIds]);

  const CATALOG_PAGE_SIZE = 20;
  const catalogTotalPages = Math.max(1, Math.ceil(filteredCatalogWinners.length / CATALOG_PAGE_SIZE));
  const safeCatalogPage = Math.min(catalogPage, catalogTotalPages);
  const pagedCatalogWinners = useMemo(
    () =>
      filteredCatalogWinners.slice(
        (safeCatalogPage - 1) * CATALOG_PAGE_SIZE,
        safeCatalogPage * CATALOG_PAGE_SIZE,
      ),
    [filteredCatalogWinners, safeCatalogPage],
  );

  useEffect(() => {
    setCatalogPage(1);
  }, [catalogSearch, catalogFilter, hotSaleMin, catalogMissingTplFilter, winnerPasteText, storeId]);

  const activeStore = useMemo(
    () => data?.stores.find((s) => s.id === storeId) ?? null,
    [data?.stores, storeId],
  );

  const activeStoreDomain = activeStore?.shopifyDomain ?? null;
  const activeStoreTopDropPct = useMemo(
    () => getMockupFrameTopDropRatio(activeStore) * 100,
    [activeStore],
  );

  const reviewTemplateCounts = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const item of items) {
      const key = item.templateId ?? "__default__";
      const name = item.templateId
        ? (templateById.get(item.templateId)?.name ?? "Catalog khác")
        : "T-shirt";
      const cur = map.get(key);
      if (cur) cur.count += 1;
      else map.set(key, { id: key, name, count: 1 });
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [items, templateById]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = items.filter((item) => {
      if (statusFilter === "READY_DRAFT" && item.status !== "READY_DRAFT") return false;
      if (statusFilter === "NEEDS_FIX" && item.status !== "FLAGGED" && item.status !== "BLOCKED")
        return false;
      if (statusFilter === "APPROVED" && item.status !== "APPROVED") return false;
      if (statusFilter === "REJECTED" && item.status !== "REJECTED") return false;
      if (statusFilter === "AI_UPSCALE" && item.flowType !== "AI_UPSCALE") return false;
      if (
        reviewTemplateFilter !== "ALL" &&
        (item.templateId ?? "__default__") !== reviewTemplateFilter
      ) {
        return false;
      }
      if (q) {
        const hit =
          item.title.toLowerCase().includes(q) ||
          item.sheetRowKey.toLowerCase().includes(q) ||
          item.design.name.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
    return queueSortOrder === "sheet" ? [...list].reverse() : list;
  }, [items, search, statusFilter, reviewTemplateFilter, queueSortOrder]);

  const selectedReadyIds = useMemo(
    () => selectedReadyItems.map((r) => r.id),
    [selectedReadyItems],
  );

  const toggleItemSelection = useCallback(
    (item: QueueItemDto, shiftKey: boolean) => {
      const isEditable = item.status !== "APPROVED" && item.status !== "REJECTED";
      if (!isEditable) return;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastClickedItemId && lastClickedItemId !== item.id) {
          const idxA = filteredItems.findIndex((x) => x.id === lastClickedItemId);
          const idxB = filteredItems.findIndex((x) => x.id === item.id);
          if (idxA !== -1 && idxB !== -1) {
            const [start, end] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
            const shouldSelect = !prev.has(item.id);
            for (let i = start; i <= end; i++) {
              const target = filteredItems[i];
              if (target.status !== "APPROVED" && target.status !== "REJECTED") {
                if (shouldSelect) next.add(target.id);
                else next.delete(target.id);
              }
            }
            return next;
          }
        }
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      });
      setLastClickedItemId(item.id);
    },
    [filteredItems, lastClickedItemId],
  );

  const selectFirstNReady = useCallback(
    (count: number) => {
      const pool = filteredItems.filter((i) => i.status === "READY_DRAFT");
      const source = pool.length > 0 ? pool : readyItems;
      setSelectedIds(new Set(source.slice(0, count).map((i) => i.id)));
    },
    [filteredItems, readyItems],
  );

  const selectReadyToFitQuota = useCallback(() => {
    if (!storeQuota?.applies || storeQuota.remaining <= 0) return;
    const pool = filteredItems.filter((i) => i.status === "READY_DRAFT");
    const source = pool.length > 0 ? pool : readyItems;
    const picked: string[] = [];
    let accVariants = 0;
    for (const item of source) {
      const v = getItemVariantCount(item);
      if (accVariants + v <= storeQuota.remaining) {
        picked.push(item.id);
        accVariants += v;
      }
    }
    setSelectedIds(new Set(picked));
    if (picked.length === 0) {
      toast.warning(`Quota còn lại (${storeQuota.remaining} var) không đủ cho 1 mẫu đầy đủ.`);
    } else {
      toast.success(`Đã chọn ${picked.length} mẫu (${accVariants}/${storeQuota.remaining} quota còn lại)`);
    }
  }, [filteredItems, readyItems, storeQuota, getItemVariantCount]);

  async function handleModeChange(mode: "draft_batch" | "auto_active_gated") {
    if (!storeId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storeId, publishMode: mode }),
      });
      if (!res.ok) throw new Error("Không cập nhật được chế độ");
      toast.success(
        mode === "draft_batch"
          ? "Chế độ an toàn: Đẩy tất cả vào Draft chờ duyệt lô"
          : "Đã bật Confidence Gate: Pass 100% có thể Auto-Active",
      );
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi cập nhật");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveLarkTable() {
    if (!storeId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          larkTableId: larkTableInput.trim() || null,
        }),
      });
      if (!res.ok) throw new Error("Không lưu được Lark Table ID");
      toast.success("Đã lưu Lark Table ID cho store");
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi lưu cấu hình Lark");
    } finally {
      setBusy(false);
    }
  }

  async function handleAutoMapAllLarkTables() {
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue/lark-tables", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ overwriteExisting: true }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Không tự map được bảng Lark");
      if (Array.isArray(json.tables)) {
        setLarkTables(json.tables);
      }
      const matched = Array.isArray(json.mappings)
        ? (json.mappings as Array<{ status: string }>).filter((m) => m.status !== "unmatched").length
        : 0;
      toast.success(
        `Đã tự cấu hình Table ID cho ${matched} store (${json.updatedCount} store vừa cập nhật mới).`,
      );
      await fetchQueue(storeId || undefined, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi tự map bảng Lark");
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAiDriveFolder() {
    if (!storeId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          sheetUrl: aiDriveUrlInput.trim() || null,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error || "Không lưu được link Google Drive AI");
      toast.success("Đã lưu link thư mục Google Drive (Luồng Design AI) cho store");
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi lưu link Google Drive AI");
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncFromAiDrive() {
    if (!storeId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue/sync-drive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          folderUrl: aiDriveUrlInput.trim() || undefined,
          limit: 30,
          generateAiSeo: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Sync Design AI từ Google Drive thất bại");
      setLastSyncErrors(Array.isArray(json.errors) ? json.errors : []);
      const errSuffix =
        Array.isArray(json.errors) && json.errors.length > 0
          ? ` (${json.errors.length} cảnh báo — xem chi tiết bên dưới)`
          : "";
      toast.success(
        `Design AI Drive: tìm thấy ${json.totalFiles} file (${json.totalGroups} mẫu), nạp mới ${json.importedCount}, bỏ qua ${json.skippedCount} (đã tự scale 4200×4800 sát lề trên)${errSuffix}`,
      );
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi đồng bộ Design AI từ Google Drive");
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncFromLark() {
    if (!storeId) return;
    setBusy(true);
    try {
      const BATCH_SIZE = 4;
      const MAX_BATCHES = 10;
      let totalFoundPending = 0;
      let totalImported = 0;
      const allErrors: string[] = [];

      for (let batchIdx = 0; batchIdx < MAX_BATCHES; batchIdx++) {
        const res = await fetch("/api/auto-queue/sync-lark", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            storeId,
            limit: 50,
            batchSize: BATCH_SIZE,
            skipExisting: batchIdx > 0,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) throw new Error(json?.error || `Sync Lark thất bại (HTTP ${res.status})`);

        totalFoundPending = Math.max(totalFoundPending, Number(json.foundPending ?? 0));
        const batchImported = Number(json.importedCount ?? 0);
        totalImported += batchImported;
        if (Array.isArray(json.errors) && json.errors.length > 0) {
          allErrors.push(...json.errors);
        }

        const remainingNew = Number(json.remainingNew ?? 0);
        if (batchImported > 0) {
          await fetchQueue(storeId, { silent: true });
        }
        if (remainingNew <= 0 || batchImported === 0) {
          break;
        }
      }

      setLastSyncErrors(allErrors);
      toast.success(
        `Lark Base: tìm thấy ${totalFoundPending} dòng "Cần list", đã nạp ${totalImported} mẫu mới${allErrors.length ? ` (${allErrors.length} cảnh báo)` : ""}`,
      );
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi Sync Lark Base");
    } finally {
      setBusy(false);
    }
  }

  async function handleEnqueueDesigns() {
    if (!storeId) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue/enqueue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storeId, mode: "sync_unused_designs", limit: 6 }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Không nạp được design");
      if (json.enqueuedCount === 0) {
        toast.info("Không có design mới nào chưa đưa vào hàng đợi");
      } else {
        toast.success(
          `Đã nạp ${json.enqueuedCount} design (${json.readyCount} Pass 100%, ${json.flaggedCount} cờ vàng, ${json.blockedCount} bị chặn)`,
        );
      }
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi nạp hàng đợi");
    } finally {
      setBusy(false);
    }
  }

  async function handleSinglePatch(
    itemId: string,
    payload: Record<string, unknown>,
    successMsg: string,
  ) {
    setBusy(true);
    try {
      const res = await fetch(`/api/auto-queue/${itemId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Cập nhật thất bại");
      toast.success(successMsg);
      if (json?.id) {
        patchItemsInState([json as QueueItemDto]);
      } else {
        await fetchQueue(storeId, { silent: true });
      }
      setEditingItem(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi cập nhật");
    } finally {
      setBusy(false);
    }
  }

  async function handleBatchAction(
    action: "approve" | "reject" | "delete" | "update_colors",
    ids: string[],
    extra?: { colorMode?: BatchColorMode; colors?: string[]; autoPublish?: boolean },
  ) {
    if (!storeId || ids.length === 0) return;
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          action,
          itemIds: ids,
          colorMode: extra?.colorMode,
          colors: extra?.colors,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Thao tác hàng loạt thất bại");

      if (action === "approve") {
        const allDraftIds: string[] = Array.isArray(json.draftIds)
          ? (json.draftIds as string[]).filter(Boolean)
          : [];
        const firstDraftId = allDraftIds[0] ?? null;
        const remainingDraftIds = allDraftIds.slice(1);
        const draftCount = allDraftIds.length || 1;
        if (typeof json.larkWriteBackWarning === "string" && json.larkWriteBackWarning) {
          toast.warning(json.larkWriteBackWarning, { duration: 10_000 });
        }
        if (extra?.autoPublish && firstDraftId) {
          toast.success(
            draftCount > 1
              ? `Đã duyệt ${json.approvedCount} mẫu (${draftCount} loại catalog)! Đang tự động Publish lần lượt cả ${draftCount} bản nháp...`
              : `Đã duyệt ${json.approvedCount} mẫu! Đang chuyển sang Wizard để tự động Publish ngay khi ghép xong mockup...`,
          );
          setSelectedIds(new Set());
          const nextParam =
            remainingDraftIds.length > 0
              ? `&nextDraftIds=${encodeURIComponent(remainingDraftIds.join(","))}`
              : "";
          window.location.href = `/wizard/${firstDraftId}/step-5?autoPublish=1${nextParam}`;
          return;
        }
        toast.success(
          `Đã duyệt ${json.approvedCount} mẫu vào ${draftCount} Wizard Draft & đang tự ghép mockup!`,
          firstDraftId
            ? {
                action: {
                  label: "Mở Wizard Review",
                  onClick: () => {
                    window.location.href = `/wizard/${firstDraftId}/step-5`;
                  },
                },
                duration: 10_000,
              }
            : undefined,
        );
      } else if (action === "reject") {
        toast.success(`Đã từ chối ${json.updatedCount} mẫu`);
      } else if (action === "delete") {
        toast.success(`Đã xóa vĩnh viễn ${json.deletedCount} mẫu khỏi hàng đợi`);
        removeItemsFromState(ids);
      } else {
        toast.success(`Đã cập nhật bộ màu cho ${json.updatedCount} mẫu!`);
        setBatchColorOpen(false);
      }
      setSelectedIds(new Set());
      if (action !== "delete") {
        await fetchQueue(storeId, { silent: true });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi thao tác");
    } finally {
      setBusy(false);
    }
  }

  async function handleCloneWinner(winner: WinnerDto) {
    const targetTemplateIds = winnerPicks[winner.listingId] ?? [];
    if (targetTemplateIds.length === 0) return;
    const perTplColors = winnerColorPicks[winner.listingId] ?? {};
    const colorsByTemplateId: Record<string, string[]> = {};
    for (const tid of targetTemplateIds) {
      const pickedColors = perTplColors[tid];
      if (pickedColors && pickedColors.length > 0) {
        colorsByTemplateId[tid] = pickedColors;
      }
    }
    setBusy(true);
    try {
      const res = await fetch("/api/auto-queue/clone-winner", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceListingId: winner.listingId,
          shopifyProductId: winner.shopifyProductId ?? undefined,
          storeId: storeId || undefined,
          designId: winner.designId || undefined,
          darkDesignId: winner.darkDesignId ?? undefined,
          sourceTitle: winner.title,
          targetTemplateIds,
          colorsByTemplateId:
            Object.keys(colorsByTemplateId).length > 0 ? colorsByTemplateId : undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error(
            "Không tìm thấy sẵn file design trong thư viện tool — vui lòng upload đúng design để tiếp tục.",
          );
        }
        throw new Error(json.error || "Không clone được Catalog");
      }
      if (json.clonedCount === 0) {
        toast.info("Các catalog đã chọn đã có sẵn trong Hàng đợi duyệt lô rồi!");
      } else {
        toast.success(`Đã lưu ${json.clonedCount} catalog mới vào Hàng đợi duyệt lô!`);
      }
      setWinnerPicks((prev) => ({ ...prev, [winner.listingId]: [] }));
      setWinnerColorPicks((prev) => {
        const next = { ...prev };
        delete next[winner.listingId];
        return next;
      });
      setActiveTab("review");
      setStatusFilter("ALL");
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi clone Catalog");
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkCloneWinners() {
    if (!storeId || selectedClonableWinners.length === 0 || bulkTargetTplIds.length === 0) return;
    const pickedSet = new Set(bulkTargetTplIds);
    const jobs = selectedClonableWinners
      .map((w) => ({
        winner: w,
        targetTemplateIds: w.availableTemplates
          .filter((t) => pickedSet.has(t.id))
          .map((t) => t.id),
      }))
      .filter((j) => j.targetTemplateIds.length > 0);

    if (jobs.length === 0) {
      toast.info("Các mẫu đã chọn đều đã có đủ những catalog này rồi.");
      return;
    }

    setBusy(true);
    setBulkCloningProgress({ done: 0, total: jobs.length });
    let totalCloned = 0;
    let doneCount = 0;
    const failedTitles: string[] = [];
    const CONCURRENCY = 3;
    let cursor = 0;

    try {
      const runWorker = async () => {
        while (cursor < jobs.length) {
          const idx = cursor++;
          const { winner, targetTemplateIds } = jobs[idx];
          try {
            const res = await fetch("/api/auto-queue/clone-winner", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                sourceListingId: winner.listingId,
                shopifyProductId: winner.shopifyProductId ?? undefined,
                storeId,
                designId: winner.designId || undefined,
                darkDesignId: winner.darkDesignId ?? undefined,
                sourceTitle: winner.title,
                targetTemplateIds,
              }),
            });
            const json = await res.json().catch(() => ({}));
            if (!res.ok) {
              failedTitles.push(`${winner.title}: ${json.error || `HTTP ${res.status}`}`);
            } else {
              totalCloned += Number(json.clonedCount ?? 0);
            }
          } catch (err) {
            failedTitles.push(
              `${winner.title}: ${err instanceof Error ? err.message : "Lỗi kết nối"}`,
            );
          } finally {
            doneCount += 1;
            setBulkCloningProgress({ done: doneCount, total: jobs.length });
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => runWorker()),
      );

      if (totalCloned > 0) {
        toast.success(
          `Đã lưu hàng loạt ${totalCloned} sản phẩm mới (từ ${jobs.length} mẫu winner) vào Hàng đợi duyệt lô!`,
        );
      } else if (failedTitles.length === 0) {
        toast.info("Tất cả các catalog đã chọn đều đã có sẵn trong Hàng đợi duyệt lô rồi!");
      }
      if (failedTitles.length > 0) {
        toast.warning(
          `${failedTitles.length} mẫu chưa clone được (${failedTitles[0]})`,
          { duration: 8000 },
        );
      }

      setSelectedWinnerIds(new Set());
      setBulkTargetTplIds([]);
      if (totalCloned > 0) {
        setActiveTab("review");
        setStatusFilter("ALL");
        setReviewTemplateFilter("ALL");
      }
      await fetchQueue(storeId, { silent: true });
    } finally {
      setBulkCloningProgress(null);
      setBusy(false);
    }
  }

  async function handleUploadMissingCatalogDesign(
    winner: WinnerDto,
    files: FileList | null,
    forcedMode: "auto" | "light" | "dark" = "auto",
  ) {
    if (!storeId || !files || files.length === 0) return;
    setUploadingCatalogDesignId(winner.listingId);
    try {
      const baseTitle = winner.title
        .replace(
          /\b(?:comfort\s*colors(?:\s*1717)?|lady\s*v[\s-]*neck|women'?s?\s*(?:v[\s-]*neck|t[\s-]?shirt|tee|shirt)|v[\s-]*neck|long\s*sleeve|sweatshirt|crewneck|hoodie|tank\s*top|unisex\s*(?:graphic\s*)?(?:t[\s-]?shirt|tee|shirt)|graphic\s*(?:t[\s-]?shirt|tee)|t[\s-]?shirt|tee|shirt)\b/gi,
          "",
        )
        .replace(/\s{2,}/g, " ")
        .trim() || winner.title.trim();

      let uploadedCount = 0;
      const uploadedModes: string[] = [];
      for (const file of Array.from(files)) {
        const normalizedFile = file.name
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\.[^.]+$/, "")
          .toLowerCase();

        const isDark =
          forcedMode === "dark" ||
          (forcedMode === "auto" &&
            (/(?:^|[\s_\-.(])ver[\s_-]*toi(?:$|[\s_\-.)])/i.test(normalizedFile) ||
              /^(?:toi|dark)[\s_-]+/i.test(normalizedFile) ||
              /(?:^|[\s_\-.(])(?:toi|dark|black)(?:[\s_\-.)0-9]*$)/i.test(normalizedFile)));
        const isLight =
          forcedMode === "light" ||
          (forcedMode === "auto" &&
            !isDark &&
            (/(?:^|[\s_\-.(])ver[\s_-]*sang(?:$|[\s_\-.)])/i.test(normalizedFile) ||
              /^(?:sang|light)[\s_-]+/i.test(normalizedFile) ||
              /(?:^|[\s_\-.(])(?:sang|light|white)(?:[\s_\-.)0-9]*$)/i.test(normalizedFile)));

        const targetName = isDark
          ? `${baseTitle}_ver toi`
          : isLight
            ? `${baseTitle}_ver sang`
            : baseTitle;

        const formData = new FormData();
        formData.append("file", file);
        formData.append("storeId", storeId);
        formData.append("name", targetName);

        const res = await fetch("/api/designs/upload", {
          method: "POST",
          body: formData,
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(json.error || `Không upload được file ${file.name}`);
        }
        uploadedCount++;
        uploadedModes.push(isDark ? "ver tối" : isLight ? "ver sáng" : "gốc");
      }

      toast.success(
        `Đã upload ${uploadedCount} file (${uploadedModes.join(" + ")}) cho "${baseTitle}"!`,
      );
      await fetchQueue(storeId, { silent: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi upload design");
    } finally {
      setUploadingCatalogDesignId(null);
    }
  }

  async function handleGenerateAiSeo(ids: string[]) {
    if (!storeId || ids.length === 0) return;
    setBusy(true);
    const CHUNK_SIZE = 5;
    let totalGenerated = 0;
    let totalCacheHits = 0;
    let lastProvider = "";
    let lastModel = "";
    const allErrors: string[] = [];
    let processed = 0;

    setSeoProgress({ done: 0, total: ids.length });
    try {
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        const res = await fetch("/api/auto-queue/generate-content", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ storeId, itemIds: chunk }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "Không tạo được AI SEO Content");

        totalGenerated += Number(json.generatedCount ?? 0);
        totalCacheHits += Number(json.cacheHits ?? 0);
        if (json.provider) lastProvider = String(json.provider);
        if (json.model) lastModel = String(json.model);
        if (Array.isArray(json.errors)) {
          allErrors.push(...(json.errors as string[]));
        }

        if (Array.isArray(json.updatedItems) && json.updatedItems.length > 0) {
          const updatedList = json.updatedItems as QueueItemDto[];
          patchItemsInState(updatedList);
          if (editingItem) {
            const match = updatedList.find((u) => u.id === editingItem.id);
            if (match) {
              setEditingItem(match);
              setEditDescHtml(match.descriptionHtml || "");
              setEditTags([...(match.tags || [])]);
              setEditCollections([...(match.collections || [])]);
              setEditAltText(match.altText || "");
            }
          }
        }

        processed += chunk.length;
        setSeoProgress({ done: processed, total: ids.length });
      }

      const modelLabel = lastProvider && lastModel ? `${lastProvider}/${lastModel}` : "AI";
      if (totalGenerated === 0 && allErrors.length > 0) {
        toast.error(`AI SEO thất bại (${modelLabel}): ${allErrors[0]}`);
      } else if (allErrors.length > 0) {
        toast.warning(
          `Đã tạo AI SEO cho ${totalGenerated} mẫu, nhưng có ${allErrors.length} lỗi: ${allErrors[0]}`,
        );
      } else {
        toast.success(
          `Đã sync AI SEO cho ${totalGenerated} mẫu (${modelLabel}${totalCacheHits ? ` · ${totalCacheHits} cache` : ""})`,
        );
      }
      if (totalGenerated === 0 && allErrors.length === 0) {
        await fetchQueue(storeId, { silent: true });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi chạy AI SEO");
    } finally {
      setSeoProgress(null);
      setBusy(false);
    }
  }

  function openEditModal(item: QueueItemDto) {
    setEditingItem(item);
    setEditTitle(item.title);
    setEditDescHtml(item.descriptionHtml || "");
    setEditTags([...(item.tags || [])]);
    setEditTagInput("");
    setEditCollections([...(item.collections || [])]);
    setEditColInput("");
    setEditAltText(item.altText || "");
    setEditPrice(item.retailPriceUsd.toFixed(2));
    setEditColors([...item.selectedColors]);
    setToneFilter("all");
  }

  function openBatchColors() {
    setBatchColorMode("replace");
    setBatchPickedColors((data?.storeColors ?? []).slice(0, 6).map((c) => c.name));
    setToneFilter("all");
    setBatchColorOpen(true);
  }

  const editingTemplate = editingItem?.templateId
    ? templateById.get(editingItem.templateId)
    : undefined;

  const editingTemplateColors = useMemo(() => {
    if (editingTemplate?.colors && editingTemplate.colors.length > 0) {
      return editingTemplate.colors;
    }
    return data?.storeColors ?? [];
  }, [editingTemplate, data?.storeColors]);

  const batchTemplateColors = useMemo(() => {
    const selectedItems = (data?.items ?? []).filter((i) => selectedIds.has(i.id));
    if (selectedItems.length === 0) return data?.storeColors ?? [];
    const seen = new Map<string, StoreColorItem>();
    for (const it of selectedItems) {
      const tpl = it.templateId ? templateById.get(it.templateId) : undefined;
      const list = tpl?.colors && tpl.colors.length > 0 ? tpl.colors : (data?.storeColors ?? []);
      for (const c of list) {
        if (!seen.has(c.id)) seen.set(c.id, c);
      }
    }
    return seen.size > 0 ? [...seen.values()] : (data?.storeColors ?? []);
  }, [data?.items, data?.storeColors, selectedIds, templateById]);

  const maxColorsForEdit = editingItem
    ? computeMaxColorsForSizes(
        (editingItem.templateId ? templateById.get(editingItem.templateId)?.enabledSizes.length : 8) || 8,
      )
    : 12;

  const filteredPalette = useMemo(
    () => editingTemplateColors.filter((c) => toneFilter === "all" || c.tone === toneFilter),
    [editingTemplateColors, toneFilter],
  );

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Auto Queue &amp; Batch Review</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Google Sheet / Designs → Auto T-shirt (Chặn mockup Printify) → Duyệt lô &amp; Scale Winner
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            className="rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-sm font-medium"
            value={storeId}
            onChange={(e) => {
              setSelectedIds(new Set());
              void fetchQueue(e.target.value);
            }}
          >
            {(data?.stores ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.shopifyDomain})
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={busy}
            onClick={() => setCredsOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-sm font-medium hover:bg-[var(--bg-tertiary)] disabled:opacity-50"
            title="Cấu hình Lark App & Trello API dùng chung cho tất cả store"
          >
            <KeyRound size={14} />
            <span>Cấu hình Lark / Trello</span>
            <span
              className={`h-2 w-2 rounded-full ${
                credsStatus?.isLarkConfigured ? "bg-emerald-500" : "bg-amber-500"
              }`}
            />
          </button>

          <button
            type="button"
            disabled={busy || !storeId}
            onClick={() => void handleSyncFromLark()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-500/10 px-3.5 py-2 text-sm font-semibold text-emerald-700 disabled:opacity-50"
          >
            <Zap size={15} />
            <span>Sync từ Lark Base</span>
          </button>

          <button
            type="button"
            disabled={busy || !storeId}
            onClick={() => void handleEnqueueDesigns()}
            className="btn-primary flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50"
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Zap size={16} />}
            <span>Nạp Designs mới vào Queue</span>
          </button>
        </div>
      </div>

      {/* Control Bar */}
      {data?.config && (
        <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-700">
              <ShieldCheck size={14} /> Chặn mockup tự gen Printify (images: false)
            </span>
            <span className="rounded-full bg-[var(--bg-tertiary)] px-2.5 py-1 font-medium">
              Sheet: {data.config.sheetName}
            </span>
            <span className="rounded-full bg-[var(--bg-tertiary)] px-2.5 py-1 font-medium">
              Min DPI: {data.config.minDpi} · Min lãi: ${data.config.minMarginUsd}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type="text"
                list="lark-table-options"
                value={larkTableInput}
                onChange={(e) => setLarkTableInput(e.target.value)}
                placeholder="Lark Table ID (VD: tblF3JYgvfbvzQQW)"
                className="w-52 rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
              />
              {larkTables.length > 0 && (
                <datalist id="lark-table-options">
                  {larkTables.map((t) => (
                    <option key={t.tableId} value={t.tableId}>
                      {t.name}
                    </option>
                  ))}
                </datalist>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSaveLarkTable()}
                className="rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs font-semibold hover:bg-[var(--bg-tertiary)]"
              >
                Lưu Table ID
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAutoMapAllLarkTables()}
                className="rounded-md border border-emerald-500/50 bg-emerald-500/10 px-2 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50"
                title="Tự động khớp và lưu đúng bảng * Listing trên Lark Base cho tất cả các store"
              >
                Tự map tất cả Store
              </button>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--bg-tertiary)] p-1 text-xs font-semibold">
            <button
              type="button"
              onClick={() => void handleModeChange("draft_batch")}
              className={`rounded-md px-3 py-1.5 transition ${
                data.config.publishMode === "draft_batch"
                  ? "bg-[var(--bg-primary)] shadow-sm"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              Shopify DRAFT + Duyệt lô
            </button>
            <button
              type="button"
              onClick={() => void handleModeChange("auto_active_gated")}
              className={`rounded-md px-3 py-1.5 transition ${
                data.config.publishMode === "auto_active_gated"
                  ? "bg-[var(--bg-primary)] shadow-sm"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              Confidence Gate → Auto-Active
            </button>
          </div>

          {/* Flow 2: AI Design Google Drive -> Auto 4200x4800 Flush Top */}
          <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/15 px-2.5 py-1 font-semibold text-indigo-700">
                <Sparkles size={13} /> Luồng Design AI (Google Drive)
              </span>
              <span className="text-[var(--text-secondary)]">
                Tự chuyển sang <strong>4200×4800 @ 300 DPI</strong> · Lề trên 1% · Tự ghép cặp Ver_sang / Ver_toi
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type="text"
                value={aiDriveUrlInput}
                onChange={(e) => setAiDriveUrlInput(e.target.value)}
                placeholder="Dán link thư mục Google Drive Design AI..."
                className="w-72 max-w-full rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSaveAiDriveFolder()}
                className="rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs font-semibold hover:bg-[var(--bg-tertiary)] disabled:opacity-50"
              >
                Lưu Link Drive
              </button>
              <button
                type="button"
                disabled={busy || !storeId || !aiDriveUrlInput.trim()}
                onClick={() => void handleSyncFromAiDrive()}
                className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/50 bg-indigo-500/10 px-3 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-500/20 disabled:opacity-50"
                title="Đọc toàn bộ ảnh trong thư mục Google Drive, tự upscale về 4200x4800 @ 300 DPI căn sát lề trên và nạp vào Auto Queue"
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                <span>Sync Design AI (4200×4800)</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => {
            setActiveTab("review");
            setStatusFilter(statusFilter === "READY_DRAFT" ? "ALL" : "READY_DRAFT");
          }}
          className="card p-4 text-left transition hover:border-emerald-500/60"
        >
          <div className="text-xs font-medium text-[var(--text-secondary)]">Sẵn sàng duyệt (Draft)</div>
          <div className="mt-1 text-2xl font-bold text-emerald-600">{readyItems.length}</div>
          <div className="text-xs text-[var(--text-secondary)]">Pass 100% Pre-flight</div>
        </button>

        <button
          type="button"
          onClick={() => {
            setActiveTab("review");
            setStatusFilter(statusFilter === "NEEDS_FIX" ? "ALL" : "NEEDS_FIX");
          }}
          className="card p-4 text-left transition hover:border-amber-500/60"
        >
          <div className="text-xs font-medium text-[var(--text-secondary)]">Cờ vàng / Bị chặn</div>
          <div className="mt-1 text-2xl font-bold text-amber-600">{needsFixItems.length}</div>
          <div className="text-xs text-[var(--text-secondary)]">Trademark, Low DPI, Màu</div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("published")}
          className="card p-4 text-left transition hover:border-emerald-500/60"
        >
          <div className="text-xs font-medium text-[var(--text-secondary)]">Đã list xong</div>
          <div className="mt-1 text-2xl font-bold text-emerald-600">{publishedItems.length}</div>
          <div className="text-xs text-[var(--text-secondary)]">
            {approvedItems.length > 0
              ? `${approvedItems.length} đang ở Wizard`
              : "Đã publish lên Shopify"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("winners")}
          className="card p-4 text-left transition hover:border-emerald-500/60"
        >
          <div className="text-xs font-medium text-[var(--text-secondary)]">Mẫu thiếu Catalog</div>
          <div className="mt-1 text-2xl font-bold">{scalableWinners.length}</div>
          <div className="text-xs text-[var(--text-secondary)]">Check trực tiếp từ Shopify</div>
        </button>
      </div>

      {/* Main Tabs & Store Quota Indicator */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("review")}
            className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition ${
              activeTab === "review"
                ? "bg-neutral-900 text-white"
                : "border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]"
            }`}
          >
            <Layers size={15} /> Hàng đợi duyệt lô ({items.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("published")}
            className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition ${
              activeTab === "published"
                ? "bg-emerald-700 text-white"
                : "border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]"
            }`}
          >
            <CheckCircle2 size={15} /> Đã list xong ({publishedItems.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("winners")}
            className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition ${
              activeTab === "winners"
                ? "bg-neutral-900 text-white"
                : "border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)]"
            }`}
          >
            <TrendingUp size={15} /> Mở rộng Catalog ({scalableWinners.length})
          </button>
        </div>

        {storeQuota && (
          <div
            className={`inline-flex flex-wrap items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-semibold ${
              storeQuota.applies && storeQuota.remaining <= 0
                ? "border-red-300 bg-red-50 text-red-700"
                : storeQuota.applies && storeQuota.remaining < defaultTemplateVariantEstimate * 2
                  ? "border-amber-300 bg-amber-50 text-amber-800"
                  : "border-emerald-300 bg-emerald-50 text-emerald-800"
            }`}
          >
            <span>Quota Store:</span>
            {storeQuota.checkFailed ? (
              <span>Không đọc được từ Shopify</span>
            ) : storeQuota.applies ? (
              <>
                <strong>
                  Còn {storeQuota.remaining}/{storeQuota.budget} var
                </strong>
                <span className="font-normal opacity-80">
                  (đã dùng {storeQuota.used} · ~{Math.floor(storeQuota.remaining / defaultTemplateVariantEstimate)} mẫu)
                </span>
                {storeQuota.resetAt ? (
                  <span className="font-medium opacity-90">
                    · {formatQuotaResetLabel(storeQuota.resetAt)}
                  </span>
                ) : (
                  <span className="font-normal opacity-75">· Chưa dùng trong 24h qua</span>
                )}
              </>
            ) : (
              <span>Không giới hạn (&lt; 50.000 variants)</span>
            )}
            <button
              type="button"
              disabled={refreshingLive || !storeId}
              onClick={async () => {
                if (!storeId) return;
                setRefreshingLive(true);
                try {
                  await fetchQueue(storeId, { silent: true, refreshQuota: true });
                  toast.success("Đã cập nhật Quota Store mới nhất từ Shopify");
                } finally {
                  setRefreshingLive(false);
                }
              }}
              title="Cập nhật lại Quota Store trực tiếp từ Shopify"
              className="rounded p-0.5 hover:bg-black/10 disabled:opacity-40"
            >
              <RefreshCw size={12} className={refreshingLive ? "animate-spin" : ""} />
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <div className="card flex items-center justify-center gap-2 p-12 text-sm text-[var(--text-secondary)]">
          <Loader2 size={18} className="animate-spin" /> Đang tải Auto Queue...
        </div>
      ) : activeTab === "review" ? (
        <div className="space-y-4">
          {/* Search & Filters */}
          <div className="card flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="relative min-w-[220px] flex-1">
              <Search
                size={15}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-secondary)]"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm mã Sheet (DES-...), tên design, tiêu đề..."
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 pr-3 pl-9 text-sm"
              />
            </div>

            <div className="flex flex-wrap gap-1.5 text-xs font-semibold">
              {[
                { key: "ALL", label: `Tất cả (${items.length})` },
                { key: "READY_DRAFT", label: `Sẵn sàng (${readyItems.length})` },
                { key: "NEEDS_FIX", label: `Cần xử lý (${needsFixItems.length})` },
                { key: "AI_UPSCALE", label: `AI Upscaled (${aiUpscaledItems.length})` },
                { key: "APPROVED", label: `Đã duyệt (${approvedItems.length})` },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setStatusFilter(f.key)}
                  className={`rounded-full border px-3 py-1 ${
                    statusFilter === f.key
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                      : "border-[var(--border)] text-[var(--text-secondary)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {reviewTemplateCounts.length >= 2 && (
            <div className="flex flex-wrap items-center gap-1.5 px-1 text-xs font-semibold">
              <span className="text-[var(--text-secondary)]">Loại áo:</span>
              <button
                type="button"
                onClick={() => setReviewTemplateFilter("ALL")}
                className={`rounded-full border px-3 py-1 ${
                  reviewTemplateFilter === "ALL"
                    ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                    : "border-[var(--border)] text-[var(--text-secondary)]"
                }`}
              >
                Tất cả ({items.length})
              </button>
              {reviewTemplateCounts.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setReviewTemplateFilter(t.id)}
                  className={`rounded-full border px-3 py-1 ${
                    reviewTemplateFilter === t.id
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                      : "border-[var(--border)] text-[var(--text-secondary)]"
                  }`}
                >
                  {t.name} ({t.count})
                </button>
              ))}
            </div>
          )}

          {/* Batch Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {storeQuota?.applies && storeQuota.remaining > 0 && readyItems.length > 0 && (
                <button
                  type="button"
                  onClick={selectReadyToFitQuota}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/50 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-500/20"
                  title="Tự động chọn tối đa số mẫu Pass 100% vừa khít với Quota còn lại của Store"
                >
                  <Zap size={13} /> Chọn vừa đủ Quota
                </button>
              )}
              {readyItems.length > 0 && (
                <div className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-0.5 text-xs font-semibold">
                  <span className="px-2 text-[11px] text-[var(--text-secondary)]">Chọn nhanh:</span>
                  {[3, 5, 10].map((n) => (
                    <button
                      key={n}
                      type="button"
                      disabled={readyItems.length === 0}
                      onClick={() => selectFirstNReady(n)}
                      className="rounded px-2 py-1 hover:bg-[var(--bg-tertiary)] disabled:opacity-40"
                    >
                      {n}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setQueueSortOrder((prev) => (prev === "sheet" ? "newest" : "sheet"))}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs font-semibold hover:bg-[var(--bg-tertiary)]"
                title="Đảo thứ tự hiển thị (áp dụng luôn cho Chọn vừa đủ Quota & Chọn nhanh 3/5/10)"
              >
                <span>
                  {queueSortOrder === "sheet" ? "↕ Thứ tự Sheet (1 → N)" : "↕ Mới nhất trước (N → 1)"}
                </span>
              </button>
              <button
                type="button"
                disabled={readyItems.length === 0}
                onClick={() => setSelectedIds(new Set(readyItems.map((i) => i.id)))}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs font-semibold disabled:opacity-50"
              >
                <CheckSquare size={14} /> Tất cả Pass 100% ({readyItems.length})
              </button>
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:underline"
                >
                  Bỏ chọn ({selectedIds.size})
                </button>
              )}
              <span className="hidden text-[11px] text-[var(--text-secondary)] xl:inline">
                · Mẹo: giữ <kbd className="rounded border border-[var(--border)] px-1">Shift</kbd> + click để chọn nhanh theo dải
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {selectedReadyIds.length > 0 && storeQuota?.applies && (
                <span
                  className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                    selectedReadyVariants > storeQuota.remaining
                      ? "bg-red-500/15 text-red-700"
                      : "bg-emerald-500/10 text-emerald-700"
                  }`}
                >
                  {selectedReadyVariants}/{storeQuota.remaining} var
                  {selectedReadyVariants > storeQuota.remaining ? " (vượt quota!)" : ""}
                </span>
              )}
              {selectedIds.size > 0 && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleGenerateAiSeo([...selectedIds])}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-3 py-1.5 text-xs font-semibold text-indigo-700 disabled:opacity-50"
                  >
                    {seoProgress ? (
                      <>
                        <Loader2 size={14} className="animate-spin" /> Đang viết SEO {seoProgress.done}/
                        {seoProgress.total}...
                      </>
                    ) : (
                      <>
                        <Sparkles size={14} /> Sync AI SEO ({selectedIds.size})
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={openBatchColors}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs font-semibold"
                  >
                    <Palette size={14} /> Đổi bộ màu ({selectedIds.size})
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleBatchAction("reject", [...selectedIds])}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    <Ban size={14} /> Từ chối ({selectedIds.size})
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleBatchAction("delete", [...selectedIds])}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-500/20 disabled:opacity-50"
                    title="Xóa vĩnh viễn các mẫu khỏi hàng đợi để sync lại"
                  >
                    <Trash2 size={14} /> Xóa hẳn ({selectedIds.size})
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={busy || selectedReadyIds.length === 0}
                onClick={() => void handleBatchAction("approve", selectedReadyIds)}
                className="btn-primary inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50"
              >
                <Rocket size={14} /> Approve → Wizard ({selectedReadyIds.length}
                {selectedReadyVariants > 0 ? ` · ${selectedReadyVariants} var` : ""})
              </button>
              <button
                type="button"
                disabled={busy || selectedReadyIds.length === 0}
                onClick={() =>
                  void handleBatchAction("approve", selectedReadyIds, { autoPublish: true })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                title="Duyệt mẫu, ghép mockup và tự động đẩy Printify + Shopify ngay khi ghép xong (tự dừng nếu vượt quota)"
              >
                <Zap size={14} /> Tự Publish ngay ({selectedReadyIds.length})
              </button>
            </div>
          </div>

          {lastSyncErrors.length > 0 && (
            <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-900">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-bold">
                  <AlertTriangle size={14} />
                  <span>Cảnh báo đồng bộ Lark / Trello / Drive ({lastSyncErrors.length} mẫu):</span>
                </div>
                <button
                  type="button"
                  onClick={() => setLastSyncErrors([])}
                  className="rounded p-0.5 hover:bg-amber-200/60"
                  title="Đóng thông báo"
                >
                  <X size={14} />
                </button>
              </div>
              <ul className="list-disc space-y-1 pl-5">
                {lastSyncErrors.map((msg, idx) => (
                  <li key={`${idx}-${msg}`}>{msg}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Grid */}
          {filteredItems.length === 0 ? (
            <div className="card p-10 text-center text-sm text-[var(--text-secondary)]">
              Chưa có mẫu nào trong bộ lọc này. Bấm <strong>Nạp Designs mới vào Queue</strong> để đưa design vào hàng đợi duyệt lô.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {filteredItems.map((item) => {
                const isSelected = selectedIds.has(item.id);
                const isEditable = item.status !== "APPROVED" && item.status !== "REJECTED";
                const tpl = item.templateId ? templateById.get(item.templateId) : null;
                const sizeCount = tpl?.enabledSizes.length || 8;
                const margin = (item.retailPriceUsd - item.costPriceUsd).toFixed(2);
                const thumbKey = item.design.previewPath || item.design.storagePath;
                const gates = item.gates || {
                  dpi: "pass",
                  trim: "pass",
                  trademark: "pass",
                  pair: "pass",
                  mockup: "pass",
                };

                return (
                  <article
                    key={item.id}
                    className={`card flex flex-col overflow-hidden ${
                      isSelected ? "ring-2 ring-emerald-500" : ""
                    }`}
                  >
                    {/* Card Top (click anywhere or Shift+Click to range-select) */}
                    <div
                      onClick={(e) => {
                        if (!isEditable) return;
                        toggleItemSelection(item, e.shiftKey);
                      }}
                      title={
                        isEditable
                          ? "Bấm để chọn (giữ Shift + bấm để chọn nhanh nhiều mẫu liên tiếp)"
                          : undefined
                      }
                      className={`flex items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5 select-none ${
                        isEditable ? "cursor-pointer hover:bg-[var(--bg-secondary)]" : ""
                      }`}
                    >
                      <div className="flex items-center gap-2 text-xs font-bold">
                        <input
                          type="checkbox"
                          disabled={!isEditable}
                          checked={isSelected}
                          onChange={() => {}}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleItemSelection(item, e.shiftKey);
                          }}
                        />
                        <code className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5">
                          {item.sheetRowKey}
                        </code>
                        {item.flowType === "AI_UPSCALE" && (
                          <span
                            title={item.scaleMetadata?.summary || "Scale 0-token lên 4200×4800 @ 300 DPI (căn sát lề trên)"}
                            className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-bold text-indigo-700"
                          >
                            AI · 4200×4800 Sát lề trên
                          </span>
                        )}
                      </div>

                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                          item.status === "READY_DRAFT"
                            ? "bg-emerald-500/15 text-emerald-700"
                            : item.status === "FLAGGED"
                              ? "bg-amber-500/15 text-amber-700"
                              : item.status === "BLOCKED"
                                ? "bg-red-500/15 text-red-700"
                                : "bg-[var(--bg-tertiary)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {item.status === "READY_DRAFT"
                          ? "Shopify Draft · Pass 100%"
                          : item.status === "FLAGGED"
                            ? "Cờ vàng"
                            : item.status === "BLOCKED"
                              ? "Bị chặn"
                              : item.status === "APPROVED"
                                ? "Đã duyệt"
                                : "Đã từ chối"}
                      </span>
                    </div>

                    {/* Visual & Colors (live design overlaid on store shirt mockup) */}
                    {(() => {
                      const activeColor =
                        previewColorByItemId[item.id] &&
                        item.selectedColors.includes(previewColorByItemId[item.id])
                          ? previewColorByItemId[item.id]
                          : item.selectedColors[0] || "";
                      const activeColorMeta = colorByName.get(activeColor);
                      const shirtHex = activeColorMeta?.hex || "#e5e7eb";
                      const useDarkArtwork =
                        activeColorMeta?.tone === "dark" && Boolean(item.darkDesign);
                      const activeDesignThumbKey = useDarkArtwork
                        ? item.darkDesign!.previewPath || item.darkDesign!.storagePath
                        : thumbKey;
                      const mockupMap =
                        (item.templateId && data?.mockupByTemplate?.[item.templateId]) ||
                        data?.mockupByColor ||
                        {};
                      const mockup =
                        (activeColor ? mockupMap[activeColor.trim().toLowerCase()] : undefined) ??
                        mockupMap.__default__;
                      const region = mockup?.region;
                      const refW = region?.imageWidth || mockup?.width || 1000;
                      const refH = region?.imageHeight || mockup?.height || 1000;
                      const overlayStyle = region
                        ? {
                            left: `${(region.x / refW) * 100}%`,
                            top: `${(region.y / refH) * 100 + activeStoreTopDropPct}%`,
                            width: `${(region.width / refW) * 100}%`,
                            height: `${(region.height / refH) * 100}%`,
                          }
                        : { left: "30%", top: `${22 + activeStoreTopDropPct}%`, width: "40%", height: "42%" };

                      return (
                        <div className="p-3.5 pb-2">
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => setLightboxItem(item)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setLightboxItem(item);
                              }
                            }}
                            title="Bấm để phóng to xem rõ mockup & design"
                            className="group relative flex aspect-square max-h-56 w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]"
                          >
                            {mockup ? (
                              <div
                                className="relative h-full max-w-full"
                                style={{ aspectRatio: `${mockup.width} / ${mockup.height}` }}
                              >
                                <img
                                  src={mockup.url}
                                  alt={`${activeColor || "Shirt"} mockup`}
                                  className="h-full w-full object-contain"
                                />
                                <div
                                  className="pointer-events-none absolute flex items-start justify-center"
                                  style={overlayStyle}
                                >
                                  <img
                                    src={`/api/files/${activeDesignThumbKey}`}
                                    alt={useDarkArtwork ? item.darkDesign!.name : item.design.name}
                                    className="max-h-full max-w-full object-contain object-top"
                                  />
                                </div>
                              </div>
                            ) : (
                              <div className="relative flex h-full w-full items-center justify-center p-2">
                                <svg
                                  viewBox="0 0 240 240"
                                  className="h-full w-full max-w-[210px] drop-shadow-sm"
                                  aria-hidden="true"
                                >
                                  <path
                                    d="M72 30 L92 22 C102 36 138 36 148 22 L168 30 L214 66 L192 104 L172 92 L172 216 L68 216 L68 92 L48 104 L26 66 Z"
                                    fill={shirtHex}
                                    stroke="rgba(0,0,0,0.16)"
                                    strokeWidth="2.5"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                                <div className="pointer-events-none absolute left-[32%] top-[25.5%] flex h-[40%] w-[36%] items-start justify-center">
                                  <img
                                    src={`/api/files/${activeDesignThumbKey}`}
                                    alt={useDarkArtwork ? item.darkDesign!.name : item.design.name}
                                    className="max-h-full max-w-full object-contain object-top"
                                  />
                                </div>
                              </div>
                            )}
                            <span className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-md bg-neutral-900/80 px-2 py-0.5 text-[10px] font-bold text-lime-300">
                              <ShieldCheck size={11} /> {activeColor || "Tool Mockup"}
                              {item.darkDesign ? (useDarkArtwork ? " · ver tối" : " · ver sáng") : ""}
                            </span>
                            {item.darkDesign && (
                              <span className="absolute top-2 left-2 rounded-md bg-emerald-600/90 px-2 py-0.5 text-[10px] font-bold text-white">
                                Cặp Sáng + Tối
                              </span>
                            )}
                            {item.autoTrimmed && (
                              <span className="absolute top-2 right-2 rounded-md bg-neutral-900/75 px-2 py-0.5 text-[10px] font-bold text-white">
                                Auto-Trim
                              </span>
                            )}
                            <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-neutral-900/75 px-2 py-0.5 text-[10px] font-semibold text-white opacity-0 transition group-hover:opacity-100">
                              <ZoomIn size={11} /> Phóng to
                            </span>
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                            {item.selectedColors.slice(0, 10).map((cName) => {
                              const meta = colorByName.get(cName);
                              const isPreviewActive = cName === activeColor;
                              return (
                                <button
                                  key={cName}
                                  type="button"
                                  title={`Xem mockup màu ${cName}`}
                                  onClick={() =>
                                    setPreviewColorByItemId((prev) => ({
                                      ...prev,
                                      [item.id]: cName,
                                    }))
                                  }
                                  className={`h-4 w-4 rounded-full border transition ${
                                    isPreviewActive
                                      ? "scale-110 border-emerald-600 ring-2 ring-emerald-500/40"
                                      : "border-black/20 hover:scale-110"
                                  }`}
                                  style={{ backgroundColor: meta?.hex || "#9ca3af" }}
                                />
                              );
                            })}
                            {item.selectedColors.length > 10 && (
                              <span className="text-[11px] font-bold text-[var(--text-secondary)]">
                                +{item.selectedColors.length - 10}
                              </span>
                            )}
                            {isEditable && (
                              <button
                                type="button"
                                onClick={() => openEditModal(item)}
                                className="rounded-full border border-dashed border-emerald-600 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-bold text-emerald-700 hover:bg-emerald-500/20"
                              >
                                + Màu
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Body */}
                    <div className="flex flex-1 flex-col gap-2 px-3.5 pb-3">
                      <h3 className="line-clamp-2 text-sm font-bold leading-snug" title={item.title}>
                        {item.title}
                      </h3>
                      <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
                        <span>
                          {tpl?.name || "T-shirt"} · {item.selectedColors.length} màu ·{" "}
                          {item.selectedColors.length * sizeCount} var
                        </span>
                        <span className="font-bold text-emerald-600">Lãi +${margin}</span>
                      </div>
                      {(item.sheetNote || item.scaleMetadata?.summary) && (
                        <div className="truncate text-[11px] text-[var(--text-secondary)]">
                          {item.sheetNote ? `Note: ${item.sheetNote}` : ""}
                          {item.sheetNote && item.scaleMetadata?.summary ? " · " : ""}
                          {item.scaleMetadata?.summary || ""}
                        </div>
                      )}

                      {/* Compact SEO Content Preview (click to open SEO & Color modal) */}
                      <div
                        role={isEditable ? "button" : undefined}
                        tabIndex={isEditable ? 0 : undefined}
                        onClick={() => {
                          if (isEditable) openEditModal(item);
                        }}
                        onKeyDown={(e) => {
                          if (isEditable && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            openEditModal(item);
                          }
                        }}
                        title={isEditable ? "Bấm để sửa SEO Content & Bộ màu" : undefined}
                        className={`rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] p-2 text-[11px] ${
                          isEditable ? "cursor-pointer transition hover:border-indigo-400/70" : ""
                        }`}
                      >
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="font-bold">
                            {item.aiGenerated ? "✓ AI SEO Content" : "SEO Content (mẫu)"} ·{" "}
                            {(item.tags || []).length} tags · {(item.collections || []).length} col
                          </span>
                          {isEditable && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleGenerateAiSeo([item.id]);
                              }}
                              className="inline-flex items-center gap-1 font-bold text-indigo-600 hover:underline disabled:opacity-50"
                            >
                              <Sparkles size={11} /> Sync AI SEO
                            </button>
                          )}
                        </div>
                        <div className="line-clamp-2 text-[var(--text-secondary)]">
                          {(item.descriptionHtml || "").replace(/<[^>]+>/g, " ").trim() ||
                            "Chưa có SEO Description — bấm Sync AI SEO hoặc Sửa mẫu."}
                        </div>
                      </div>

                      {/* Pre-flight Gate Chips */}
                      <div className="flex flex-wrap gap-1">
                        {[
                          { label: item.design.dpi ? `${item.design.dpi} DPI` : "DPI", st: gates.dpi },
                          { label: "Auto-Trim", st: gates.trim },
                          { label: "Trademark", st: gates.trademark },
                          { label: "Màu/Sáng-Tối", st: gates.pair },
                          { label: "0 ảnh Printify", st: gates.mockup },
                        ].map((g) => (
                          <span
                            key={g.label}
                            className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-bold ${
                              g.st === "pass"
                                ? "bg-emerald-500/10 text-emerald-700"
                                : g.st === "warn"
                                  ? "bg-amber-500/15 text-amber-700"
                                  : "bg-red-500/15 text-red-700"
                            }`}
                          >
                            {g.st === "pass" ? "✓" : g.st === "warn" ? "!" : "✕"} {g.label}
                          </span>
                        ))}
                      </div>

                      {gates.returnedReason && item.status === "READY_DRAFT" && (
                        <div className="rounded-lg border border-sky-300 bg-sky-50 px-2.5 py-2 text-[11px] text-sky-900">
                          <span className="font-bold">↩ Chưa được list:</span> {gates.returnedReason}
                        </div>
                      )}

                      {item.issueMessage && (item.status === "FLAGGED" || item.status === "BLOCKED") && (
                        <div
                          className={`rounded-lg border p-2.5 text-xs ${
                            item.status === "BLOCKED"
                              ? "border-red-300 bg-red-50 text-red-800"
                              : "border-amber-300 bg-amber-50 text-amber-900"
                          }`}
                        >
                          <div className="flex items-start gap-1.5">
                            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                            <span>{item.issueMessage}</span>
                          </div>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {item.issueType === "trademark" && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void handleSinglePatch(
                                    item.id,
                                    { action: "fix_trademark" },
                                    "Đã xóa từ khóa bản quyền & re-check!",
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white"
                              >
                                <Wand2 size={12} /> Xóa từ cấm &amp; Re-check
                              </button>
                            )}
                            {item.issueType === "missing_dark_pair" && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void handleSinglePatch(
                                    item.id,
                                    { action: "fix_light_colors" },
                                    "Đã lọc giữ màu áo sáng!",
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white"
                              >
                                <Palette size={12} /> Lọc giữ áo sáng
                              </button>
                            )}
                            {item.status === "FLAGGED" && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  void handleSinglePatch(
                                    item.id,
                                    { action: "ignore_warning" },
                                    "Đã bỏ qua cảnh báo — mẫu sẵn sàng duyệt!",
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-amber-400 bg-white px-2.5 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-100"
                              >
                                <CheckCircle2 size={12} /> Bỏ qua cảnh báo
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Footer */}
                    <div className="flex items-center gap-1.5 border-t border-[var(--border)] bg-[var(--bg-secondary)] px-3.5 py-2.5">
                      {item.status === "READY_DRAFT" ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleBatchAction("approve", [item.id])}
                            className="btn-primary flex flex-1 items-center justify-center gap-1 rounded-lg py-1.5 text-xs font-semibold"
                          >
                            <Check size={14} /> Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditModal(item)}
                            className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-1.5"
                            title="Sửa tiêu đề, giá & bộ màu"
                          >
                            <Edit3 size={14} />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleSinglePatch(item.id, { action: "reject" }, "Đã từ chối mẫu")
                            }
                            className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-1.5"
                            title="Từ chối"
                          >
                            <Ban size={14} />
                          </button>
                        </>
                      ) : item.status === "APPROVED" ? (
                        <>
                          {item.wizardDraftId ? (
                            <Link
                              href={`/wizard/${item.wizardDraftId}/step-5`}
                              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 text-xs font-semibold"
                            >
                              <ExternalLink size={13} /> Mở Wizard Review (Step 5)
                            </Link>
                          ) : (
                            <span className="flex-1 text-center text-xs text-[var(--text-secondary)]">
                              Đã duyệt
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleBatchAction("delete", [item.id])}
                            className="inline-flex items-center justify-center rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-500/20 disabled:opacity-50"
                            title="Xóa mẫu này khỏi Auto Queue (và bản nháp Wizard chưa publish)"
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      ) : item.status === "REJECTED" ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleSinglePatch(item.id, { action: "restore" }, "Đã khôi phục mẫu")
                            }
                            className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 text-xs font-semibold"
                          >
                            Khôi phục
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleBatchAction("delete", [item.id])}
                            className="inline-flex items-center justify-center rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-500/20 disabled:opacity-50"
                            title="Xóa vĩnh viễn khỏi hàng đợi"
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => openEditModal(item)}
                            className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 text-xs font-semibold"
                          >
                            <Edit3 size={13} /> Sửa mẫu / Màu
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleSinglePatch(item.id, { action: "reject" }, "Đã từ chối mẫu")
                            }
                            className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-1.5"
                          >
                            <Ban size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : activeTab === "published" ? (
        <div className="space-y-4">
          {publishedItems.length === 0 ? (
            <div className="card p-10 text-center text-sm text-[var(--text-secondary)]">
              Chưa có mẫu nào publish thành công từ Auto Queue trong store này.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {publishedItems.map((item) => {
                const tpl = item.templateId ? templateById.get(item.templateId) : null;
                const sizeCount = tpl?.enabledSizes.length || 8;
                const thumbKey = item.design.previewPath || item.design.storagePath;
                const activeColor = previewColorByItemId[item.id] || item.selectedColors[0] || "";
                const activeColorMeta = colorByName.get(activeColor);
                const useDarkArtwork = activeColorMeta?.tone === "dark" && Boolean(item.darkDesign);
                const activeDesignThumbKey = useDarkArtwork
                  ? item.darkDesign!.previewPath || item.darkDesign!.storagePath
                  : thumbKey;
                const mockupMap =
                  (item.templateId && data?.mockupByTemplate?.[item.templateId]) ||
                  data?.mockupByColor ||
                  {};
                const mockup =
                  (activeColor ? mockupMap[activeColor.trim().toLowerCase()] : undefined) ??
                  mockupMap.__default__;
                const region = mockup?.region;
                const refW = region?.imageWidth || mockup?.width || 1000;
                const refH = region?.imageHeight || mockup?.height || 1000;
                const overlayStyle = region
                  ? {
                      left: `${(region.x / refW) * 100}%`,
                      top: `${(region.y / refH) * 100 + activeStoreTopDropPct}%`,
                      width: `${(region.width / refW) * 100}%`,
                      height: `${(region.height / refH) * 100}%`,
                    }
                  : { left: "30%", top: `${22 + activeStoreTopDropPct}%`, width: "40%", height: "42%" };

                return (
                  <article key={item.id} className="card flex flex-col overflow-hidden">
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 py-2.5">
                      <code className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 text-xs font-bold">
                        {item.sheetRowKey}
                      </code>
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                        <CheckCircle2 size={12} /> Đã list xong
                      </span>
                    </div>

                    <div className="p-3.5 pb-2">
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => setLightboxItem(item)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setLightboxItem(item);
                          }
                        }}
                        className="group relative flex aspect-square max-h-56 w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]"
                      >
                        {mockup ? (
                          <div
                            className="relative h-full max-w-full"
                            style={{ aspectRatio: `${mockup.width} / ${mockup.height}` }}
                          >
                            <img
                              src={mockup.url}
                              alt={`${activeColor || "Shirt"} mockup`}
                              className="h-full w-full object-contain"
                            />
                            <div
                              className="pointer-events-none absolute flex items-start justify-center"
                              style={overlayStyle}
                            >
                              <img
                                src={`/api/files/${activeDesignThumbKey}`}
                                alt={item.title}
                                className="max-h-full max-w-full object-contain object-top"
                              />
                            </div>
                          </div>
                        ) : (
                          <img
                            src={`/api/files/${activeDesignThumbKey}`}
                            alt={item.title}
                            className="max-h-full max-w-full object-contain p-4"
                          />
                        )}
                        <span className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-neutral-900/75 px-2 py-0.5 text-[10px] font-semibold text-white opacity-0 transition group-hover:opacity-100">
                          <ZoomIn size={11} /> Phóng to
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-1 flex-col gap-1.5 px-3.5 pb-3">
                      <h3 className="line-clamp-2 text-sm font-bold leading-snug">{item.title}</h3>
                      <div className="text-xs text-[var(--text-secondary)]">
                        {tpl?.name || "T-shirt"} · {item.selectedColors.length} màu ·{" "}
                        {item.selectedColors.length * sizeCount} var
                        {item.publishedAt
                          ? ` · ${new Date(item.publishedAt).toLocaleString("vi-VN")}`
                          : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 border-t border-[var(--border)] bg-[var(--bg-secondary)] px-3.5 py-2.5">
                      {item.publishedListingId ? (
                        <Link
                          href={`/listings/${item.publishedListingId}`}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-500/20"
                        >
                          <ExternalLink size={13} /> Xem Listing đã publish
                        </Link>
                      ) : item.wizardDraftId ? (
                        <Link
                          href={`/wizard/${item.wizardDraftId}/step-5`}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 text-xs font-semibold"
                        >
                          <ExternalLink size={13} /> Xem Wizard Step 5
                        </Link>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* TAB 2: Catalog Coverage & Expansion (checked directly against Shopify store) */
        <div className="space-y-3">
          {/* Search, Filter & Live Shopify Refresh Bar */}
          <div className="card flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="relative min-w-[240px] flex-1">
              <Search
                size={15}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-secondary)]"
              />
              <input
                type="text"
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                placeholder="Tìm kiếm mẫu theo tên thiết kế, tiêu đề, catalog, Printify ID..."
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] py-1.5 pr-3 pl-9 text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setWinnerPasteOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 ${
                  winnerPasteOpen || pastedWinnerLines.length > 0
                    ? "border-indigo-500 bg-indigo-500/15 text-indigo-700"
                    : "border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--bg-secondary)]"
                }`}
              >
                <span>📋 Dán list Winner</span>
                {pastedWinnerLines.length > 0 && (
                  <span className="rounded-full bg-indigo-600 px-1.5 text-[10px] text-white">
                    {pastedWinnerLines.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setCatalogFilter("hot30d")}
                className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 ${
                  catalogFilter === "hot30d"
                    ? "border-orange-500 bg-orange-500/15 text-orange-700"
                    : hotScalableWinners.length > 0
                      ? "border-orange-400/60 bg-orange-500/5 text-orange-700 hover:bg-orange-500/15"
                      : "border-[var(--border)] text-[var(--text-secondary)]"
                }`}
                title="Rolling 30 ngày gần nhất từ Shopify: lọc mẫu đạt ngưỡng sale nhưng chưa đủ catalog"
              >
                <span>
                  🔥 Gợi ý Scale (≥{hotSaleMin} áo / 30d) ({hotScalableWinners.length})
                </span>
              </button>

              {catalogFilter === "hot30d" && (
                <label className="inline-flex items-center gap-1 rounded-full border border-orange-400/50 bg-orange-500/5 px-2.5 py-0.5 text-[11px] font-semibold text-orange-800">
                  <span>Ngưỡng:</span>
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={hotSaleMin}
                    onChange={(e) => {
                      const next = Number.parseInt(e.target.value, 10);
                      setHotSaleMin(Number.isFinite(next) && next >= 1 ? next : 1);
                    }}
                    className="w-12 rounded border border-orange-300 bg-[var(--bg-primary)] px-1.5 py-0.5 text-center text-[11px] font-bold text-orange-900"
                  />
                  <span>áo/30d</span>
                </label>
              )}

              {[
                { key: "missing" as const, label: `Thiếu catalog (${scalableWinners.length})` },
                { key: "single" as const, label: `Mới có 1 catalog (${singleCatalogWinners.length})` },
                { key: "all" as const, label: `Tất cả (${winners.length})` },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setCatalogFilter(f.key)}
                  className={`rounded-full border px-3 py-1 ${
                    catalogFilter === f.key
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                      : "border-[var(--border)] text-[var(--text-secondary)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}

              <button
                type="button"
                disabled={refreshingLive || !storeId}
                onClick={async () => {
                  if (!storeId) return;
                  setRefreshingLive(true);
                  try {
                    await fetchQueue(storeId, {
                      silent: true,
                      refreshCatalog: true,
                      refreshQuota: true,
                    });
                    toast.success("Đã quét lại danh sách catalog trực tiếp từ Shopify!");
                  } finally {
                    setRefreshingLive(false);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/50 bg-emerald-500/10 px-3 py-1 text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50"
              >
                <RefreshCw size={12} className={refreshingLive ? "animate-spin" : ""} />
                <span>Check trực tiếp Shopify</span>
              </button>
            </div>
          </div>

          {/* Paste Winner List Panel */}
          {winnerPasteOpen && (
            <div className="card space-y-2 border-indigo-500/30 bg-indigo-500/5 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-indigo-800">
                  📋 Dán danh sách tên mẫu bán chạy (mỗi dòng 1 tên — copy từ Shopify / Excel / Lark)
                </span>
                <div className="flex items-center gap-2">
                  {pastedWinnerLines.length > 0 && (
                    <span className="font-semibold text-emerald-700">
                      Khớp {filteredCatalogWinners.length} mẫu (từ {pastedWinnerLines.length} dòng)
                    </span>
                  )}
                  {winnerPasteText && (
                    <button
                      type="button"
                      onClick={() => setWinnerPasteText("")}
                      className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-0.5 font-semibold text-[var(--text-secondary)] hover:text-red-600"
                    >
                      Xóa list
                    </button>
                  )}
                </div>
              </div>
              <textarea
                rows={4}
                value={winnerPasteText}
                onChange={(e) => setWinnerPasteText(e.target.value)}
                placeholder={"Ví dụ:\nPatchwork Santa Claus T-shirt\nDesert Wildlife T-shirt\nOrder of the Seam Ripper"}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-2.5 text-xs"
              />
              {unmatchedPastedLines.length > 0 && (
                <div className="text-[11px] text-amber-700">
                  ⚠ Không tìm thấy trên Shopify ({unmatchedPastedLines.length} dòng):{" "}
                  {unmatchedPastedLines.slice(0, 5).join(", ")}
                  {unmatchedPastedLines.length > 5 ? ` và ${unmatchedPastedLines.length - 5} dòng khác` : ""}
                </div>
              )}
            </div>
          )}

          {/* Quick Missing-Catalog Filter Pills */}
          {missingCountByTemplate.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 px-1 text-xs font-semibold">
              <span className="text-[var(--text-secondary)]">Lọc theo áo còn thiếu:</span>
              <button
                type="button"
                onClick={() => setCatalogMissingTplFilter("ALL")}
                className={`rounded-full border px-2.5 py-0.5 ${
                  catalogMissingTplFilter === "ALL"
                    ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                    : "border-[var(--border)] text-[var(--text-secondary)]"
                }`}
              >
                Tất cả
              </button>
              {missingCountByTemplate.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setCatalogMissingTplFilter(t.id)}
                  className={`rounded-full border px-2.5 py-0.5 ${
                    catalogMissingTplFilter === t.id
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                      : "border-[var(--border)] text-[var(--text-secondary)]"
                  }`}
                >
                  Thiếu {t.name} ({t.count})
                </button>
              ))}
            </div>
          )}

          {/* Bulk Selection & Scale Action Bar */}
          {filteredCatalogWinners.length > 0 && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2 font-semibold">
                  <button
                    type="button"
                    onClick={() => {
                      const pageClonable = pagedCatalogWinners
                        .filter((w) => w.canClone !== false && w.availableTemplates.length > 0)
                        .map((w) => w.listingId);
                      setSelectedWinnerIds((prev) => {
                        const next = new Set(prev);
                        const allSelected =
                          pageClonable.length > 0 && pageClonable.every((id) => next.has(id));
                        for (const id of pageClonable) {
                          if (allSelected) next.delete(id);
                          else next.add(id);
                        }
                        return next;
                      });
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 hover:bg-[var(--bg-tertiary)]"
                  >
                    <CheckSquare size={13} /> Chọn trang này
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const allClonable = filteredCatalogWinners
                        .filter((w) => w.canClone !== false && w.availableTemplates.length > 0)
                        .map((w) => w.listingId);
                      if (allClonable.length === 0) {
                        toast.warning("Không có mẫu nào có sẵn design trong kết quả lọc hiện tại.");
                        return;
                      }
                      setSelectedWinnerIds(new Set(allClonable));
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-emerald-700 hover:bg-emerald-500/20"
                  >
                    Chọn tất cả có design ({filteredCatalogWinners.filter((w) => w.canClone !== false && w.availableTemplates.length > 0).length})
                  </button>
                  {selectedWinnerIds.size > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedWinnerIds(new Set());
                        setBulkTargetTplIds([]);
                      }}
                      className="text-[var(--text-secondary)] hover:underline"
                    >
                      Bỏ chọn ({selectedWinnerIds.size})
                    </button>
                  )}
                </div>
                {selectedClonableWinners.length === 0 && (
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    Mẹo: Tick chọn nhiều mẫu Winner để clone hàng loạt sang nhiều loại áo trong 1 lần bấm.
                  </span>
                )}
              </div>

              {selectedClonableWinners.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="font-bold text-emerald-700">
                      Đã chọn {selectedClonableWinners.length} mẫu → Mở rộng sang:
                    </span>
                    {bulkAvailableTemplates.map((tpl) => {
                      const active = bulkTargetTplIds.includes(tpl.id);
                      return (
                        <label
                          key={tpl.id}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 font-semibold ${
                            active
                              ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                              : "border-[var(--border)] bg-[var(--bg-primary)]"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setBulkTargetTplIds((prev) =>
                                checked ? [...prev, tpl.id] : prev.filter((id) => id !== tpl.id),
                              );
                            }}
                          />
                          <span>
                            {tpl.name} ({tpl.count})
                          </span>
                        </label>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    disabled={busy || bulkPlannedNewItemCount === 0}
                    onClick={() => void handleBulkCloneWinners()}
                    className="btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-bold disabled:opacity-50"
                  >
                    {bulkCloningProgress ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Đang lưu {bulkCloningProgress.done}/{bulkCloningProgress.total} mẫu...
                      </>
                    ) : (
                      <>
                        <Zap size={14} /> Lưu hàng loạt ({bulkPlannedNewItemCount} sản phẩm)
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}

          {data?.shopifyCatalogMeta && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[var(--text-secondary)]">
              <span>
                {data.shopifyCatalogMeta.ok ? (
                  <>
                    ✓ Đã đối chiếu trực tiếp{" "}
                    <strong>{data.shopifyCatalogMeta.totalProductsChecked.toLocaleString("vi-VN")} sản phẩm</strong>{" "}
                    trên store Shopify (cập nhật lúc{" "}
                    {new Date(data.shopifyCatalogMeta.checkedAt).toLocaleTimeString("vi-VN", {
                      timeZone: "Asia/Ho_Chi_Minh",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                    )
                    {data.sales30dMeta?.ok && (
                      <>
                        {" "}
                        · Quét{" "}
                        <strong>
                          {data.sales30dMeta.totalOrdersChecked.toLocaleString("vi-VN")} đơn
                        </strong>{" "}
                        trong {data.sales30dMeta.days} ngày gần nhất
                        {data.sales30dMeta.source === "db" ? " (DB local)" : ""}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    ⚠ Không đọc được trực tiếp từ Shopify ({data.shopifyCatalogMeta.error || "lỗi kết nối"}) — đang hiện dữ liệu local
                  </>
                )}
              </span>
              <span>
                Hiển thị{" "}
                {filteredCatalogWinners.length === 0
                  ? 0
                  : `${(safeCatalogPage - 1) * CATALOG_PAGE_SIZE + 1}–${Math.min(
                      safeCatalogPage * CATALOG_PAGE_SIZE,
                      filteredCatalogWinners.length,
                    )}`}{" "}
                / {filteredCatalogWinners.length.toLocaleString("vi-VN")} mẫu
                {catalogTotalPages > 1 ? ` · Trang ${safeCatalogPage}/${catalogTotalPages}` : ""}
              </span>
            </div>
          )}

          {filteredCatalogWinners.length === 0 ? (
            <div className="card p-10 text-center text-sm text-[var(--text-secondary)]">
              {catalogSearch.trim()
                ? `Không tìm thấy mẫu nào khớp "${catalogSearch}".`
                : "Không có mẫu nào đang thiếu catalog trong bộ lọc này."}
            </div>
          ) : (
            <>
              {pagedCatalogWinners.map((w) => {
                const picked = winnerPicks[w.listingId] ?? [];
                const existingList = w.existingTemplates ?? [];
                const totalCount =
                  w.totalTemplatesCount ?? existingList.length + w.availableTemplates.length;
                const missingCount = w.availableTemplates.length;
                const existingCount = existingList.length || w.existingTemplateIds.length;
                const shopifyNumericId = w.shopifyProductId?.replace(/\D+/g, "") || "";

                const isBulkSelected = selectedWinnerIds.has(w.listingId);
                const canBulkSelect = w.canClone !== false && missingCount > 0;

                return (
                  <div
                    key={w.listingId}
                    className={`card flex flex-wrap items-start justify-between gap-4 p-4 ${
                      isBulkSelected ? "border-emerald-500 ring-1 ring-emerald-500/30" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={isBulkSelected}
                        disabled={!canBulkSelect}
                        title={
                          canBulkSelect
                            ? "Chọn mẫu này để mở rộng catalog hàng loạt"
                            : missingCount === 0
                              ? "Mẫu đã đủ tất cả catalog"
                              : "Cần upload file design trước khi chọn hàng loạt"
                        }
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSelectedWinnerIds((prev) => {
                            const next = new Set(prev);
                            if (checked) next.add(w.listingId);
                            else next.delete(w.listingId);
                            return next;
                          });
                        }}
                        className="h-4 w-4 cursor-pointer accent-emerald-600 disabled:cursor-not-allowed disabled:opacity-40"
                      />
                      <span
                        className={`rounded-full px-2.5 py-0.5 font-bold ${
                          missingCount === 0
                            ? "bg-emerald-500/15 text-emerald-700"
                            : "bg-amber-500/15 text-amber-800"
                        }`}
                      >
                        {missingCount === 0
                          ? `✓ Đủ ${totalCount}/${totalCount} catalog`
                          : `Có ${existingCount}/${totalCount} catalog · Thiếu ${missingCount}`}
                      </span>
                      {(w.sales30dUnits ?? 0) > 0 && (
                        <span
                          className={`rounded-full px-2.5 py-0.5 font-bold ${
                            (w.sales30dUnits ?? 0) >= hotSaleMin && missingCount > 0
                              ? "bg-orange-500/15 text-orange-700"
                              : "bg-sky-500/15 text-sky-700"
                          }`}
                          title="Doanh số thực trong 30 ngày gần nhất (rolling 30 days, đã trừ đơn hủy/refund)"
                        >
                          {(w.sales30dUnits ?? 0) >= hotSaleMin && missingCount > 0 ? "🔥 " : ""}
                          {w.sales30dUnits} áo ({w.sales30dOrders ?? 0} đơn) · 30d
                        </span>
                      )}
                      {w.printifyProductId && (
                        <span className="text-[var(--text-secondary)]">
                          Printify #{w.printifyProductId}
                        </span>
                      )}
                      {shopifyNumericId && activeStoreDomain && (
                        <a
                          href={`https://${activeStoreDomain}/admin/products/${shopifyNumericId}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:underline"
                        >
                          Shopify <ExternalLink size={11} />
                        </a>
                      )}
                    </div>
                    <div className="font-bold">{w.title}</div>

                    {existingList.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="font-semibold text-[var(--text-secondary)]">Đã có:</span>
                        {existingList.map((t) => (
                          <span
                            key={t.id}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 font-medium text-emerald-700"
                          >
                            ✓ {t.name}
                            {t.onShopify ? " (Shopify)" : ""}
                          </span>
                        ))}
                      </div>
                    )}

                    {w.availableTemplates.length === 0 ? (
                      <div className="text-xs font-semibold text-emerald-600">
                        ✓ Đã có đầy đủ tất cả catalog cấu hình trong store.
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-xs font-semibold text-[var(--text-secondary)]">
                          Catalog còn thiếu:
                        </span>
                        {w.availableTemplates.map((tpl) => {
                          const checked = picked.includes(tpl.id);
                          return (
                            <label
                              key={tpl.id}
                              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold ${
                                checked
                                  ? "border-emerald-500 bg-emerald-500/15 text-emerald-700"
                                  : "border-[var(--border)] bg-[var(--bg-secondary)]"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const isChecked = e.target.checked;
                                  if (isChecked && w.canClone === false) {
                                    toast.warning(
                                      "Không tìm thấy sẵn design trong thư viện tool — vui lòng upload đúng file design để tiếp tục.",
                                    );
                                  }
                                  const next = isChecked
                                    ? [...picked, tpl.id]
                                    : picked.filter((x) => x !== tpl.id);
                                  setWinnerPicks((prev) => ({ ...prev, [w.listingId]: next }));
                                  if (isChecked) {
                                    const tplMeta = templateById.get(tpl.id);
                                    const availColors =
                                      tplMeta?.colors && tplMeta.colors.length > 0
                                        ? tplMeta.colors
                                        : (data?.allStoreColors ?? data?.storeColors ?? []);
                                    const maxCols = computeMaxColorsForSizes(
                                      tplMeta?.enabledSizes.length || 8,
                                    );
                                    const initialColors = availColors
                                      .slice(0, maxCols)
                                      .map((c) => c.name);
                                    setWinnerColorPicks((prev) => ({
                                      ...prev,
                                      [w.listingId]: {
                                        ...(prev[w.listingId] ?? {}),
                                        [tpl.id]: prev[w.listingId]?.[tpl.id] ?? initialColors,
                                      },
                                    }));
                                  }
                                }}
                              />
                              <span>{tpl.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {/* Inline color picker for each ticked catalog */}
                    {picked.length > 0 && w.canClone !== false && (
                      <div className="mt-2.5 space-y-2.5 rounded-xl border border-emerald-500/30 bg-[var(--bg-secondary)] p-3">
                        {picked.map((tplId) => {
                          const tplMeta = templateById.get(tplId);
                          const tplName =
                            tplMeta?.name ??
                            w.availableTemplates.find((t) => t.id === tplId)?.name ??
                            "Catalog";
                          const availColors =
                            tplMeta?.colors && tplMeta.colors.length > 0
                              ? tplMeta.colors
                              : (data?.allStoreColors ?? data?.storeColors ?? []);
                          const sizeCount = tplMeta?.enabledSizes.length || 8;
                          const maxCols = computeMaxColorsForSizes(sizeCount);
                          const chosenNames =
                            winnerColorPicks[w.listingId]?.[tplId] ??
                            availColors.slice(0, maxCols).map((c) => c.name);
                          const chosenSet = new Set(chosenNames);

                          const setColorsForTpl = (nextList: string[]) => {
                            const safe = nextList.length > 0 ? nextList.slice(0, maxCols) : chosenNames;
                            setWinnerColorPicks((prev) => ({
                              ...prev,
                              [w.listingId]: {
                                ...(prev[w.listingId] ?? {}),
                                [tplId]: safe,
                              },
                            }));
                          };

                          return (
                            <div
                              key={tplId}
                              className="space-y-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-2.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="flex items-center gap-2 font-bold">
                                  <span>🎨 Màu cho {tplName}</span>
                                  <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                                    {chosenNames.length}/{maxCols} màu · {chosenNames.length * sizeCount} var
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setColorsForTpl(
                                        availColors.slice(0, maxCols).map((c) => c.name),
                                      )
                                    }
                                    className="rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--bg-secondary)]"
                                  >
                                    Chọn tất cả
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const lights = availColors
                                        .filter((c) => c.tone === "light")
                                        .slice(0, maxCols)
                                        .map((c) => c.name);
                                      if (lights.length > 0) setColorsForTpl(lights);
                                    }}
                                    className="rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--bg-secondary)]"
                                  >
                                    Chỉ áo sáng
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const darks = availColors
                                        .filter((c) => c.tone === "dark")
                                        .slice(0, maxCols)
                                        .map((c) => c.name);
                                      if (darks.length > 0) setColorsForTpl(darks);
                                    }}
                                    className="rounded border border-[var(--border)] px-2 py-0.5 hover:bg-[var(--bg-secondary)]"
                                  >
                                    Chỉ áo tối
                                  </button>
                                </div>
                              </div>

                              <div className="flex flex-wrap gap-1.5">
                                {availColors.map((c) => {
                                  const active = chosenSet.has(c.name);
                                  return (
                                    <button
                                      key={c.id}
                                      type="button"
                                      onClick={() => {
                                        if (active) {
                                          if (chosenNames.length <= 1) {
                                            toast.info("Cần giữ ít nhất 1 màu áo");
                                            return;
                                          }
                                          setColorsForTpl(chosenNames.filter((n) => n !== c.name));
                                        } else {
                                          if (chosenNames.length >= maxCols) {
                                            toast.warning(
                                              `Tối đa ${maxCols} màu (${maxCols * sizeCount} variants ≤ 100 Printify)`,
                                            );
                                            return;
                                          }
                                          setColorsForTpl([...chosenNames, c.name]);
                                        }
                                      }}
                                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                                        active
                                          ? "border-emerald-500 bg-emerald-500/15 text-emerald-800"
                                          : "border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-secondary)] opacity-65 hover:opacity-100"
                                      }`}
                                    >
                                      <span
                                        className="h-3 w-3 rounded-full border border-black/20"
                                        style={{ backgroundColor: c.hex }}
                                      />
                                      <span>{c.name}</span>
                                      {active && <Check size={11} className="text-emerald-700" />}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            Giữ nguyên Tags theo config Wizard · Tự đổi tên catalog trong Title &amp; SEO Description
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleCloneWinner(w)}
                            className="btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold disabled:opacity-50"
                          >
                            {busy ? (
                              <Loader2 size={14} className="animate-spin" />
                            ) : (
                              <Check size={14} />
                            )}
                            Lưu ({picked.length} catalog)
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {w.canClone === false ? (
                    <div className="flex flex-col items-end gap-2">
                      <div className="flex max-w-[320px] items-start gap-1.5 rounded-lg border border-amber-400/60 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600" />
                        <span>
                          <strong>Không tìm thấy sẵn design</strong> — upload riêng từng bản{" "}
                          <strong>Ver Sáng / Ver Tối</strong> hoặc chọn cùng lúc cả 2 file.
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <label
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border border-sky-400 bg-sky-50 px-2.5 py-1.5 text-xs font-bold text-sky-800 hover:bg-sky-100 ${
                            uploadingCatalogDesignId === w.listingId ? "pointer-events-none opacity-60" : ""
                          }`}
                          title="Upload bản thiết kế cho áo sáng màu (tự đặt tên _ver sang)"
                        >
                          <Upload size={12} />
                          <span>+ Ver Sáng</span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg"
                            className="hidden"
                            disabled={uploadingCatalogDesignId === w.listingId}
                            onChange={(e) => {
                              void handleUploadMissingCatalogDesign(w, e.target.files, "light");
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                        <label
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-500 bg-slate-800 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-slate-900 ${
                            uploadingCatalogDesignId === w.listingId ? "pointer-events-none opacity-60" : ""
                          }`}
                          title="Upload bản thiết kế cho áo tối màu (tự đặt tên _ver toi)"
                        >
                          <Upload size={12} />
                          <span>+ Ver Tối</span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg"
                            className="hidden"
                            disabled={uploadingCatalogDesignId === w.listingId}
                            onChange={(e) => {
                              void handleUploadMissingCatalogDesign(w, e.target.files, "dark");
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                        <label
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700 ${
                            uploadingCatalogDesignId === w.listingId ? "pointer-events-none opacity-60" : ""
                          }`}
                          title="Chọn cùng lúc 2 file có tên chứa ver sang / ver toi (hoặc light / dark)"
                        >
                          {uploadingCatalogDesignId === w.listingId ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Upload size={13} />
                          )}
                          <span>
                            {uploadingCatalogDesignId === w.listingId
                              ? "Đang upload..."
                              : "Upload cặp (2 file)"}
                          </span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg"
                            multiple
                            className="hidden"
                            disabled={uploadingCatalogDesignId === w.listingId}
                            onChange={(e) => {
                              void handleUploadMissingCatalogDesign(w, e.target.files, "auto");
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                      </div>
                    </div>
                  ) : (
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <button
                        type="button"
                        disabled={busy || picked.length === 0}
                        onClick={() => void handleCloneWinner(w)}
                        className="btn-primary inline-flex shrink-0 items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-50"
                      >
                        <Zap size={14} /> Lưu ({picked.length})
                      </button>
                      {w.darkDesignId ? (
                        <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700">
                          ✓ Đủ cặp Sáng + Tối
                        </span>
                      ) : (
                        <label
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border border-amber-400/70 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-800 hover:bg-amber-100 ${
                            uploadingCatalogDesignId === w.listingId ? "pointer-events-none opacity-60" : ""
                          }`}
                          title={
                            w.designPairStatus === "dark_only"
                              ? "Hiện mới có Ver Tối — bấm để upload thêm bản Ver Sáng"
                              : "Hiện mới có 1 bản — bấm để upload thêm bản Ver Tối cho áo tối màu"
                          }
                        >
                          {uploadingCatalogDesignId === w.listingId ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Upload size={11} />
                          )}
                          <span>
                            {w.designPairStatus === "dark_only"
                              ? "+ Thêm Ver Sáng"
                              : "+ Thêm Ver Tối"}
                          </span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg"
                            className="hidden"
                            disabled={uploadingCatalogDesignId === w.listingId}
                            onChange={(e) => {
                              void handleUploadMissingCatalogDesign(
                                w,
                                e.target.files,
                                w.designPairStatus === "dark_only" ? "light" : "dark",
                              );
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
              {catalogTotalPages > 1 && (
                <div className="card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                  <span className="text-[var(--text-secondary)]">
                    Trang <strong>{safeCatalogPage}</strong> / {catalogTotalPages} · Tổng{" "}
                    {filteredCatalogWinners.length.toLocaleString("vi-VN")} mẫu
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safeCatalogPage <= 1}
                      onClick={() => {
                        setCatalogPage((p) => Math.max(1, p - 1));
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 font-semibold hover:bg-[var(--bg-secondary)] disabled:opacity-40"
                    >
                      ← Trang trước
                    </button>
                    <button
                      type="button"
                      disabled={safeCatalogPage >= catalogTotalPages}
                      onClick={() => {
                        setCatalogPage((p) => Math.min(catalogTotalPages, p + 1));
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                      className="rounded-lg border border-[var(--border)] px-3 py-1.5 font-semibold hover:bg-[var(--bg-secondary)] disabled:opacity-40"
                    >
                      Trang sau →
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Modal: Edit Item & Customize Colors */}
      {editingItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingItem(null);
          }}
        >
          <div className="card max-h-[90vh] w-full max-w-3xl overflow-y-auto p-5">
            <div className="mb-4 flex items-center justify-between gap-2">
              <h2 className="text-lg font-bold">
                Sửa SEO Content &amp; Bộ màu — {editingItem.sheetRowKey}
              </h2>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleGenerateAiSeo([editingItem.id])}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-3 py-1.5 text-xs font-bold text-indigo-700 disabled:opacity-50"
                >
                  <Sparkles size={14} /> Tạo SEO bằng AI
                </button>
                <button
                  type="button"
                  onClick={() => setEditingItem(null)}
                  className="rounded-lg p-1 hover:bg-[var(--bg-tertiary)]"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="mb-1 flex justify-between text-xs font-semibold">
                  <span>Tiêu đề sản phẩm (SEO)</span>
                  <span className="text-[var(--text-secondary)]">{editTitle.length}/255</span>
                </label>
                <input
                  type="text"
                  maxLength={255}
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">Giá bán lẻ (USD)</label>
                <input
                  type="number"
                  step="0.01"
                  value={editPrice}
                  onChange={(e) => setEditPrice(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>
            </div>

            {/* SEO Description HTML */}
            <div className="mb-3">
              <label className="mb-1 block text-xs font-semibold">Mô tả SEO (HTML)</label>
              <textarea
                rows={4}
                value={editDescHtml}
                onChange={(e) => setEditDescHtml(e.target.value)}
                placeholder="<p>Mô tả chuẩn SEO cho sản phẩm...</p>"
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs"
              />
            </div>

            {/* Tags & Collections */}
            <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold">Tags ({editTags.length}/15)</label>
                <div className="mb-1.5 flex flex-wrap gap-1">
                  {editTags.map((tag, idx) => (
                    <span
                      key={`${tag}-${idx}`}
                      className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-tertiary)] px-2 py-0.5 text-[11px] font-medium"
                    >
                      {tag}
                      <button
                        type="button"
                        onClick={() => setEditTags((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-[var(--text-secondary)] hover:text-red-600"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={editTagInput}
                    onChange={(e) => setEditTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const val = editTagInput.trim();
                        if (val && !editTags.includes(val) && editTags.length < 15) {
                          setEditTags((prev) => [...prev, val]);
                          setEditTagInput("");
                        }
                      }
                    }}
                    placeholder="Thêm tag..."
                    className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const val = editTagInput.trim();
                      if (val && !editTags.includes(val) && editTags.length < 15) {
                        setEditTags((prev) => [...prev, val]);
                        setEditTagInput("");
                      }
                    }}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-semibold"
                  >
                    + Thêm
                  </button>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold">
                  Collections ({editCollections.length}/10)
                </label>
                <div className="mb-1.5 flex flex-wrap gap-1">
                  {editCollections.map((col, idx) => (
                    <span
                      key={`${col}-${idx}`}
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700"
                    >
                      {col}
                      <button
                        type="button"
                        onClick={() =>
                          setEditCollections((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="text-emerald-700 hover:text-red-600"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={editColInput}
                    onChange={(e) => setEditColInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const val = editColInput.trim();
                        if (val && !editCollections.includes(val) && editCollections.length < 10) {
                          setEditCollections((prev) => [...prev, val]);
                          setEditColInput("");
                        }
                      }
                    }}
                    placeholder="Thêm collection..."
                    className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const val = editColInput.trim();
                      if (val && !editCollections.includes(val) && editCollections.length < 10) {
                        setEditCollections((prev) => [...prev, val]);
                        setEditColInput("");
                      }
                    }}
                    className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs font-semibold"
                  >
                    + Thêm
                  </button>
                </div>
              </div>
            </div>

            {/* Alt Text */}
            <div className="mb-4">
              <label className="mb-1 flex justify-between text-xs font-semibold">
                <span>Alt Text (SEO)</span>
                <span className="text-[var(--text-secondary)]">{editAltText.length}/512</span>
              </label>
              <input
                type="text"
                maxLength={512}
                value={editAltText}
                onChange={(e) => setEditAltText(e.target.value)}
                placeholder="Mô tả ảnh chuẩn SEO..."
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs"
              />
            </div>

            {/* Color Picker Section */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-bold">
                  Bộ màu áo ({editColors.length}/{maxColorsForEdit} màu · tối đa 100 variants Printify)
                </div>
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setEditColors(
                        editingTemplateColors
                          .slice(0, maxColorsForEdit)
                          .map((c) => c.name),
                      )
                    }
                    className="rounded-md border border-emerald-500/50 bg-emerald-500/10 px-2.5 py-1 font-semibold text-emerald-700"
                  >
                    Mặc định Wizard
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditColors(
                        editingTemplateColors
                          .filter((c) => c.tone === "light")
                          .slice(0, maxColorsForEdit)
                          .map((c) => c.name),
                      )
                    }
                    className="rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 font-semibold"
                  >
                    Chỉ áo sáng
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setEditColors(
                        editingTemplateColors
                          .filter((c) => c.tone === "dark")
                          .slice(0, maxColorsForEdit)
                          .map((c) => c.name),
                      )
                    }
                    className="rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 font-semibold"
                  >
                    Chỉ áo tối
                  </button>
                </div>
              </div>

              {/* Selected chips */}
              <div className="mb-3 flex flex-wrap gap-1.5">
                {editColors.map((name) => {
                  const meta = colorByName.get(name);
                  return (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-[var(--bg-primary)] px-2.5 py-1 text-xs font-semibold"
                    >
                      <span
                        className="h-3 w-3 rounded-full border border-black/20"
                        style={{ backgroundColor: meta?.hex || "#9ca3af" }}
                      />
                      <span>{name}</span>
                      <button
                        type="button"
                        onClick={() => setEditColors((prev) => prev.filter((c) => c !== name))}
                        className="ml-0.5 text-[var(--text-secondary)] hover:text-red-600"
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </div>

              {/* Palette */}
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-semibold text-[var(--text-secondary)]">
                  {editingTemplate
                    ? `Thêm / bỏ màu từ bảng màu của ${editingTemplate.name}:`
                    : "Thêm / bỏ màu từ bảng màu của Store:"}
                </span>
                <div className="flex gap-1">
                  {(["all", "light", "dark"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setToneFilter(t)}
                      className={`rounded-full px-2.5 py-0.5 font-semibold ${
                        toneFilter === t
                          ? "bg-emerald-500/15 text-emerald-700"
                          : "text-[var(--text-secondary)]"
                      }`}
                    >
                      {t === "all" ? "Tất cả" : t === "light" ? "Áo sáng" : "Áo tối"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid max-h-48 grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
                {filteredPalette.map((c) => {
                  const active = editColors.includes(c.name);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        if (active) {
                          setEditColors((prev) => prev.filter((x) => x !== c.name));
                        } else {
                          if (editColors.length >= maxColorsForEdit) {
                            toast.error(`Tối đa ${maxColorsForEdit} màu (giới hạn 100 variants Printify)`);
                            return;
                          }
                          setEditColors((prev) => [...prev, c.name]);
                        }
                      }}
                      className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs font-semibold ${
                        active
                          ? "border-emerald-500 bg-emerald-500/15 text-emerald-800"
                          : "border-[var(--border)] bg-[var(--bg-primary)]"
                      }`}
                    >
                      <span
                        className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                        style={{ backgroundColor: c.hex }}
                      />
                      <span className="truncate">{c.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busy || !editTitle.trim() || editColors.length === 0}
                onClick={() =>
                  void handleSinglePatch(
                    editingItem.id,
                    {
                      action: "update",
                      title: editTitle.trim(),
                      descriptionHtml: editDescHtml,
                      tags: editTags,
                      collections: editCollections,
                      altText: editAltText.trim(),
                      retailPriceUsd: Number.parseFloat(editPrice) || 32.99,
                      selectedColors: editColors,
                    },
                    `Đã lưu SEO Content & ${editColors.length} màu!`,
                  )
                }
                className="btn-primary rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50"
              >
                Lưu thay đổi ({editColors.length} màu)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Batch Color Update */}
      {batchColorOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setBatchColorOpen(false);
          }}
        >
          <div className="card max-h-[90vh] w-full max-w-2xl overflow-y-auto p-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-lg font-bold">Đổi bộ màu hàng loạt ({selectedIds.size} mẫu)</h2>
              <button
                type="button"
                onClick={() => setBatchColorOpen(false)}
                className="rounded-lg p-1 hover:bg-[var(--bg-tertiary)]"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mb-3 inline-flex rounded-lg border border-[var(--border)] bg-[var(--bg-tertiary)] p-1 text-xs font-semibold">
              {[
                { key: "replace" as const, label: "Thay toàn bộ bộ màu" },
                { key: "add" as const, label: "Thêm màu" },
                { key: "remove" as const, label: "Bỏ màu" },
              ].map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setBatchColorMode(m.key)}
                  className={`rounded-md px-3 py-1.5 ${
                    batchColorMode === m.key
                      ? "bg-[var(--bg-primary)] shadow-sm"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <div className="grid max-h-56 grid-cols-2 gap-1.5 overflow-y-auto sm:grid-cols-3">
              {batchTemplateColors.map((c) => {
                const active = batchPickedColors.includes(c.name);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() =>
                      setBatchPickedColors((prev) =>
                        active ? prev.filter((x) => x !== c.name) : [...prev, c.name],
                      )
                    }
                    className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs font-semibold ${
                      active
                        ? "border-emerald-500 bg-emerald-500/15 text-emerald-800"
                        : "border-[var(--border)] bg-[var(--bg-primary)]"
                    }`}
                  >
                    <span
                      className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                      style={{ backgroundColor: c.hex }}
                    />
                    <span className="truncate">{c.name}</span>
                  </button>
                );
              })}
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBatchColorOpen(false)}
                className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busy || batchPickedColors.length === 0}
                onClick={() =>
                  void handleBatchAction("update_colors", [...selectedIds], {
                    colorMode: batchColorMode,
                    colors: batchPickedColors,
                  })
                }
                className="btn-primary rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50"
              >
                Áp dụng cho {selectedIds.size} mẫu
              </button>
            </div>
          </div>
        </div>
      )}

      {credsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setCredsOpen(false)}
        >
          <div
            className="card w-full max-w-lg p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold">Cấu hình Lark &amp; Trello</h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  Dùng chung cho tất cả các store (lưu mã hóa AES-256-GCM trong database, không cần SSH VPS).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCredsOpen(false)}
                className="rounded-md p-1 hover:bg-[var(--bg-tertiary)]"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveCredentials} className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold">
                  Lark App ID{" "}
                  {credsStatus?.isLarkConfigured && (
                    <span className="ml-1 font-normal text-emerald-600">(Đã cấu hình)</span>
                  )}
                </label>
                <input
                  type="text"
                  value={larkAppIdInput}
                  onChange={(e) => setLarkAppIdInput(e.target.value)}
                  placeholder="cli_xxxxxxxxxxxx"
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold">
                  Lark App Secret{" "}
                  {credsStatus?.hasLarkAppSecret && (
                    <span className="ml-1 font-normal text-emerald-600">(Đã lưu mã hóa)</span>
                  )}
                </label>
                <input
                  type="password"
                  value={larkAppSecretInput}
                  onChange={(e) => setLarkAppSecretInput(e.target.value)}
                  placeholder={
                    credsStatus?.hasLarkAppSecret
                      ? "Đã lưu mã hóa — để trống nếu không đổi"
                      : "Dán App Secret từ Lark Developer Console"
                  }
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>

              <div className="border-t border-[var(--border)] pt-3">
                <label className="mb-1 block text-xs font-semibold">
                  Trello API Key{" "}
                  {credsStatus?.hasTrelloApiKey && (
                    <span className="ml-1 font-normal text-emerald-600">(Đã lưu mã hóa)</span>
                  )}
                </label>
                <input
                  type="password"
                  value={trelloApiKeyInput}
                  onChange={(e) => setTrelloApiKeyInput(e.target.value)}
                  placeholder={
                    credsStatus?.hasTrelloApiKey
                      ? "Đã lưu mã hóa — để trống nếu không đổi"
                      : "Dán Khóa API từ Cấp quyền Trello"
                  }
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold">
                  Trello Token{" "}
                  {credsStatus?.hasTrelloToken && (
                    <span className="ml-1 font-normal text-emerald-600">(Đã lưu mã hóa)</span>
                  )}
                </label>
                <input
                  type="password"
                  value={trelloTokenInput}
                  onChange={(e) => setTrelloTokenInput(e.target.value)}
                  placeholder={
                    credsStatus?.hasTrelloToken
                      ? "Đã lưu mã hóa — để trống nếu không đổi"
                      : "Dán Token (ATTA...) từ Cấp quyền Trello"
                  }
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 text-sm"
                />
              </div>

              <div className="mt-4 flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCredsOpen(false)}
                  className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm font-medium"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={credsSaving}
                  className="btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-50"
                >
                  {credsSaving && <Loader2 size={14} className="animate-spin" />}
                  <span>Lưu cấu hình</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Lightbox: Full-size Mockup & Design Viewer */}
      {lightboxItem && (() => {
        const activeColor =
          previewColorByItemId[lightboxItem.id] &&
          lightboxItem.selectedColors.includes(previewColorByItemId[lightboxItem.id])
            ? previewColorByItemId[lightboxItem.id]
            : lightboxItem.selectedColors[0] || "";
        const activeColorMeta = colorByName.get(activeColor);
        const useDarkArtwork = activeColorMeta?.tone === "dark" && Boolean(lightboxItem.darkDesign);
        const activeDesignKey = useDarkArtwork
          ? lightboxItem.darkDesign!.previewPath || lightboxItem.darkDesign!.storagePath
          : lightboxItem.design.previewPath || lightboxItem.design.storagePath;
        const mockupMap =
          (lightboxItem.templateId && data?.mockupByTemplate?.[lightboxItem.templateId]) ||
          data?.mockupByColor ||
          {};
        const mockup =
          (activeColor ? mockupMap[activeColor.trim().toLowerCase()] : undefined) ??
          mockupMap.__default__;
        const region = mockup?.region;
        const refW = region?.imageWidth || mockup?.width || 1000;
        const refH = region?.imageHeight || mockup?.height || 1000;
        const overlayStyle = region
          ? {
              left: `${(region.x / refW) * 100}%`,
              top: `${(region.y / refH) * 100 + activeStoreTopDropPct}%`,
              width: `${(region.width / refW) * 100}%`,
              height: `${(region.height / refH) * 100}%`,
            }
          : { left: "30%", top: `${22 + activeStoreTopDropPct}%`, width: "40%", height: "42%" };

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
            onClick={(e) => {
              if (e.target === e.currentTarget) setLightboxItem(null);
            }}
          >
            <div className="card relative flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden p-4 shadow-2xl">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold">{lightboxItem.title}</h3>
                  <p className="text-xs text-[var(--text-secondary)]">
                    {lightboxItem.sheetRowKey} · {activeColor || "Mockup"}
                    {lightboxItem.darkDesign
                      ? useDarkArtwork
                        ? " · ver tối"
                        : " · ver sáng"
                      : ""}
                    {" · Nhấn Esc hoặc bấm ra ngoài để đóng"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setLightboxItem(null)}
                  className="rounded-lg p-1.5 hover:bg-[var(--bg-tertiary)]"
                  title="Đóng (Esc)"
                >
                  <X size={20} />
                </button>
              </div>

              <div className="relative flex min-h-[360px] flex-1 items-center justify-center overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-tertiary)]">
                {mockup ? (
                  <div
                    className="relative max-h-[68vh] max-w-full"
                    style={{ aspectRatio: `${mockup.width} / ${mockup.height}`, height: "68vh" }}
                  >
                    <img
                      src={mockup.url}
                      alt={`${activeColor || "Shirt"} mockup`}
                      className="h-full w-full object-contain"
                    />
                    <div
                      className="pointer-events-none absolute flex items-start justify-center"
                      style={overlayStyle}
                    >
                      <img
                        src={`/api/files/${activeDesignKey}`}
                        alt={lightboxItem.title}
                        className="max-h-full max-w-full object-contain object-top"
                      />
                    </div>
                  </div>
                ) : (
                  <img
                    src={`/api/files/${activeDesignKey}`}
                    alt={lightboxItem.title}
                    className="max-h-[68vh] max-w-full object-contain p-4"
                  />
                )}
              </div>

              {lightboxItem.selectedColors.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  {lightboxItem.selectedColors.map((cName) => {
                    const meta = colorByName.get(cName);
                    const isActive = cName === activeColor;
                    return (
                      <button
                        key={cName}
                        type="button"
                        onClick={() =>
                          setPreviewColorByItemId((prev) => ({
                            ...prev,
                            [lightboxItem.id]: cName,
                          }))
                        }
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition ${
                          isActive
                            ? "border-emerald-600 bg-emerald-500/15 text-emerald-700"
                            : "border-[var(--border)] bg-[var(--bg-primary)]"
                        }`}
                      >
                        <span
                          className="h-3 w-3 rounded-full border border-black/20"
                          style={{ backgroundColor: meta?.hex || "#9ca3af" }}
                        />
                        <span>{cName}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

"use client";

import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Image as ImageIcon,
  ListFilter,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

interface StoreOption {
  id: string;
  name: string;
  domain: string;
}

interface DesignRef {
  id: string;
  name: string;
  previewUrl: string | null;
  mode?: "light" | "dark" | null;
}

interface TemplateOption {
  id: string;
  name: string;
  blueprintTitle: string;
  garmentKind: string;
  mockupCount: number;
  coveredColorKeys: string[];
  hasGenericFallback: boolean;
}

interface ShopifySwapProduct {
  id: string;
  numericId: string;
  title: string;
  handle: string;
  productType: string;
  status: string;
  createdAt: string;
  featuredImageUrl: string | null;
  storefrontUrl: string;
  colors: string[];
  garmentKind: string;
  localListingId: string | null;
  suggestedTemplateId: string | null;
  matchedLightDesign: DesignRef | null;
  matchedDarkDesign: DesignRef | null;
}

interface SwapExecutionResult {
  shopifyProductId: string;
  productTitle: string;
  templateName: string;
  replacedColors: string[];
  skippedColors: string[];
  uploadedMediaCount: number;
  attachedVariantCount: number;
  preservedVariantCount: number;
  deletedOldMediaCount: number;
  preservedOldMediaCount: number;
  skuPreservedCount: number;
  dryRun: boolean;
}

interface RowOverride {
  templateId?: string;
  lightDesignId?: string | null;
  darkDesignId?: string | null;
}

interface Props {
  stores: StoreOption[];
  initialStoreId: string | null;
}

const GARMENT_FILTERS: Array<{ key: string; label: string }> = [
  { key: "all", label: "Tất cả" },
  { key: "tshirt", label: "T-shirt" },
  { key: "vneck", label: "V-neck" },
  { key: "long_sleeve", label: "Long Sleeve" },
  { key: "sweatshirt", label: "Sweatshirt" },
  { key: "tank", label: "Tank Top" },
  { key: "hoodie", label: "Hoodie" },
  { key: "womens_tshirt", label: "Women's Tee" },
  { key: "comfort_colors", label: "Comfort Colors" },
  { key: "other", label: "Khác" },
];

function normalizeColorKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function stripGarmentWordsForName(title: string): string {
  return title
    .replace(
      /\b(?:lady\s*v[\s-]*neck|v[\s-]*neck|long\s*sleeve|sweatshirt|crewneck|hoodie|tank\s*top|t[\s-]?shirt|tee|shirt)\b/gi,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

export default function ReplaceMockupsClient({ stores, initialStoreId }: Props) {
  const [storeId, setStoreId] = useState<string>(initialStoreId ?? "");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [showBulkInput, setShowBulkInput] = useState(false);
  const [bulkInputText, setBulkInputText] = useState("");
  const [activeBulkNames, setActiveBulkNames] = useState<string[]>([]);
  const [unmatchedNames, setUnmatchedNames] = useState<string[]>([]);
  const [garmentFilter, setGarmentFilter] = useState("all");
  const [designFilter, setDesignFilter] = useState<"all" | "ready" | "missing">("all");
  const [page, setPage] = useState(1);
  const [jumpPageInput, setJumpPageInput] = useState("1");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [products, setProducts] = useState<ShopifySwapProduct[]>([]);
  const [total, setTotal] = useState(0);
  const [totalShopifyProducts, setTotalShopifyProducts] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [garmentCounts, setGarmentCounts] = useState<Record<string, number>>({});
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [designs, setDesigns] = useState<DesignRef[]>([]);

  const [overrides, setOverrides] = useState<Record<string, RowOverride>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyProductIds, setBusyProductIds] = useState<Set<string>>(new Set());
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [rowResults, setRowResults] = useState<Record<string, SwapExecutionResult>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(
    null,
  );
  const [batchTemplateId, setBatchTemplateId] = useState<string>("");

  const designById = useMemo(() => new Map(designs.map((d) => [d.id, d])), [designs]);
  const templateById = useMemo(() => new Map(templates.map((t) => [t.id, t])), [templates]);

  const parsedBulkLineCount = useMemo(
    () =>
      bulkInputText
        .split(/\r?\n|;/)
        .map((s) => s.trim())
        .filter(Boolean).length,
    [bulkInputText],
  );

  const fetchProducts = useCallback(
    async (opts?: { refresh?: boolean; targetPage?: number; bulkNamesOverride?: string[] }) => {
      if (!storeId) return;
      setLoading(true);
      setError(null);
      const nextPage = opts?.targetPage ?? page;
      const bulkNamesToUse = opts?.bulkNamesOverride ?? activeBulkNames;
      try {
        let res: Response;
        if (bulkNamesToUse.length > 0) {
          res = await fetch("/api/mockups/replace/products", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              storeId,
              bulkNames: bulkNamesToUse,
              garment: garmentFilter,
              designFilter,
              page: nextPage,
              limit: 200,
              refresh: Boolean(opts?.refresh),
            }),
          });
        } else {
          const qs = new URLSearchParams({
            storeId,
            page: String(nextPage),
            limit: "20",
            garment: garmentFilter,
            designFilter,
          });
          if (searchQuery.trim()) qs.set("q", searchQuery.trim());
          if (opts?.refresh) qs.set("refresh", "1");
          res = await fetch(`/api/mockups/replace/products?${qs.toString()}`);
        }

        const json = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(json?.error || `Không tải được sản phẩm Shopify (HTTP ${res.status})`);
        }
        setProducts(json.products ?? []);
        setTotal(Number(json.total ?? 0));
        setTotalShopifyProducts(Number(json.totalShopifyProducts ?? 0));
        setTotalPages(Math.max(1, Number(json.totalPages ?? 1)));
        setPage(Number(json.page ?? nextPage));
        setJumpPageInput(String(json.page ?? nextPage));
        setGarmentCounts(json.garmentCounts ?? {});
        setUnmatchedNames(Array.isArray(json.unmatchedNames) ? json.unmatchedNames : []);
        setTemplates(json.templates ?? []);
        setDesigns(json.designs ?? []);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Lỗi tải danh sách sản phẩm";
        setError(msg);
      } finally {
        setLoading(false);
      }
    },
    [storeId, page, garmentFilter, designFilter, searchQuery, activeBulkNames],
  );

  useEffect(() => {
    void fetchProducts();
  }, [fetchProducts]);

  // Reset selections & overrides when switching store
  const prevStoreRef = useRef(storeId);
  useEffect(() => {
    if (prevStoreRef.current !== storeId) {
      prevStoreRef.current = storeId;
      setOverrides({});
      setSelectedIds(new Set());
      setRowResults({});
      setRowErrors({});
      setPage(1);
      setGarmentFilter("all");
      setDesignFilter("all");
      setBatchTemplateId("");
      setActiveBulkNames([]);
      setUnmatchedNames([]);
    }
  }, [storeId]);

  const getEffectiveTemplateId = useCallback(
    (product: ShopifySwapProduct): string => {
      return overrides[product.id]?.templateId ?? product.suggestedTemplateId ?? templates[0]?.id ?? "";
    },
    [overrides, templates],
  );

  const getEffectiveLightDesign = useCallback(
    (product: ShopifySwapProduct): DesignRef | null => {
      const ov = overrides[product.id];
      if (ov && "lightDesignId" in ov) {
        return ov.lightDesignId ? (designById.get(ov.lightDesignId) ?? null) : null;
      }
      return product.matchedLightDesign;
    },
    [overrides, designById],
  );

  const getEffectiveDarkDesign = useCallback(
    (product: ShopifySwapProduct): DesignRef | null => {
      const ov = overrides[product.id];
      if (ov && "darkDesignId" in ov) {
        return ov.darkDesignId ? (designById.get(ov.darkDesignId) ?? null) : null;
      }
      return product.matchedDarkDesign;
    },
    [overrides, designById],
  );

  const getColorCoverage = useCallback(
    (product: ShopifySwapProduct, templateId: string) => {
      const tpl = templateById.get(templateId);
      if (!tpl) {
        return { matched: [] as string[], missing: product.colors };
      }
      if (tpl.hasGenericFallback) {
        return { matched: product.colors, missing: [] as string[] };
      }
      const covered = new Set(tpl.coveredColorKeys);
      const matched: string[] = [];
      const missing: string[] = [];
      for (const c of product.colors) {
        if (covered.has(normalizeColorKey(c))) matched.push(c);
        else missing.push(c);
      }
      return { matched, missing };
    },
    [templateById],
  );

  async function handleInlineUpload(
    product: ShopifySwapProduct,
    mode: "light" | "dark" | "auto",
    files: FileList | null,
  ) {
    if (!files || files.length === 0 || !storeId) return;
    const key = `${product.id}:${mode}`;
    setUploadingKey(key);
    try {
      const baseTitle = stripGarmentWordsForName(product.title) || product.title;
      let uploadedLightId: string | undefined;
      let uploadedDarkId: string | undefined;
      const addedDesigns: DesignRef[] = [];

      for (const file of Array.from(files)) {
        const normalizedFile = file.name
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\.[^.]+$/, "")
          .toLowerCase();

        const isDark =
          mode === "dark" ||
          (mode === "auto" &&
            (/(?:^|[\s_\-.(])ver[\s_-]*toi(?:$|[\s_\-.)])/i.test(normalizedFile) ||
              /(?:^|[\s_\-.(])(?:toi|dark)(?:$|[\s_\-.)])/i.test(normalizedFile)));
        const targetName = isDark ? `${baseTitle}_ver toi` : `${baseTitle}_ver sang`;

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
          throw new Error(json.error || `Upload thất bại (${file.name})`);
        }
        const created = json.design ?? json;
        const createdRef: DesignRef = {
          id: created.id,
          name: created.name || targetName,
          previewUrl: created.previewUrl || null,
          mode: isDark ? "dark" : "light",
        };
        addedDesigns.push(createdRef);
        if (isDark) uploadedDarkId = createdRef.id;
        else uploadedLightId = createdRef.id;
      }

      setDesigns((prev) => [...addedDesigns, ...prev]);
      setOverrides((prev) => ({
        ...prev,
        [product.id]: {
          ...prev[product.id],
          ...(uploadedLightId ? { lightDesignId: uploadedLightId } : {}),
          ...(uploadedDarkId ? { darkDesignId: uploadedDarkId } : {}),
        },
      }));
      toast.success(`Đã upload và gắn design cho "${product.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi upload design");
    } finally {
      setUploadingKey(null);
    }
  }

  async function executeSwapForProduct(product: ShopifySwapProduct): Promise<boolean> {
    const templateId = getEffectiveTemplateId(product);
    const lightDesign = getEffectiveLightDesign(product);
    const darkDesign = getEffectiveDarkDesign(product);

    if (!templateId) {
      toast.error(`Chưa chọn template mockup cho "${product.title}"`);
      return false;
    }
    if (!lightDesign && !darkDesign) {
      toast.error(`"${product.title}" chưa có file design PNG`);
      return false;
    }

    setBusyProductIds((prev) => new Set(prev).add(product.id));
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[product.id];
      return next;
    });

    try {
      const res = await fetch("/api/mockups/replace/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId,
          shopifyProductId: product.id,
          templateId,
          lightDesignId: lightDesign?.id ?? null,
          darkDesignId: darkDesign?.id ?? null,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(json?.error || `Thay mockup thất bại (HTTP ${res.status})`);
      }

      const result = json.result as SwapExecutionResult;
      setRowResults((prev) => ({ ...prev, [product.id]: result }));
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Thay mockup thất bại";
      setRowErrors((prev) => ({ ...prev, [product.id]: msg }));
      return false;
    } finally {
      setBusyProductIds((prev) => {
        const next = new Set(prev);
        next.delete(product.id);
        return next;
      });
    }
  }

  async function handleSingleSwap(product: ShopifySwapProduct) {
    const ok = await executeSwapForProduct(product);
    if (ok) {
      toast.success(`Đã thay mockup trên Shopify cho "${product.title}" (giữ nguyên SKU)`);
    }
  }

  async function handleBatchSwap() {
    const targets = products.filter((p) => selectedIds.has(p.id));
    if (targets.length === 0) return;

    setBatchProgress({ current: 0, total: targets.length });
    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < targets.length; i++) {
      setBatchProgress({ current: i + 1, total: targets.length });
      const ok = await executeSwapForProduct(targets[i]);
      if (ok) successCount++;
      else failCount++;
    }

    setBatchProgress(null);
    setSelectedIds(new Set());
    if (failCount === 0) {
      toast.success(`Hoàn tất thay mockup Shopify cho ${successCount} sản phẩm!`);
    } else {
      toast.warning(`Xong ${successCount} sản phẩm, ${failCount} sản phẩm lỗi (xem chi tiết từng dòng)`);
    }
  }

  function handleSelectAllReady() {
    const readyIds = products
      .filter((p) => {
        const tplId = getEffectiveTemplateId(p);
        const cov = getColorCoverage(p, tplId);
        const hasDesign = Boolean(getEffectiveLightDesign(p) || getEffectiveDarkDesign(p));
        return Boolean(tplId && hasDesign && cov.matched.length > 0);
      })
      .map((p) => p.id);
    setSelectedIds(new Set(readyIds));
  }

  function handleApplyBatchTemplate() {
    if (!batchTemplateId || selectedIds.size === 0) return;
    setOverrides((prev) => {
      const next = { ...prev };
      for (const id of selectedIds) {
        next[id] = { ...next[id], templateId: batchTemplateId };
      }
      return next;
    });
    toast.success(`Đã áp dụng template cho ${selectedIds.size} sản phẩm đã chọn`);
  }

  return (
    <div style={{ maxWidth: 1360, margin: "0 auto", padding: "20px 24px 64px" }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 16,
          marginBottom: 18,
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0 }}>
              Thay Mockup (Shopify Only)
            </h1>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                fontWeight: 600,
                padding: "3px 10px",
                borderRadius: 999,
                background: "rgba(16, 185, 129, 0.12)",
                color: "#059669",
                border: "1px solid rgba(16, 185, 129, 0.3)",
              }}
            >
              <ShieldCheck size={14} /> Không đụng Printify · Giữ nguyên 100% SKU
            </span>
          </div>
          <p style={{ margin: 0, fontSize: 13, color: "var(--muted-foreground, #64748b)" }}>
            Thay ảnh mockup mới từ Thư viện Mockup trực tiếp lên sản phẩm Shopify (T-shirt, V-neck,
            Long Sleeve, Sweatshirt, Tank Top...). Màu áo nào chưa có mockup trong template sẽ tự
            động giữ nguyên ảnh cũ trên Shopify.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Link
            href={storeId ? `/mockups?storeId=${storeId}` : "/mockups"}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid var(--border, #e2e8f0)",
              fontSize: 13,
              fontWeight: 500,
              textDecoration: "none",
              color: "inherit",
            }}
          >
            <ImageIcon size={15} /> Quản lý Thư viện Mockup
          </Link>
        </div>
      </div>

      {/* Store & Search Bar */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          padding: 14,
          borderRadius: 12,
          border: "1px solid var(--border, #e2e8f0)",
          background: "var(--card, #ffffff)",
          marginBottom: 14,
        }}
      >
        <select
          value={storeId}
          onChange={(e) => setStoreId(e.target.value)}
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid var(--border, #cbd5e1)",
            fontSize: 13,
            fontWeight: 600,
            minWidth: 240,
            background: "var(--background, #fff)",
          }}
        >
          {stores.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.domain})
            </option>
          ))}
        </select>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setActiveBulkNames([]);
            setUnmatchedNames([]);
            setPage(1);
            setSearchQuery(searchInput);
          }}
          style={{ display: "flex", flex: 1, minWidth: 240, gap: 6 }}
        >
          <div style={{ position: "relative", flex: 1 }}>
            <Search
              size={15}
              style={{
                position: "absolute",
                left: 10,
                top: "50%",
                transform: "translateY(-50%)",
                color: "#94a3b8",
              }}
            />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Tìm tên sản phẩm hoặc màu áo trên Shopify..."
              style={{
                width: "100%",
                padding: "8px 12px 8px 32px",
                borderRadius: 8,
                border: "1px solid var(--border, #cbd5e1)",
                fontSize: 13,
              }}
            />
          </div>
          <button
            type="submit"
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid var(--border, #cbd5e1)",
              fontSize: 13,
              fontWeight: 500,
              cursor: "pointer",
              background: "var(--background, #f8fafc)",
            }}
          >
            Tìm
          </button>
        </form>

        <select
          value={designFilter}
          onChange={(e) => {
            setDesignFilter(e.target.value as "all" | "ready" | "missing");
            setPage(1);
          }}
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            border: "1px solid var(--border, #cbd5e1)",
            fontSize: 13,
          }}
        >
          <option value="all">Tất cả Design</option>
          <option value="ready">Đã khớp Design</option>
          <option value="missing">Thiếu Design (cần chọn/upload)</option>
        </select>

        <button
          type="button"
          onClick={() => setShowBulkInput((v) => !v)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "8px 14px",
            borderRadius: 8,
            border:
              showBulkInput || activeBulkNames.length > 0
                ? "1px solid #059669"
                : "1px solid var(--border, #cbd5e1)",
            fontSize: 13,
            fontWeight: 600,
            cursor: "pointer",
            background:
              activeBulkNames.length > 0 ? "rgba(16, 185, 129, 0.12)" : "var(--background, #fff)",
            color: activeBulkNames.length > 0 ? "#047857" : "inherit",
          }}
        >
          <ListFilter size={14} />
          {activeBulkNames.length > 0
            ? `Đang lọc ${activeBulkNames.length} tên mẫu`
            : "Dán danh sách tên mẫu"}
        </button>

        <button
          type="button"
          onClick={() => void fetchProducts({ refresh: true })}
          disabled={loading}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "8px 14px",
            borderRadius: 8,
            border: "1px solid var(--border, #cbd5e1)",
            fontSize: 13,
            fontWeight: 500,
            cursor: loading ? "not-allowed" : "pointer",
            background: "var(--background, #fff)",
          }}
        >
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Làm mới Shopify
        </button>
      </div>

      {/* Bulk Name List Search Drawer */}
      {(showBulkInput || activeBulkNames.length > 0) && (
        <div
          style={{
            padding: 14,
            borderRadius: 12,
            border: "1px solid rgba(16, 185, 129, 0.35)",
            background: "var(--card, #ffffff)",
            marginBottom: 14,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 8,
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <div>
              <strong style={{ fontSize: 13 }}>
                Tìm hàng loạt theo danh sách tên mẫu (mỗi dòng 1 tên sản phẩm hoặc link Shopify)
              </strong>
              <div style={{ fontSize: 12, color: "#64748b" }}>
                Dán 20–100 tên mẫu từ Excel / Lark / Shopify cùng lúc — hệ thống gom toàn bộ kết quả
                vào 1 danh sách để chọn và thay mockup hàng loạt.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowBulkInput(false)}
              style={{
                border: "none",
                background: "transparent",
                cursor: "pointer",
                color: "#64748b",
                padding: 4,
              }}
              title="Thu gọn"
            >
              <X size={16} />
            </button>
          </div>

          {showBulkInput && (
            <>
              <textarea
                rows={5}
                value={bulkInputText}
                onChange={(e) => setBulkInputText(e.target.value)}
                placeholder={`Ví dụ:\nSimple Woman T-shirt\nJumpboard Rating T-shirt\nDon't Stop Pilates Lady V-neck\nhttps://mindcloth.com/products/pilates-heal-me-t-shirt`}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  fontSize: 13,
                  fontFamily: "inherit",
                  resize: "vertical",
                }}
              />
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginTop: 8,
                  flexWrap: "wrap",
                }}
              >
                <button
                  type="button"
                  disabled={parsedBulkLineCount === 0 || loading}
                  onClick={() => {
                    const list = bulkInputText
                      .split(/\r?\n|;/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    setActiveBulkNames(list);
                    setSearchQuery("");
                    setSearchInput("");
                    setPage(1);
                    setSelectedIds(new Set());
                  }}
                  style={{
                    padding: "7px 14px",
                    borderRadius: 8,
                    border: "none",
                    background: parsedBulkLineCount > 0 ? "#059669" : "#94a3b8",
                    color: "#fff",
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: parsedBulkLineCount > 0 ? "pointer" : "not-allowed",
                  }}
                >
                  Lọc theo danh sách ({parsedBulkLineCount} tên)
                </button>

                {(activeBulkNames.length > 0 || bulkInputText.trim()) && (
                  <button
                    type="button"
                    onClick={() => {
                      setBulkInputText("");
                      setActiveBulkNames([]);
                      setUnmatchedNames([]);
                      setPage(1);
                      setSelectedIds(new Set());
                    }}
                    style={{
                      padding: "7px 12px",
                      borderRadius: 8,
                      border: "1px solid #cbd5e1",
                      background: "#fff",
                      fontSize: 12,
                      cursor: "pointer",
                    }}
                  >
                    Xóa danh sách (về chế độ mặc định)
                  </button>
                )}
              </div>
            </>
          )}

          {activeBulkNames.length > 0 && (
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, color: "#047857", fontWeight: 600 }}>
                ✓ Đang hiển thị {total} sản phẩm khớp từ {activeBulkNames.length} tên mẫu đã dán
                (theo đúng thứ tự bạn dán).
              </div>
              {unmatchedNames.length > 0 && (
                <div
                  style={{
                    padding: "6px 10px",
                    borderRadius: 8,
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#b45309",
                    fontSize: 12,
                  }}
                >
                  Không tìm thấy ({unmatchedNames.length} tên): {unmatchedNames.join(" · ")}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Garment Type Filter Pills */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          marginBottom: 14,
        }}
      >
        {GARMENT_FILTERS.map((f) => {
          const count = garmentCounts[f.key] ?? 0;
          if (f.key !== "all" && count === 0) return null;
          const active = garmentFilter === f.key;
          return (
            <button
              key={f.key}
              type="button"
              onClick={() => {
                setGarmentFilter(f.key);
                setPage(1);
              }}
              style={{
                padding: "6px 12px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: active ? 700 : 500,
                cursor: "pointer",
                border: active ? "1px solid #059669" : "1px solid var(--border, #e2e8f0)",
                background: active ? "rgba(16, 185, 129, 0.14)" : "var(--card, #fff)",
                color: active ? "#047857" : "inherit",
              }}
            >
              {f.label} ({count})
            </button>
          );
        })}
        <span style={{ marginLeft: "auto", fontSize: 12, color: "#64748b" }}>
          Tổng trên Shopify: <strong>{totalShopifyProducts}</strong> sản phẩm · Đang lọc:{" "}
          <strong>{total}</strong>
        </span>
      </div>

      {/* Batch Toolbar */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 10,
          alignItems: "center",
          padding: "10px 14px",
          borderRadius: 10,
          border: "1px solid var(--border, #e2e8f0)",
          background: "var(--muted, #f8fafc)",
          marginBottom: 16,
        }}
      >
        <button
          type="button"
          onClick={handleSelectAllReady}
          style={{
            padding: "6px 12px",
            borderRadius: 8,
            border: "1px solid #cbd5e1",
            background: "#fff",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Chọn tất cả mẫu sẵn sàng trên trang này
        </button>

        {selectedIds.size > 0 && (
          <>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              style={{
                padding: "6px 10px",
                borderRadius: 8,
                border: "1px solid #cbd5e1",
                background: "#fff",
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Bỏ chọn ({selectedIds.size})
            </button>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <select
                value={batchTemplateId}
                onChange={(e) => setBatchTemplateId(e.target.value)}
                style={{
                  padding: "6px 10px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  fontSize: 12,
                  background: "#fff",
                }}
              >
                <option value="">-- Đổi Template cho mục đã chọn --</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.mockupCount} mockup)
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!batchTemplateId}
                onClick={handleApplyBatchTemplate}
                style={{
                  padding: "6px 10px",
                  borderRadius: 8,
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  fontSize: 12,
                  cursor: batchTemplateId ? "pointer" : "not-allowed",
                }}
              >
                Áp dụng
              </button>
            </div>
          </>
        )}

        <button
          type="button"
          disabled={selectedIds.size === 0 || Boolean(batchProgress)}
          onClick={() => void handleBatchSwap()}
          style={{
            marginLeft: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "8px 16px",
            borderRadius: 8,
            border: "none",
            fontSize: 13,
            fontWeight: 600,
            cursor: selectedIds.size === 0 || batchProgress ? "not-allowed" : "pointer",
            background: selectedIds.size > 0 ? "#059669" : "#94a3b8",
            color: "#fff",
          }}
        >
          {batchProgress ? (
            <>
              <Loader2 size={14} className="animate-spin" /> Đang thay ({batchProgress.current}/
              {batchProgress.total})...
            </>
          ) : (
            <>
              <Sparkles size={14} /> Thay Mockup hàng loạt ({selectedIds.size})
            </>
          )}
        </button>
      </div>

      {/* Error banner */}
      {error && (
        <div
          style={{
            padding: "12px 16px",
            borderRadius: 10,
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            marginBottom: 16,
            fontSize: 13,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <AlertTriangle size={16} /> {error}
        </div>
      )}

      {/* Product List */}
      {loading && products.length === 0 ? (
        <div style={{ textAlign: "center", padding: 60, color: "#64748b" }}>
          <Loader2 size={24} className="animate-spin" style={{ margin: "0 auto 10px" }} />
          <div>Đang tải danh sách sản phẩm trực tiếp từ Shopify...</div>
        </div>
      ) : products.length === 0 ? (
        <div
          style={{
            textAlign: "center",
            padding: 48,
            borderRadius: 12,
            border: "1px dashed #cbd5e1",
            color: "#64748b",
          }}
        >
          Không có sản phẩm nào phù hợp với bộ lọc hiện tại.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {products.map((product) => {
            const templateId = getEffectiveTemplateId(product);
            const lightDesign = getEffectiveLightDesign(product);
            const darkDesign = getEffectiveDarkDesign(product);
            const coverage = getColorCoverage(product, templateId);
            const isSelected = selectedIds.has(product.id);
            const isBusy = busyProductIds.has(product.id);
            const swapResult = rowResults[product.id];
            const swapError = rowErrors[product.id];
            const canSwap = Boolean(
              templateId && (lightDesign || darkDesign) && coverage.matched.length > 0 && !isBusy,
            );

            return (
              <div
                key={product.id}
                style={{
                  display: "grid",
                  gridTemplateColumns: "28px 88px 1.4fr 1.2fr 150px",
                  gap: 14,
                  alignItems: "start",
                  padding: 14,
                  borderRadius: 12,
                  border: isSelected
                    ? "2px solid #059669"
                    : "1px solid var(--border, #e2e8f0)",
                  background: "var(--card, #fff)",
                }}
              >
                {/* Checkbox */}
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={(e) => {
                    setSelectedIds((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(product.id);
                      else next.delete(product.id);
                      return next;
                    });
                  }}
                  style={{ width: 16, height: 16, marginTop: 4, cursor: "pointer" }}
                />

                {/* Current Shopify Thumbnail */}
                <div
                  style={{
                    width: 88,
                    height: 88,
                    borderRadius: 8,
                    overflow: "hidden",
                    border: "1px solid #e2e8f0",
                    background: "#f8fafc",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {product.featuredImageUrl ? (
                    <img
                      src={product.featuredImageUrl}
                      alt={product.title}
                      style={{ width: "100%", height: "100%", objectFit: "cover" }}
                    />
                  ) : (
                    <ImageIcon size={24} color="#94a3b8" />
                  )}
                </div>

                {/* Product info + Template + Color Coverage */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14 }}>{product.title}</strong>
                    <span
                      style={{
                        fontSize: 11,
                        padding: "1px 7px",
                        borderRadius: 999,
                        background: product.status === "ACTIVE" ? "#dcfce7" : "#f1f5f9",
                        color: product.status === "ACTIVE" ? "#15803d" : "#475569",
                        fontWeight: 600,
                      }}
                    >
                      {product.status}
                    </span>
                    <a
                      href={product.storefrontUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3,
                        fontSize: 11,
                        color: "#2563eb",
                        textDecoration: "none",
                      }}
                    >
                      Xem web <ExternalLink size={11} />
                    </a>
                  </div>

                  {/* Template selector */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
                    <span style={{ fontSize: 12, color: "#64748b", whiteSpace: "nowrap" }}>
                      Template mockup:
                    </span>
                    <select
                      value={templateId}
                      onChange={(e) =>
                        setOverrides((prev) => ({
                          ...prev,
                          [product.id]: { ...prev[product.id], templateId: e.target.value },
                        }))
                      }
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "1px solid #cbd5e1",
                        fontSize: 12,
                        maxWidth: 280,
                      }}
                    >
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name} ({t.mockupCount} mockup)
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Color badges */}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 8 }}>
                    {coverage.matched.map((c) => (
                      <span
                        key={c}
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 999,
                          background: "#ecfdf5",
                          color: "#047857",
                          border: "1px solid #a7f3d0",
                        }}
                      >
                        ✓ {c}
                      </span>
                    ))}
                    {coverage.missing.map((c) => (
                      <span
                        key={c}
                        title="Màu này chưa có mockup trong template — sẽ giữ nguyên ảnh cũ trên Shopify"
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 999,
                          background: "#fffbeb",
                          color: "#b45309",
                          border: "1px solid #fde68a",
                        }}
                      >
                        ! {c} (giữ ảnh cũ)
                      </span>
                    ))}
                    {product.colors.length === 0 && (
                      <span style={{ fontSize: 11, color: "#94a3b8" }}>Không có option màu</span>
                    )}
                  </div>

                  {/* Swap Result / Error */}
                  {swapResult && (
                    <div
                      style={{
                        marginTop: 8,
                        padding: "6px 10px",
                        borderRadius: 8,
                        background: "#ecfdf5",
                        border: "1px solid #a7f3d0",
                        color: "#065f46",
                        fontSize: 12,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      <CheckCircle2 size={14} />
                      <span>
                        Đã thay <strong>{swapResult.replacedColors.length}</strong> màu (
                        {swapResult.attachedVariantCount} variants · giữ nguyên{" "}
                        {swapResult.skuPreservedCount} SKU)
                        {swapResult.skippedColors.length > 0
                          ? ` · Giữ ảnh cũ: ${swapResult.skippedColors.join(", ")}`
                          : ""}
                      </span>
                    </div>
                  )}
                  {swapError && (
                    <div
                      style={{
                        marginTop: 8,
                        padding: "6px 10px",
                        borderRadius: 8,
                        background: "#fef2f2",
                        border: "1px solid #fecaca",
                        color: "#b91c1c",
                        fontSize: 12,
                      }}
                    >
                      {swapError}
                    </div>
                  )}
                </div>

                {/* Design Pairing & Inline Upload */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label style={{ fontSize: 11, fontWeight: 600, color: "#475569" }}>
                      Design Ver Sáng / Gốc:
                    </label>
                    <select
                      value={lightDesign?.id ?? ""}
                      onChange={(e) =>
                        setOverrides((prev) => ({
                          ...prev,
                          [product.id]: {
                            ...prev[product.id],
                            lightDesignId: e.target.value || null,
                          },
                        }))
                      }
                      style={{
                        padding: "5px 8px",
                        borderRadius: 6,
                        border: lightDesign ? "1px solid #86efac" : "1px solid #fca5a5",
                        fontSize: 12,
                        width: "100%",
                      }}
                    >
                      <option value="">-- Chưa chọn design sáng --</option>
                      {designs.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <label style={{ fontSize: 11, fontWeight: 600, color: "#475569" }}>
                      Design Ver Tối (tùy chọn):
                    </label>
                    <select
                      value={darkDesign?.id ?? ""}
                      onChange={(e) =>
                        setOverrides((prev) => ({
                          ...prev,
                          [product.id]: {
                            ...prev[product.id],
                            darkDesignId: e.target.value || null,
                          },
                        }))
                      }
                      style={{
                        padding: "5px 8px",
                        borderRadius: 6,
                        border: "1px solid #cbd5e1",
                        fontSize: 12,
                        width: "100%",
                      }}
                    >
                      <option value="">-- Dùng chung bản sáng --</option>
                      {designs.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Quick inline upload buttons */}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "1px dashed #94a3b8",
                        fontSize: 11,
                        fontWeight: 500,
                        cursor: "pointer",
                        background: "#f8fafc",
                      }}
                    >
                      {uploadingKey === `${product.id}:auto` ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Upload size={12} />
                      )}
                      <span>Upload Sáng/Tối</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg"
                        multiple
                        style={{ display: "none" }}
                        onChange={(e) => {
                          void handleInlineUpload(product, "auto", e.target.files);
                          e.target.value = "";
                        }}
                      />
                    </label>

                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "4px 8px",
                        borderRadius: 6,
                        border: "1px dashed #94a3b8",
                        fontSize: 11,
                        fontWeight: 500,
                        cursor: "pointer",
                        background: "#f8fafc",
                      }}
                    >
                      {uploadingKey === `${product.id}:dark` ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Upload size={12} />
                      )}
                      <span>+ Ver Tối</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          void handleInlineUpload(product, "dark", e.target.files);
                          e.target.value = "";
                        }}
                      />
                    </label>
                  </div>
                </div>

                {/* Single Swap CTA */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <button
                    type="button"
                    disabled={!canSwap}
                    onClick={() => void handleSingleSwap(product)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 6,
                      padding: "9px 12px",
                      borderRadius: 8,
                      border: "none",
                      fontSize: 13,
                      fontWeight: 600,
                      cursor: canSwap ? "pointer" : "not-allowed",
                      background: canSwap ? "#059669" : "#cbd5e1",
                      color: "#fff",
                      width: "100%",
                    }}
                  >
                    {isBusy ? (
                      <>
                        <Loader2 size={14} className="animate-spin" /> Đang thay...
                      </>
                    ) : (
                      "Thay Mockup"
                    )}
                  </button>
                  <div style={{ fontSize: 11, color: "#64748b", textAlign: "center" }}>
                    Khớp {coverage.matched.length}/{product.colors.length} màu
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination with Page Jump */}
      {totalPages > 1 && (
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            alignItems: "center",
            gap: 10,
            marginTop: 22,
            flexWrap: "wrap",
          }}
        >
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "6px 12px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              background: "#fff",
              cursor: page <= 1 ? "not-allowed" : "pointer",
              fontSize: 13,
            }}
          >
            <ChevronLeft size={15} /> Trước
          </button>

          <span style={{ fontSize: 13 }}>
            Trang <strong>{page}</strong> / {totalPages}
          </span>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = Number.parseInt(jumpPageInput, 10);
              if (Number.isFinite(parsed) && parsed >= 1 && parsed <= totalPages) {
                setPage(parsed);
              }
            }}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <input
              type="number"
              min={1}
              max={totalPages}
              value={jumpPageInput}
              onChange={(e) => setJumpPageInput(e.target.value)}
              style={{
                width: 64,
                padding: "5px 8px",
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                fontSize: 13,
              }}
            />
            <button
              type="submit"
              style={{
                padding: "5px 10px",
                borderRadius: 6,
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Đi tới
            </button>
          </form>

          <button
            type="button"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "6px 12px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              background: "#fff",
              cursor: page >= totalPages ? "not-allowed" : "pointer",
              fontSize: 13,
            }}
          >
            Sau <ChevronRight size={15} />
          </button>
        </div>
      )}
    </div>
  );
}

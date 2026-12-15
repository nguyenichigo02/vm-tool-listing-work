"use client";

import {
  AlertTriangle,
  CheckSquare,
  DollarSign,
  Download,
  Layers,
  Link2,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  Settings,
  Truck,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  FFM_ISSUE_TAG_LABELS,
  FFM_ITEM_STATUS_LABELS,
  FFM_ORDER_KIND_LABELS,
} from "@/lib/fulfillment/constants";
import { CostReportTab } from "./CostReportTab";
import { SettingsTab } from "./SettingsTab";
import type {
  AppStoreSummaryDto,
  FfmFactoryDto,
  FfmOrderItemDto,
  FfmStoreConfigDto,
} from "./types";
import { CkfTab, InkhubTab, MerchizeTab, TrackingTab } from "./WorkflowTabs";

type ActiveTab = "orders" | "costs" | "ckf" | "merchize" | "inkhub" | "tracking" | "settings";

function thumbUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.includes("cdn.shopify.com") && !raw.includes("width=")) {
    return `${raw}${raw.includes("?") ? "&" : "?"}width=120`;
  }
  return raw;
}

function extractSplitOrderId(note: string | null | undefined): string | null {
  if (!note) return null;
  const m = note.match(/(?:Order ID|Đơn tách InkHub):\s*([#A-Za-z0-9._-]+)/i);
  return m ? m[1] : null;
}

function extractMergedIntoOrderCode(note: string | null | undefined): string | null {
  if (!note) return null;
  const m = note.match(/Gộp vào:\s*(#?[A-Za-z0-9._-]+)/i);
  return m ? m[1] : null;
}

function normalizeZip5Client(zip: string | null | undefined): string {
  const cleaned = (zip ?? "").trim().toUpperCase();
  const m = cleaned.match(/^(\d{5})/);
  return m ? m[1] : cleaned;
}

export default function FulfillmentHubClient({
  canConfig,
  userEmail,
}: {
  canConfig: boolean;
  userEmail: string;
}) {
  const [activeTab, setActiveTab] = useState<ActiveTab>("orders");
  const [factories, setFactories] = useState<FfmFactoryDto[]>([]);
  const [stores, setStores] = useState<FfmStoreConfigDto[]>([]);
  const [appStores, setAppStores] = useState<AppStoreSummaryDto[]>([]);

  // Orders master state
  const [items, setItems] = useState<FfmOrderItemDto[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [countsByStatus, setCountsByStatus] = useState<Record<string, number>>({});
  const [missingCostCount, setMissingCostCount] = useState(0);
  const [missingItemCount, setMissingItemCount] = useState(0);
  const [availableMonths, setAvailableMonths] = useState<string[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [liveSyncingInkhub, setLiveSyncingInkhub] = useState(false);

  // Filters (default to All orders in chronological newest-first order like Shopify)
  const [storeFilter, setStoreFilter] = useState("");
  const [monthFilter, setMonthFilter] = useState("");
  const [factoryFilter, setFactoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [sortBy, setSortBy] = useState<"priority" | "newest" | "order_desc" | "oldest">("newest");
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkFactory, setBulkFactory] = useState("");
  const [bulkStatus, setBulkStatus] = useState("");

  // Shopify sync modal state
  const [syncStore, setSyncStore] = useState("TM");
  const [syncLoading, setSyncLoading] = useState(false);
  const [enrichLoading, setEnrichLoading] = useState(false);
  const [syncBatchId, setSyncBatchId] = useState<string | null>(null);
  const [syncPreviewCount, setSyncPreviewCount] = useState<{
    orders: number;
    items: number;
  } | null>(null);

  // Manual/Reship order modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newOrder, setNewOrder] = useState({
    storeCode: "TM",
    orderCode: "",
    orderKind: "RESHIP" as "NORMAL" | "RESHIP" | "MANUAL" | "SAMPLE",
    originalOrderCode: "",
    customerName: "",
    address1: "",
    city: "",
    stateCode: "",
    zip: "",
    itemTitle: "",
    quantity: 1,
    factoryCode: "",
    factoryNote: "",
    csNote: "",
  });

  const loadBase = useCallback(async () => {
    const [fRes, sRes] = await Promise.all([
      fetch("/api/fulfillment/factories"),
      fetch("/api/fulfillment/stores"),
    ]);
    if (fRes.ok) {
      const d = await fRes.json();
      setFactories(d.factories ?? []);
    }
    if (sRes.ok) {
      const d = await sRes.json();
      setStores(d.stores ?? []);
      setAppStores(d.appStores ?? []);
    }
  }, []);

  const loadOrders = useCallback(async () => {
    setLoadingOrders(true);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: "40",
        sort: sortBy,
      });
      if (storeFilter) params.set("storeCode", storeFilter);
      if (monthFilter) params.set("orderMonth", monthFilter);
      if (factoryFilter) params.set("factoryCode", factoryFilter);
      if (statusFilter) params.set("status", statusFilter);
      if (search.trim()) params.set("search", search.trim());

      const res = await fetch(`/api/fulfillment/orders?${params.toString()}`);
      if (res.ok) {
        const d = await res.json();
        setItems(d.items ?? []);
        setTotal(d.total ?? 0);
        setCountsByStatus(d.countsByStatus ?? {});
        setMissingCostCount(d.missingCostCount ?? 0);
        setMissingItemCount(d.missingItemCount ?? 0);
        setAvailableMonths(d.availableMonths ?? []);
      }
    } finally {
      setLoadingOrders(false);
    }
  }, [page, storeFilter, monthFilter, factoryFilter, statusFilter, sortBy, search]);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  useEffect(() => {
    if (activeTab === "orders") {
      void loadOrders();
    }
  }, [activeTab, loadOrders]);

  const handleInlinePatch = async (
    item: FfmOrderItemDto,
    patch: Record<string, string | number | null>,
  ) => {
    const res = await fetch(`/api/fulfillment/items/${item.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: item.version, ...patch }),
    });
    const data = await res.json();
    if (res.status === 409) {
      toast.error(data.error || "Dòng này vừa được nhân viên khác sửa. Đang tải lại...");
      await loadOrders();
      return;
    }
    if (!res.ok) {
      toast.error(data.error || "Cập nhật thất bại");
      return;
    }
    await loadOrders();
    toast.success(`Đã cập nhật ${item.order.orderCode}`);
  };

  const handleSplitItem = async (item: FfmOrderItemDto) => {
    const input = window.prompt(
      `Tách dòng "${item.parsedTitle}" (hiện có SL ${item.quantity}).\nNhập số lượng muốn tách sang dòng mới (1 đến ${item.quantity - 1}):`,
      "1",
    );
    if (!input) return;
    const splitQuantity = Number.parseInt(input, 10);
    if (!Number.isFinite(splitQuantity) || splitQuantity < 1 || splitQuantity >= item.quantity) {
      toast.error(`Số lượng tách phải từ 1 đến ${item.quantity - 1}.`);
      return;
    }
    const res = await fetch(`/api/fulfillment/items/${item.id}/split`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ splitQuantity }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Không thể tách dòng");
      return;
    }
    toast.success(
      `Đã tách ${item.order.orderCode} thành 2 dòng (${item.quantity - splitQuantity} + ${splitQuantity}) để chọn xưởng riêng.`,
    );
    await loadOrders();
  };

  const handleMergeOrder = async (
    sourceOrderId: string,
    sourceOrderCode: string,
    suggestedTargetCode?: string,
  ) => {
    const raw = window.prompt(
      `Gộp đơn ${sourceOrderCode} vào đơn đích (khi bạn cancel ${sourceOrderCode} trên Printify và thêm item vào đơn đích).\nNhập mã đơn đích (VD: #TM39572):`,
      suggestedTargetCode ?? "",
    );
    const targetOrderCode = raw?.trim();
    if (!targetOrderCode) return;
    try {
      const res = await fetch("/api/fulfillment/orders/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "merge",
          sourceOrderId,
          targetOrderCode,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Gộp đơn thất bại");
      toast.success(
        `Đã gộp ${data.sourceOrderCode} vào ${data.targetOrderCode} (${data.updatedCount} dòng). Khi InkHub sync sẽ tự động chia cost và copy tracking.`,
      );
      await loadOrders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi gộp đơn");
    }
  };

  const handleUnmergeOrder = async (sourceOrderId: string, sourceOrderCode: string) => {
    if (!window.confirm(`Bỏ liên kết gộp cho đơn ${sourceOrderCode}?`)) return;
    try {
      const res = await fetch("/api/fulfillment/orders/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "unmerge",
          sourceOrderId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Bỏ gộp thất bại");
      toast.success(`Đã bỏ gộp cho đơn ${sourceOrderCode}.`);
      await loadOrders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi bỏ gộp đơn");
    }
  };

  const handleLiveInkhubSync = async () => {
    setLiveSyncingInkhub(true);
    try {
      const res = await fetch("/api/fulfillment/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "reconcile_all",
          daysBack: 30,
          ...(monthFilter ? { orderMonth: monthFilter } : {}),
          ...(storeFilter ? { storeCode: storeFilter } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Đối soát tự động thất bại");
      const r = data.result;
      const parts: string[] = [];
      if (r.inkhub) {
        parts.push(
          `InkHub/Printify: ${r.inkhub.itemsUpdated} dòng (+${r.inkhub.costsUpdated} cost)`,
        );
      }
      if (r.ckf) {
        parts.push(`CKF: ${r.ckf.itemsUpdated} dòng (+${r.ckf.costsUpdated} cost)`);
      }
      if (r.merchize) {
        parts.push(`Merchize: ${r.merchize.itemsUpdated} dòng (+${r.merchize.costsUpdated} cost)`);
      }
      if (r.merged?.mergedOrders > 0) {
        parts.push(`Gộp ${r.merged.mergedOrders} đơn tách`);
      }
      const warnings: string[] = [];
      if (r.inkhubError) warnings.push(`InkHub: ${r.inkhubError}`);
      if (r.ckfError) warnings.push(`CKF: ${r.ckfError}`);
      if (r.merchizeError) warnings.push(`Merchize: ${r.merchizeError}`);

      toast.success(
        `Đã tự động đối soát (${r.totalItemsUpdated} dòng cập nhật): ${parts.join(" · ") || "Không có thay đổi mới"}.`,
      );
      if (warnings.length > 0) {
        toast.error(`Cảnh báo lỗi nguồn sync: ${warnings.join(" | ")}`);
      }
      await loadOrders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi đối soát tự động");
    } finally {
      setLiveSyncingInkhub(false);
    }
  };

  const handleBulkApply = async () => {
    if (selectedIds.length === 0) return;
    if (!bulkFactory && !bulkStatus) {
      toast.error("Chọn ít nhất 1 Xưởng hoặc 1 Trạng thái để áp dụng hàng loạt.");
      return;
    }
    const res = await fetch("/api/fulfillment/items/bulk-update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemIds: selectedIds,
        ...(bulkFactory ? { factoryCode: bulkFactory } : {}),
        ...(bulkStatus ? { status: bulkStatus } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Lỗi cập nhật hàng loạt");
      return;
    }
    toast.success(`Đã cập nhật ${data.updatedCount} dòng.`);
    setSelectedIds([]);
    await loadOrders();
  };

  const handleShopifySyncPreview = async () => {
    setSyncLoading(true);
    try {
      const res = await fetch("/api/fulfillment/sync/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview", storeCode: syncStore }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi kéo đơn Shopify");
      setSyncBatchId(data.batchId);
      setSyncPreviewCount({ orders: data.orderCount, items: data.itemCount });
      const latestHint = data.latestFetchedOrderCode
        ? ` (Shopify mới nhất: ${data.latestFetchedOrderCode}, quét ${data.scannedOrders ?? 0} đơn)`
        : "";
      toast.success(
        `Preview Shopify (${syncStore}): tìm thấy ${data.orderCount} đơn mới (${data.itemCount} dòng)${latestHint}.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi kéo đơn Shopify");
    } finally {
      setSyncLoading(false);
    }
  };

  const handleShopifyEnrich = async () => {
    setEnrichLoading(true);
    try {
      const res = await fetch("/api/fulfillment/sync/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enrich", storeCode: syncStore, daysBack: 21 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi đồng bộ ngày & ảnh từ Shopify");
      toast.success(
        `Shopify (${syncStore}): đã quét ${data.scannedOrders} đơn, cập nhật ${data.ordersUpdated} đơn, cập nhật ảnh ${data.itemsUpdated} dòng${data.itemsCreated ? `, bổ sung ${data.itemsCreated} item còn thiếu` : ""}.`,
      );
      await loadOrders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi đồng bộ ngày & ảnh từ Shopify");
    } finally {
      setEnrichLoading(false);
    }
  };

  const handleShopifySyncCommit = async () => {
    if (!syncBatchId) return;
    setSyncLoading(true);
    try {
      const res = await fetch("/api/fulfillment/sync/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "commit", batchId: syncBatchId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi ghi đơn vào FFM");
      toast.success(`Đã ghi ${data.ordersCreated} đơn (${data.itemsCreated} dòng) vào FFM Master.`);
      setSyncBatchId(null);
      setSyncPreviewCount(null);
      await loadOrders();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi ghi đơn");
    } finally {
      setSyncLoading(false);
    }
  };

  const handleCreateOrder = async () => {
    if (!newOrder.orderCode.trim() || !newOrder.customerName.trim() || !newOrder.itemTitle.trim()) {
      toast.error("Vui lòng nhập Mã đơn, Tên khách và Tên sản phẩm.");
      return;
    }
    const res = await fetch("/api/fulfillment/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeCode: newOrder.storeCode,
        orderCode: newOrder.orderCode,
        orderKind: newOrder.orderKind,
        originalOrderCode: newOrder.originalOrderCode || undefined,
        customerName: newOrder.customerName,
        address1: newOrder.address1,
        city: newOrder.city,
        stateCode: newOrder.stateCode || undefined,
        zip: newOrder.zip,
        csNote: newOrder.csNote || undefined,
        items: [
          {
            itemTitle: newOrder.itemTitle,
            quantity: newOrder.quantity,
            factoryCode: newOrder.factoryCode || undefined,
            factoryNote: newOrder.factoryNote || undefined,
          },
        ],
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Không thể tạo đơn");
      return;
    }
    toast.success(`Đã tạo đơn ${data.order.orderCode}`);
    setShowCreateModal(false);
    setNewOrder((p) => ({
      ...p,
      orderCode: "",
      customerName: "",
      itemTitle: "",
      factoryNote: "",
      csNote: "",
    }));
    await loadOrders();
  };

  const tabs: Array<{ id: ActiveTab; label: string; icon: React.ReactNode }> = [
    { id: "orders", label: "Đơn hàng (FFM Master)", icon: <Package size={15} /> },
    { id: "costs", label: "Báo cáo Cost (Tháng)", icon: <DollarSign size={15} /> },
    { id: "ckf", label: "CKF Push", icon: <Layers size={15} /> },
    { id: "merchize", label: "Merchize & Custom", icon: <CheckSquare size={15} /> },
    { id: "inkhub", label: "InkHub Sync", icon: <RefreshCw size={15} /> },
    { id: "tracking", label: "Tracking Sync", icon: <Truck size={15} /> },
    { id: "settings", label: "Cấu hình", icon: <Settings size={15} /> },
  ];

  return (
    <div className="p-5 space-y-5 max-w-[1600px] mx-auto">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Fulfillment Hub</h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Điều phối đa store – đa xưởng chuẩn hóa · Tự động sync tất cả store mỗi 30 phút · Đang
            đăng nhập: <span className="font-mono">{userEmail}</span>
          </p>
        </div>

        {/* Tab Switcher */}
        <div className="flex flex-wrap gap-1 rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-1">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                activeTab === t.id
                  ? "bg-emerald-600 text-white shadow-sm"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-secondary)]"
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: ORDERS MASTER */}
      {activeTab === "orders" && (
        <div className="space-y-4">
          {/* Quick Queue Switcher + Status summary strip */}
          {(() => {
            const needsFfCount =
              (countsByStatus.NEW ?? 0) +
              (countsByStatus.ROUTED ?? 0) +
              (countsByStatus.PENDING ?? 0) +
              (countsByStatus.HAS_ISSUE ?? 0);
            const allCount = Object.values(countsByStatus).reduce((sum, n) => sum + (n ?? 0), 0);
            const statusAccent: Record<string, string> = {
              NEW: "text-amber-700 dark:text-amber-400",
              ROUTED: "text-sky-700 dark:text-sky-400",
              PENDING: "text-yellow-700 dark:text-yellow-400",
              FF_DONE: "text-emerald-700 dark:text-emerald-400",
              TRACKING_UPDATED: "text-teal-700 dark:text-teal-400",
              HAS_ISSUE: "text-rose-700 dark:text-rose-400",
              CANCELLED: "text-[var(--text-secondary)]",
            };
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition border ${
                      statusFilter === ""
                        ? "bg-emerald-600 text-white border-emerald-600 shadow-sm"
                        : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:border-emerald-400"
                    }`}
                  >
                    Tất cả đơn: {allCount}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("NEEDS_FF");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition border ${
                      statusFilter === "NEEDS_FF"
                        ? "bg-amber-500 text-white border-amber-500 shadow-sm"
                        : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:border-amber-400"
                    }`}
                  >
                    Cần FF (Chưa Done): {needsFfCount}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("NEW");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition border ${
                      statusFilter === "NEW"
                        ? "bg-orange-500 text-white border-orange-500 shadow-sm"
                        : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-primary)] hover:border-orange-400"
                    }`}
                  >
                    Đơn mới chưa phân xưởng: {countsByStatus.NEW ?? 0}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("MISSING_ITEM");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition border inline-flex items-center gap-1 ${
                      statusFilter === "MISSING_ITEM"
                        ? "bg-rose-600 text-white border-rose-600 shadow-sm"
                        : missingItemCount > 0
                          ? "border-rose-500/50 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                          : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <AlertTriangle size={12} /> Thiếu Item (Printify/InkHub): {missingItemCount}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("MISSING_COST");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition border inline-flex items-center gap-1 ${
                      statusFilter === "MISSING_COST"
                        ? "bg-amber-600 text-white border-amber-600 shadow-sm"
                        : missingCostCount > 0
                          ? "border-amber-400 bg-amber-50 text-amber-900 hover:bg-amber-100 dark:border-amber-500/50 dark:bg-amber-500/15 dark:text-amber-200"
                          : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <DollarSign size={12} /> Thiếu Cost: {missingCostCount}
                  </button>
                  <span className="text-[11px] text-[var(--text-secondary)] ml-auto">
                    Bấm vào bất kỳ ô trạng thái bên dưới để lọc nhanh
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                  {Object.entries(FFM_ITEM_STATUS_LABELS).map(([st, label]) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => {
                        setStatusFilter(statusFilter === st ? "NEEDS_FF" : st);
                        setPage(1);
                      }}
                      className={`rounded-xl border p-2.5 text-left transition cursor-pointer hover:border-emerald-400 ${
                        statusFilter === st
                          ? "border-emerald-500 bg-emerald-500/10 ring-1 ring-emerald-500/40"
                          : "border-[var(--border)] bg-[var(--bg-card)]"
                      }`}
                    >
                      <div className={`text-lg font-bold ${statusAccent[st] ?? ""}`}>
                        {countsByStatus[st] ?? 0}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] truncate">
                        {label}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* Toolbar: Shopify Pull + Filters + Create Manual/Reship */}
          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-3.5 flex flex-wrap items-center gap-2">
            <select
              value={syncStore}
              onChange={(e) => setSyncStore(e.target.value)}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs"
            >
              {stores.map((s) => (
                <option key={s.code} value={s.code}>
                  Kéo Shopify: {s.code} ({s.label})
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={syncLoading}
              onClick={handleShopifySyncPreview}
              className="btn btn-secondary text-xs flex items-center gap-1"
            >
              {syncLoading ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Download size={13} />
              )}
              Preview đơn mới
            </button>
            <button
              type="button"
              disabled={enrichLoading}
              onClick={() => void handleShopifyEnrich()}
              className="btn btn-secondary text-xs flex items-center gap-1"
              title="Cập nhật lại ngày đặt thật, tổng SL và ảnh thumbnail Shopify cho các đơn cũ đã import từ Sheet"
            >
              {enrichLoading ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <RefreshCw size={13} />
              )}
              Đồng bộ ngày &amp; ảnh
            </button>
            {syncBatchId && syncPreviewCount && (
              <button
                type="button"
                disabled={syncLoading}
                onClick={handleShopifySyncCommit}
                className="btn btn-primary text-xs"
              >
                Ghi {syncPreviewCount.orders} đơn ({syncPreviewCount.items} dòng) vào FFM
              </button>
            )}

            <div className="flex-1" />

            <button
              type="button"
              disabled={liveSyncingInkhub}
              onClick={() => void handleLiveInkhubSync()}
              className="btn btn-secondary text-xs flex items-center gap-1.5"
              title="Tự động đối soát và điền Xưởng, Trạng thái FF Done, Tracking, Ảnh và Cost từ InkHub (Printify/Beeful/Dreamship), CKF Sheet và Merchize"
            >
              {liveSyncingInkhub ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <RefreshCw size={13} />
              )}
              Đối soát tự động (InkHub · CKF · Merchize)
            </button>

            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="btn btn-primary text-xs flex items-center gap-1"
            >
              <Plus size={14} /> Tạo đơn Reship / Manual
            </button>
          </div>

          {/* Filter Bar */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search size={14} className="absolute left-3 top-2.5 text-[var(--text-secondary)]" />
              <input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Tìm mã đơn, tên khách, sản phẩm, tracking, note..."
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-card)] pl-8 pr-3 py-1.5 text-xs"
              />
            </div>
            <select
              value={storeFilter}
              onChange={(e) => {
                setStoreFilter(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            >
              <option value="">Tất cả Store</option>
              {stores.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.code} — {s.label}
                </option>
              ))}
            </select>
            <select
              value={monthFilter}
              onChange={(e) => {
                setMonthFilter(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            >
              <option value="">Tất cả tháng</option>
              {availableMonths.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <select
              value={factoryFilter}
              onChange={(e) => {
                setFactoryFilter(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            >
              <option value="">Tất cả Xưởng</option>
              <option value="UNASSIGNED">Chưa phân xưởng</option>
              {factories.map((f) => (
                <option key={f.code} value={f.code}>
                  {f.label}
                </option>
              ))}
            </select>
            <select
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as "priority" | "newest" | "order_desc" | "oldest");
                setPage(1);
              }}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            >
              <option value="priority">Sắp xếp: Ưu tiên đơn cần FF (Mới → Cũ)</option>
              <option value="newest">Sắp xếp: Ngày đơn mới → cũ</option>
              <option value="oldest">Sắp xếp: Cũ nhất trước (FIFO)</option>
              <option value="order_desc">Sắp xếp: Mã đơn lớn → nhỏ</option>
            </select>
            <button
              type="button"
              onClick={() => void loadOrders()}
              className="btn btn-secondary text-xs flex items-center gap-1"
            >
              <RefreshCw size={13} className={loadingOrders ? "animate-spin" : ""} /> Tải lại
            </button>
          </div>

          {/* Bulk Action Bar */}
          {selectedIds.length > 0 && (
            <div className="rounded-xl border border-emerald-500 bg-emerald-500/10 p-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold">Đang chọn {selectedIds.length} dòng:</span>
              <select
                value={bulkFactory}
                onChange={(e) => setBulkFactory(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
              >
                <option value="">-- Gán Xưởng --</option>
                {factories.map((f) => (
                  <option key={f.code} value={f.code}>
                    {f.label}
                  </option>
                ))}
              </select>
              <select
                value={bulkStatus}
                onChange={(e) => setBulkStatus(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
              >
                <option value="">-- Đổi Trạng thái --</option>
                {Object.entries(FFM_ITEM_STATUS_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <button type="button" onClick={handleBulkApply} className="btn btn-primary text-xs">
                Áp dụng
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-[var(--text-secondary)] hover:underline ml-auto"
              >
                Bỏ chọn
              </button>
            </div>
          )}

          {/* Grouped Order Cards List */}
          {(() => {
            const groupedOrders: Array<{
              order: FfmOrderItemDto["order"];
              items: FfmOrderItemDto[];
            }> = [];
            const groupIdx = new Map<string, number>();
            for (const it of items) {
              const idx = groupIdx.get(it.order.id);
              if (idx === undefined) {
                groupIdx.set(it.order.id, groupedOrders.length);
                groupedOrders.push({ order: it.order, items: [it] });
              } else {
                groupedOrders[idx].items.push(it);
              }
            }

            const badgeMap: Record<string, { text: string; cls: string }> = {
              NEW: { text: "MỚI", cls: "bg-amber-600 text-white" },
              ROUTED: { text: "CHỜ ĐẨY", cls: "bg-sky-600 text-white" },
              PENDING: { text: "TẠM GIỮ", cls: "bg-yellow-600 text-white" },
              HAS_ISSUE: { text: "CÓ LỖI", cls: "bg-rose-600 text-white" },
              FF_DONE: {
                text: "FF DONE",
                cls: "border border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300",
              },
              TRACKING_UPDATED: {
                text: "TRACKED",
                cls: "border border-teal-300 bg-teal-50 text-teal-800 dark:border-teal-500/30 dark:bg-teal-500/15 dark:text-teal-300",
              },
              CANCELLED: {
                text: "HỦY",
                cls: "border border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-600 dark:bg-slate-700/40 dark:text-slate-300",
              },
            };

            if (groupedOrders.length === 0) {
              return (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-10 text-center text-xs text-[var(--text-secondary)]">
                  {loadingOrders
                    ? "Đang tải đơn hàng..."
                    : "Không có đơn hàng nào khớp bộ lọc hiện tại."}
                </div>
              );
            }

            return (
              <div className="space-y-3">
                <div className="flex items-center justify-between px-1 text-xs text-[var(--text-secondary)]">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={items.length > 0 && selectedIds.length === items.length}
                      onChange={(e) =>
                        setSelectedIds(e.target.checked ? items.map((i) => i.id) : [])
                      }
                    />
                    <span>
                      Chọn tất cả {items.length} dòng trên trang này ({groupedOrders.length} đơn)
                    </span>
                  </label>
                </div>

                {groupedOrders.map(({ order, items: orderItems }) => {
                  const orderItemIds = orderItems.map((i) => i.id);
                  const allSelected = orderItemIds.every((id) => selectedIds.includes(id));
                  const uniqueFactories = new Set(
                    orderItems.map((i) => i.factoryCode).filter(Boolean),
                  );
                  const isMultiFactory = uniqueFactories.size > 1;
                  const isIncomplete = order.expectedQty > 0 && order.doneQty < order.expectedQty;
                  const hasMissingSync = orderItems.some((i) => i.issueTag === "MISSING_ITEM_SYNC");
                  const hasAnyNeedsFf = orderItems.some((i) =>
                    ["NEW", "ROUTED", "PENDING", "HAS_ISSUE"].includes(i.status),
                  );
                  const mergedIntoCode =
                    orderItems
                      .filter((i) => !i.mergedFromOrderCode)
                      .map((i) => extractMergedIntoOrderCode(i.factoryNote))
                      .find(Boolean) ?? null;

                  // Detect same-address sibling NORMAL order on the current page (within 7 days)
                  const orderCustNorm = (order.customerName ?? "").trim().toLowerCase();
                  const orderZip5 = normalizeZip5Client(order.zip);
                  const orderTimeMs = new Date(order.orderDate).getTime();
                  const sameAddrSibling =
                    order.orderKind === "NORMAL" &&
                    !mergedIntoCode &&
                    orderCustNorm &&
                    orderCustNorm !== "unknown" &&
                    orderZip5
                      ? groupedOrders.find(({ order: other }) => {
                          if (other.id === order.id) return false;
                          if (other.storeCode !== order.storeCode) return false;
                          if (other.orderKind !== "NORMAL") return false;
                          if ((other.customerName ?? "").trim().toLowerCase() !== orderCustNorm) {
                            return false;
                          }
                          if (normalizeZip5Client(other.zip) !== orderZip5) return false;
                          const diffDays =
                            Math.abs(new Date(other.orderDate).getTime() - orderTimeMs) /
                            (24 * 60 * 60 * 1000);
                          return diffDays <= 7;
                        })?.order
                      : undefined;

                  return (
                    <div
                      key={order.id}
                      className={`rounded-xl border bg-[var(--bg-card)] overflow-hidden shadow-xs transition ${
                        hasMissingSync
                          ? "border-rose-500/60"
                          : hasAnyNeedsFf
                            ? "border-amber-500/40"
                            : "border-[var(--border)]"
                      }`}
                    >
                      {/* Parent Order Header */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[var(--border)]/70 bg-[var(--bg-secondary)]/50 px-3.5 py-2 text-xs">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked
                                ? Array.from(new Set([...prev, ...orderItemIds]))
                                : prev.filter((id) => !orderItemIds.includes(id)),
                            )
                          }
                        />
                        <span className="rounded bg-[var(--bg-card)] border border-[var(--border)] px-1.5 py-0.5 font-mono text-[11px] font-bold">
                          {order.storeCode}
                        </span>
                        <span className="font-mono text-sm font-bold">{order.orderCode}</span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {order.orderDate.slice(0, 10)} ·{" "}
                          {FFM_ORDER_KIND_LABELS[
                            order.orderKind as keyof typeof FFM_ORDER_KIND_LABELS
                          ] ?? order.orderKind}
                        </span>

                        <span className="text-[var(--border)]">|</span>
                        <span className="font-medium">{order.customerName}</span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {order.city}
                          {order.stateCode ? `, ${order.stateCode}` : ""} {order.zip} (
                          {order.countryCode})
                        </span>

                        <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                          {sameAddrSibling && (
                            <button
                              type="button"
                              onClick={() =>
                                void handleMergeOrder(
                                  order.id,
                                  order.orderCode,
                                  sameAddrSibling.orderCode,
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-full border border-violet-300 bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-800 hover:bg-violet-100 dark:border-violet-500/35 dark:bg-violet-500/15 dark:text-violet-200 transition"
                              title="Phát hiện cùng người nhận & địa chỉ — bấm để gộp đơn"
                            >
                              <Link2 size={11} /> Trùng địa chỉ với {sameAddrSibling.orderCode}
                            </button>
                          )}
                          {mergedIntoCode ? (
                            <button
                              type="button"
                              onClick={() => void handleUnmergeOrder(order.id, order.orderCode)}
                              className="inline-flex items-center gap-1 rounded-full border border-violet-400 bg-violet-100 px-2.5 py-0.5 text-[11px] font-semibold text-violet-900 hover:bg-rose-50 hover:border-rose-300 hover:text-rose-700 dark:border-violet-500/40 dark:bg-violet-500/20 dark:text-violet-200 transition"
                              title="Bấm để bỏ liên kết gộp đơn"
                            >
                              <Unlink size={11} /> Gộp vào {mergedIntoCode}
                            </button>
                          ) : (
                            (order.orderKind === "NORMAL" || order.orderKind === "MANUAL") && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleMergeOrder(
                                    order.id,
                                    order.orderCode,
                                    sameAddrSibling?.orderCode,
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--bg-card)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-violet-400 hover:text-violet-700 dark:hover:text-violet-300 transition"
                                title={
                                  order.orderKind === "MANUAL"
                                    ? "Gộp đơn Manual này vào đơn Shopify gốc (tự chuyển cost & xóa card trùng)"
                                    : "Gộp đơn này vào một đơn cùng địa chỉ khác"
                                }
                              >
                                <Link2 size={11} /> Gộp đơn
                              </button>
                            )
                          )}
                          {isMultiFactory && (
                            <span className="rounded-full border border-indigo-300 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-800 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300">
                              Chia {uniqueFactories.size} xưởng
                            </span>
                          )}
                          {hasMissingSync && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-rose-600 px-2.5 py-0.5 text-[11px] font-bold text-white">
                              <AlertTriangle size={10} /> Thiếu item Printify/InkHub
                            </span>
                          )}
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                              isIncomplete
                                ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-500/35 dark:bg-amber-500/15 dark:text-amber-200"
                                : "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300"
                            }`}
                          >
                            {order.doneQty}/{order.expectedQty} item đã FF
                          </span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${
                              order.orderTotalCost > 0
                                ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/35 dark:bg-emerald-500/15 dark:text-emerald-300"
                                : "border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300"
                            }`}
                          >
                            {order.orderTotalCost > 0
                              ? `Cost: $${order.orderTotalCost.toFixed(2)}`
                              : "Chưa có Cost"}
                          </span>
                        </div>
                      </div>

                      {/* Child Items */}
                      <div className="divide-y divide-[var(--border)]/50">
                        {orderItems.map((item) => {
                          const badge = badgeMap[item.status];
                          const img = thumbUrl(item.imageUrl);
                          const isMissingCost =
                            item.costSource !== "MERGED_PLACEHOLDER" &&
                            (item.totalCost === null || item.totalCost <= 0) &&
                            ["FF_DONE", "TRACKING_UPDATED", "ROUTED"].includes(item.status);
                          const accentBar =
                            item.status === "NEW"
                              ? "border-l-amber-500 bg-amber-500/[0.03]"
                              : item.status === "ROUTED"
                                ? "border-l-sky-500 bg-sky-500/[0.03]"
                                : item.status === "PENDING"
                                  ? "border-l-yellow-500 bg-yellow-500/[0.03]"
                                  : item.status === "HAS_ISSUE" ||
                                      item.issueTag === "MISSING_ITEM_SYNC"
                                    ? "border-l-rose-500 bg-rose-500/[0.04]"
                                    : "border-l-emerald-500/40";

                          return (
                            <div
                              key={item.id}
                              className={`border-l-4 ${accentBar} px-3.5 py-2.5 flex flex-col xl:flex-row xl:items-center gap-3`}
                            >
                              {/* Left: Checkbox + Thumbnail + Product Details */}
                              <div className="flex items-start gap-2.5 flex-1 min-w-0">
                                <input
                                  type="checkbox"
                                  className="mt-1"
                                  checked={selectedIds.includes(item.id)}
                                  onChange={(e) =>
                                    setSelectedIds((prev) =>
                                      e.target.checked
                                        ? [...prev, item.id]
                                        : prev.filter((id) => id !== item.id),
                                    )
                                  }
                                />
                                {img ? (
                                  <img
                                    src={img}
                                    alt={item.parsedTitle}
                                    loading="lazy"
                                    className="h-12 w-12 shrink-0 rounded-lg border border-[var(--border)] object-cover bg-[var(--bg-primary)]"
                                  />
                                ) : (
                                  <div className="h-12 w-12 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] flex items-center justify-center text-[var(--text-secondary)]">
                                    <Package size={18} />
                                  </div>
                                )}
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {badge && (
                                      <span
                                        className={`rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wide ${badge.cls}`}
                                      >
                                        {badge.text}
                                      </span>
                                    )}
                                    <span className="font-semibold text-xs truncate">
                                      {item.parsedTitle}
                                    </span>
                                    <span className="rounded bg-[var(--bg-secondary)] px-1.5 py-0.5 font-mono text-[11px] font-bold">
                                      ×{item.quantity}
                                    </span>
                                    {(() => {
                                      const splitOrderId = extractSplitOrderId(item.factoryNote);
                                      if (!splitOrderId) return null;
                                      return (
                                        <span
                                          className="rounded-md border border-indigo-300 bg-indigo-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-800 dark:border-indigo-500/35 dark:bg-indigo-500/15 dark:text-indigo-200"
                                          title="Mã đơn tách đã được gộp vào dòng sản phẩm này"
                                        >
                                          Order ID: {splitOrderId}
                                        </span>
                                      );
                                    })()}
                                    {item.mergedFromOrderCode && (
                                      <span className="inline-flex items-center gap-1 rounded-md border border-indigo-300 bg-indigo-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-800 dark:border-indigo-500/35 dark:bg-indigo-500/15 dark:text-indigo-200">
                                        <span>
                                          Order ID: {item.mergedFromOrderCode.replace(/^#/, "")}
                                        </span>
                                        {item.mergedFromOrderId && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void handleUnmergeOrder(
                                                item.mergedFromOrderId as string,
                                                item.mergedFromOrderCode as string,
                                              )
                                            }
                                            title={`Bỏ gộp đơn ${item.mergedFromOrderCode} ra khỏi ${order.orderCode}`}
                                            className="ml-0.5 rounded hover:bg-rose-200/70 hover:text-rose-700 p-0.5 transition cursor-pointer"
                                          >
                                            <Unlink size={10} />
                                          </button>
                                        )}
                                      </span>
                                    )}
                                    {(() => {
                                      if (item.mergedFromOrderCode) return null;
                                      const itemMergedInto = extractMergedIntoOrderCode(
                                        item.factoryNote,
                                      );
                                      if (!itemMergedInto) return null;
                                      return (
                                        <span
                                          className="rounded-md border border-violet-300 bg-violet-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-800 dark:border-violet-500/35 dark:bg-violet-500/15 dark:text-violet-200"
                                          title="Sản phẩm này được gộp FF chung vào đơn đích"
                                        >
                                          Gộp vào: {itemMergedInto}
                                        </span>
                                      );
                                    })()}
                                    {item.splitFromItemId && (
                                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-600 dark:text-indigo-300">
                                        Đã tách dòng
                                      </span>
                                    )}
                                    {item.quantity >= 2 && (
                                      <button
                                        type="button"
                                        onClick={() => void handleSplitItem(item)}
                                        className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-0.5 text-[10px] font-medium hover:border-emerald-500 hover:text-emerald-600 transition"
                                        title="Tách dòng để đẩy mỗi cái sang 1 xưởng khác nhau"
                                      >
                                        <Scissors size={10} /> Tách dòng
                                      </button>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-[var(--text-secondary)] flex flex-wrap items-center gap-2">
                                    <span>
                                      {item.color || "—"} / {item.size || "—"}
                                    </span>
                                    {item.sku && (
                                      <span className="font-mono text-[10px]">SKU: {item.sku}</span>
                                    )}
                                    {item.trackingNumber && (
                                      <span className="font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                                        Track: {item.trackingNumber}
                                      </span>
                                    )}
                                  </div>
                                  {item.personalizeText && (
                                    <div className="mt-1 inline-block rounded-md border border-purple-300 bg-purple-50 px-2 py-0.5 text-[11px] font-medium text-purple-900 dark:border-purple-500/35 dark:bg-purple-500/15 dark:text-purple-200">
                                      Custom: {item.personalizeText}
                                    </div>
                                  )}
                                </div>
                              </div>

                              {/* Right: Factory + Status + Cost + Issue/Note Controls */}
                              <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 shrink-0">
                                <select
                                  value={item.factoryCode ?? ""}
                                  onChange={(e) =>
                                    void handleInlinePatch(item, {
                                      factoryCode: e.target.value || null,
                                    })
                                  }
                                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs font-medium min-w-[125px]"
                                >
                                  <option value="">-- Chọn xưởng --</option>
                                  {factories.map((f) => (
                                    <option key={f.code} value={f.code}>
                                      {f.label}
                                    </option>
                                  ))}
                                </select>

                                <select
                                  value={item.status}
                                  onChange={(e) =>
                                    void handleInlinePatch(item, { status: e.target.value })
                                  }
                                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs min-w-[140px]"
                                >
                                  {Object.entries(FFM_ITEM_STATUS_LABELS).map(([k, v]) => (
                                    <option key={k} value={k}>
                                      {v}
                                    </option>
                                  ))}
                                </select>

                                {/* Inline Cost input */}
                                <div className="relative flex items-center">
                                  <span className="absolute left-2 text-[11px] text-[var(--text-secondary)]">
                                    $
                                  </span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    defaultValue={
                                      item.totalCost !== null ? String(item.totalCost) : ""
                                    }
                                    key={`${item.id}-cost-${item.totalCost ?? "none"}`}
                                    placeholder={isMissingCost ? "Thiếu!" : "Cost"}
                                    title={
                                      item.costSource
                                        ? `Nguồn Cost: ${item.costSource} (Enter để sửa tay)`
                                        : "Nhập Cost ($) rồi bấm Enter để lưu"
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        const raw = e.currentTarget.value.trim();
                                        const val = raw ? Number(raw) : null;
                                        if (val !== null && (!Number.isFinite(val) || val < 0)) {
                                          toast.error("Cost không hợp lệ");
                                          return;
                                        }
                                        void handleInlinePatch(item, { totalCost: val });
                                      }
                                    }}
                                    className={`w-24 rounded-lg border pl-5 pr-2 py-1.5 font-mono text-xs ${
                                      isMissingCost
                                        ? "border-amber-500 bg-amber-500/10 placeholder:text-amber-600"
                                        : "border-[var(--border)] bg-[var(--bg-primary)]"
                                    }`}
                                  />
                                </div>

                                <div className="flex flex-col gap-1 w-48">
                                  <select
                                    value={item.issueTag ?? ""}
                                    onChange={(e) =>
                                      void handleInlinePatch(item, {
                                        issueTag: e.target.value || null,
                                      })
                                    }
                                    className={`w-full rounded-lg border px-2 py-1 text-[11px] ${
                                      item.issueTag
                                        ? "border-rose-500/60 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                                        : "border-[var(--border)] bg-[var(--bg-primary)]"
                                    }`}
                                  >
                                    <option value="">Không có Issue</option>
                                    {Object.entries(FFM_ISSUE_TAG_LABELS).map(([k, v]) => (
                                      <option key={k} value={k}>
                                        {v}
                                      </option>
                                    ))}
                                  </select>
                                  <input
                                    defaultValue={item.factoryNote ?? ""}
                                    key={`${item.id}-note-${item.version}`}
                                    placeholder="Ghi chú xưởng (Enter)..."
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        void handleInlinePatch(item, {
                                          factoryNote: e.currentTarget.value || null,
                                        });
                                      }
                                    }}
                                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-[11px]"
                                  />
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* Pagination */}
          {total > 40 && (
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>
                Hiển thị trang {page} / {Math.ceil(total / 40)} (tổng {total} đơn)
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="btn btn-secondary text-xs"
                >
                  Trang trước
                </button>
                <button
                  type="button"
                  disabled={page * 40 >= total}
                  onClick={() => setPage((p) => p + 1)}
                  className="btn btn-secondary text-xs"
                >
                  Trang sau
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === "costs" && <CostReportTab stores={stores} availableMonths={availableMonths} />}
      {activeTab === "ckf" && <CkfTab stores={stores} />}
      {activeTab === "merchize" && <MerchizeTab stores={stores} />}
      {activeTab === "inkhub" && <InkhubTab />}
      {activeTab === "tracking" && <TrackingTab />}
      {activeTab === "settings" && (
        <SettingsTab
          factories={factories}
          stores={stores}
          appStores={appStores}
          canConfig={canConfig}
          onReloadBase={loadBase}
          onImported={loadOrders}
        />
      )}

      {/* Create Manual / Reship Order Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-[var(--border)] bg-[var(--bg-card)] p-5 space-y-3">
            <h3 className="text-base font-semibold">Tạo đơn Manual / Reship / Sample</h3>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <select
                value={newOrder.storeCode}
                onChange={(e) => setNewOrder({ ...newOrder, storeCode: e.target.value })}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              >
                {stores.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.code} — {s.label}
                  </option>
                ))}
              </select>
              <select
                value={newOrder.orderKind}
                onChange={(e) =>
                  setNewOrder({
                    ...newOrder,
                    orderKind: e.target.value as "NORMAL" | "RESHIP" | "MANUAL" | "SAMPLE",
                  })
                }
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              >
                <option value="RESHIP">Reship</option>
                <option value="MANUAL">Manual</option>
                <option value="SAMPLE">Sample</option>
              </select>
              <input
                placeholder="Mã đơn (vd #TM38389-RS)"
                value={newOrder.orderCode}
                onChange={(e) => setNewOrder({ ...newOrder, orderCode: e.target.value })}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <input
                placeholder="Mã đơn gốc (nếu Reship)"
                value={newOrder.originalOrderCode}
                onChange={(e) => setNewOrder({ ...newOrder, originalOrderCode: e.target.value })}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <input
                placeholder="Tên khách hàng *"
                value={newOrder.customerName}
                onChange={(e) => setNewOrder({ ...newOrder, customerName: e.target.value })}
                className="col-span-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <input
                placeholder="Địa chỉ"
                value={newOrder.address1}
                onChange={(e) => setNewOrder({ ...newOrder, address1: e.target.value })}
                className="col-span-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <input
                placeholder="City"
                value={newOrder.city}
                onChange={(e) => setNewOrder({ ...newOrder, city: e.target.value })}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <div className="grid grid-cols-2 gap-1">
                <input
                  placeholder="State"
                  value={newOrder.stateCode}
                  onChange={(e) => setNewOrder({ ...newOrder, stateCode: e.target.value })}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5"
                />
                <input
                  placeholder="Zip"
                  value={newOrder.zip}
                  onChange={(e) => setNewOrder({ ...newOrder, zip: e.target.value })}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5"
                />
              </div>
              <input
                placeholder="Tên sản phẩm - Màu / Size *"
                value={newOrder.itemTitle}
                onChange={(e) => setNewOrder({ ...newOrder, itemTitle: e.target.value })}
                className="col-span-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <select
                value={newOrder.factoryCode}
                onChange={(e) => setNewOrder({ ...newOrder, factoryCode: e.target.value })}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              >
                <option value="">-- Chọn xưởng FF --</option>
                {factories.map((f) => (
                  <option key={f.code} value={f.code}>
                    {f.label}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                value={newOrder.quantity}
                onChange={(e) =>
                  setNewOrder({ ...newOrder, quantity: Number(e.target.value) || 1 })
                }
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
              <input
                placeholder="Ghi chú cho xưởng"
                value={newOrder.factoryNote}
                onChange={(e) => setNewOrder({ ...newOrder, factoryNote: e.target.value })}
                className="col-span-2 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="btn btn-secondary text-xs"
              >
                Hủy
              </button>
              <button type="button" onClick={handleCreateOrder} className="btn btn-primary text-xs">
                Tạo đơn
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

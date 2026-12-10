"use client";

import {
  CheckSquare,
  Download,
  Layers,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Truck,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  FFM_ISSUE_TAG_LABELS,
  FFM_ITEM_STATUS_LABELS,
  FFM_ORDER_KIND_LABELS,
} from "@/lib/fulfillment/constants";
import { SettingsTab } from "./SettingsTab";
import type {
  AppStoreSummaryDto,
  FfmFactoryDto,
  FfmOrderItemDto,
  FfmStoreConfigDto,
} from "./types";
import { CkfTab, InkhubTab, MerchizeTab, TrackingTab } from "./WorkflowTabs";

type ActiveTab = "orders" | "ckf" | "merchize" | "inkhub" | "tracking" | "settings";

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
  const [availableMonths, setAvailableMonths] = useState<string[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(false);

  // Filters (default to NEEDS_FF so unfinished/new orders appear first)
  const [storeFilter, setStoreFilter] = useState("");
  const [monthFilter, setMonthFilter] = useState("");
  const [factoryFilter, setFactoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("NEEDS_FF");
  const [sortBy, setSortBy] = useState<"priority" | "newest" | "order_desc">("priority");
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkFactory, setBulkFactory] = useState("");
  const [bulkStatus, setBulkStatus] = useState("");

  // Shopify sync modal state
  const [syncStore, setSyncStore] = useState("TM");
  const [syncLoading, setSyncLoading] = useState(false);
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

  const handleInlinePatch = async (item: FfmOrderItemDto, patch: Record<string, string | null>) => {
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
    setItems((prev) => prev.map((it) => (it.id === item.id ? data.item : it)));
    toast.success(`Đã cập nhật ${item.order.orderCode}`);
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
      toast.success(
        `Preview Shopify (${syncStore}): tìm thấy ${data.orderCount} đơn mới (${data.itemCount} dòng).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi kéo đơn Shopify");
    } finally {
      setSyncLoading(false);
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
            Điều phối đa store – đa xưởng chuẩn hóa (thay Tool FF &amp; VMG SHOPIFY FFM) · Đang đăng
            nhập: <span className="font-mono">{userEmail}</span>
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
              NEW: "text-amber-600 dark:text-amber-400",
              ROUTED: "text-sky-600 dark:text-sky-400",
              PENDING: "text-yellow-600 dark:text-yellow-400",
              FF_DONE: "text-emerald-600 dark:text-emerald-400",
              TRACKING_UPDATED: "text-teal-600 dark:text-teal-400",
              HAS_ISSUE: "text-rose-600 dark:text-rose-400",
              CANCELLED: "text-[var(--text-secondary)]",
            };
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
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
                      setStatusFilter("");
                      setPage(1);
                    }}
                    className={`rounded-lg px-3 py-1.5 text-xs font-medium transition border ${
                      statusFilter === ""
                        ? "bg-emerald-600 text-white border-emerald-600 shadow-sm"
                        : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    Tất cả đơn: {allCount}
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
                setSortBy(e.target.value as "priority" | "newest" | "order_desc");
                setPage(1);
              }}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs"
            >
              <option value="priority">Sắp xếp: Ưu tiên đơn cần FF</option>
              <option value="newest">Sắp xếp: Ngày đơn mới nhất</option>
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

          {/* Master Table */}
          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="p-2.5 w-8">
                    <input
                      type="checkbox"
                      checked={items.length > 0 && selectedIds.length === items.length}
                      onChange={(e) =>
                        setSelectedIds(e.target.checked ? items.map((i) => i.id) : [])
                      }
                    />
                  </th>
                  <th className="p-2.5">Store / Mã đơn</th>
                  <th className="p-2.5">Xưởng FF (Chuẩn)</th>
                  <th className="p-2.5">Trạng thái</th>
                  <th className="p-2.5">Khách hàng &amp; Địa chỉ</th>
                  <th className="p-2.5">Sản phẩm / Variant / Personalize</th>
                  <th className="p-2.5">SL</th>
                  <th className="p-2.5">Note Xưởng / Issue</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const rowHighlight =
                    item.status === "NEW"
                      ? "bg-amber-500/[0.06] border-l-4 border-l-amber-500"
                      : item.status === "ROUTED"
                        ? "bg-sky-500/[0.05] border-l-4 border-l-sky-500"
                        : item.status === "PENDING"
                          ? "bg-yellow-500/[0.06] border-l-4 border-l-yellow-500"
                          : item.status === "HAS_ISSUE"
                            ? "bg-rose-500/[0.07] border-l-4 border-l-rose-500"
                            : "border-l-4 border-l-transparent";

                  const badgeMap: Record<string, { text: string; cls: string }> = {
                    NEW: {
                      text: "MỚI",
                      cls: "bg-amber-500 text-white",
                    },
                    ROUTED: {
                      text: "CHỜ ĐẨY",
                      cls: "bg-sky-500 text-white",
                    },
                    PENDING: {
                      text: "TẠM GIỮ",
                      cls: "bg-yellow-500 text-white",
                    },
                    HAS_ISSUE: {
                      text: "CÓ LỖI",
                      cls: "bg-rose-500 text-white",
                    },
                    FF_DONE: {
                      text: "DONE",
                      cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                    },
                    TRACKING_UPDATED: {
                      text: "TRACKED",
                      cls: "bg-teal-500/15 text-teal-700 dark:text-teal-300",
                    },
                  };
                  const badge = badgeMap[item.status];

                  return (
                    <tr
                      key={item.id}
                      className={`border-b border-[var(--border)]/40 align-top ${rowHighlight}`}
                    >
                      <td className="p-2.5">
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(item.id)}
                          onChange={(e) =>
                            setSelectedIds((prev) =>
                              e.target.checked
                                ? [...prev, item.id]
                                : prev.filter((id) => id !== item.id),
                            )
                          }
                        />
                      </td>
                      <td className="p-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-semibold">
                            [{item.order.storeCode}] {item.order.orderCode}
                          </span>
                          {badge && (
                            <span
                              className={`rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wide ${badge.cls}`}
                            >
                              {badge.text}
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-[var(--text-secondary)]">
                          {item.order.orderDate.slice(0, 10)} ·{" "}
                          {FFM_ORDER_KIND_LABELS[
                            item.order.orderKind as keyof typeof FFM_ORDER_KIND_LABELS
                          ] ?? item.order.orderKind}
                        </div>
                        {item.trackingNumber && (
                          <div className="text-[10px] font-mono text-emerald-500 mt-0.5">
                            {item.trackingNumber}
                          </div>
                        )}
                      </td>
                      <td className="p-2.5">
                        <select
                          value={item.factoryCode ?? ""}
                          onChange={(e) =>
                            void handleInlinePatch(item, {
                              factoryCode: e.target.value || null,
                            })
                          }
                          className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs font-medium"
                        >
                          <option value="">-- Chọn xưởng --</option>
                          {factories.map((f) => (
                            <option key={f.code} value={f.code}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="p-2.5">
                        <select
                          value={item.status}
                          onChange={(e) => void handleInlinePatch(item, { status: e.target.value })}
                          className="rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
                        >
                          {Object.entries(FFM_ITEM_STATUS_LABELS).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="p-2.5 max-w-[200px]">
                        <div className="font-medium truncate">{item.order.customerName}</div>
                        <div className="text-[11px] text-[var(--text-secondary)] truncate">
                          {item.order.city}, {item.order.stateCode} {item.order.zip} (
                          {item.order.countryCode})
                        </div>
                      </td>
                      <td className="p-2.5 max-w-[280px]">
                        <div className="font-medium">{item.parsedTitle}</div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {item.color || "—"} / {item.size || "—"}
                        </div>
                        {item.personalizeText && (
                          <div className="mt-1 rounded bg-purple-500/10 px-1.5 py-0.5 text-[11px] text-purple-400">
                            Custom: {item.personalizeText}
                          </div>
                        )}
                      </td>
                      <td className="p-2.5 font-semibold">{item.quantity}</td>
                      <td className="p-2.5 space-y-1 min-w-[180px]">
                        <select
                          value={item.issueTag ?? ""}
                          onChange={(e) =>
                            void handleInlinePatch(item, { issueTag: e.target.value || null })
                          }
                          className="w-full rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-0.5 text-[11px]"
                        >
                          <option value="">Không có Issue Tag</option>
                          {Object.entries(FFM_ISSUE_TAG_LABELS).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </select>
                        <input
                          defaultValue={item.factoryNote ?? ""}
                          placeholder="Ghi chú xưởng (Enter để lưu)..."
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              void handleInlinePatch(item, {
                                factoryNote: e.currentTarget.value || null,
                              });
                            }
                          }}
                          className="w-full rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-0.5 text-[11px]"
                        />
                      </td>
                    </tr>
                  );
                })}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="p-8 text-center text-[var(--text-secondary)]">
                      {loadingOrders
                        ? "Đang tải đơn hàng..."
                        : "Chưa có đơn hàng nào khớp bộ lọc. Hãy bấm 'Preview đơn mới' để kéo đơn từ Shopify hoặc tạo đơn thủ công."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          {total > 40 && (
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>
                Hiển thị trang {page} / {Math.ceil(total / 40)} (tổng {total} dòng item)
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

"use client";

import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  History,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import {
  ListingUpdateDesignModal,
  RevisionRollbackModal,
} from "@/components/DesignSyncModals";

import ListingOrdersChart, {
  type ListingOrderChartPoint,
  ListingOrdersSparkline,
} from "./ListingOrdersChart";

interface Listing {
  id: string;
  title: string;
  status: string;
  priceUsd: number;
  designId?: string | null;
  designName?: string | null;
  appliedDesignVersion?: number;
  currentDesignVersion?: number | null;
  blockPrintifyMockups?: boolean;
  revisionCount?: number;
  shopifyProductId: string | null;
  printifyProductId: string | null;
  createdAt: string;
  variants: Array<{ id: string; colorName: string; colorHex: string }>;
  publishJobs: Array<{ id: string; stage: string; status: string }>;
}

interface ListingOrderStats {
  orderCount: number;
  daily: Array<{ date: string; count: number }>;
}

interface Store {
  id: string;
  name: string;
}

const PAGE_SIZE = 20;
const ALL_LISTINGS_ID = "__all__";

const STATUS_CONFIG: Record<string, { label: string; color: string; icon: React.ReactNode }> = {
  PUBLISHING: {
    label: "Publishing...",
    color: "#3b82f6",
    icon: <Loader2 size={14} className="animate-spin" />,
  },
  ACTIVE: { label: "Active", color: "#22c55e", icon: <CheckCircle2 size={14} /> },
  PARTIAL_FAILURE: {
    label: "Partial Failure",
    color: "#f59e0b",
    icon: <AlertTriangle size={14} />,
  },
  FAILED: { label: "Failed", color: "#ef4444", icon: <XCircle size={14} /> },
};

const FILTER_TABS = [
  { key: "all", label: "All" },
  { key: "ACTIVE", label: "Active" },
  { key: "PARTIAL_FAILURE", label: "Partial" },
  { key: "FAILED", label: "Failed" },
];

function toDateInputValue(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function daysAgo(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return toDateInputValue(date);
}

function buildChartData(
  stats: ListingOrderStats | undefined,
  from: string,
  to: string,
): ListingOrderChartPoint[] {
  if (!stats || !from || !to || from > to) return [];

  const counts = new Map(stats.daily.map((point) => [point.date, point.count]));
  const points: ListingOrderChartPoint[] = [];
  const current = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);

  while (current <= end) {
    const date = toDateInputValue(current);
    points.push({ date, count: counts.get(date) ?? 0 });
    current.setUTCDate(current.getUTCDate() + 1);
  }

  return points;
}

interface Props {
  initialListings: Listing[];
  initialTotal: number;
  stores: Store[];
}

export default function ListingsClient({ initialListings, initialTotal, stores }: Props) {
  const router = useRouter();
  const idPrefix = useId().replace(/:/g, "");
  const [listings, setListings] = useState<Listing[]>(initialListings);
  const [total, setTotal] = useState(initialTotal);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("all");
  const [selectedStoreId, setSelectedStoreId] = useState("");
  const [orderStats, setOrderStats] = useState<Record<string, ListingOrderStats>>({});
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [selectedListingId, setSelectedListingId] = useState(ALL_LISTINGS_ID);
  const [listingPickerOpen, setListingPickerOpen] = useState(false);
  const [listingSearch, setListingSearch] = useState("");
  const [editingDesignListing, setEditingDesignListing] = useState<Listing | null>(null);
  const [historyListing, setHistoryListing] = useState<Listing | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRetryIds, setSelectedRetryIds] = useState<Set<string>>(new Set());
  const [bulkRetrying, setBulkRetrying] = useState(false);

  const retryableListings = listings.filter(
    (l) => l.status === "FAILED" || l.status === "PARTIAL_FAILURE",
  );

  const fromDate = daysAgo(29);
  const toDate = toDateInputValue(new Date());

  useEffect(() => {
    if (
      selectedListingId !== ALL_LISTINGS_ID &&
      !listings.some((listing) => listing.id === selectedListingId)
    ) {
      setSelectedListingId(ALL_LISTINGS_ID);
    }
  }, [listings, selectedListingId]);

  useEffect(() => {
    if (listings.length === 0 && total === 0) {
      setOrderStats({});
      setOrdersLoading(false);
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams({ from: fromDate, to: toDate });
    if (selectedListingId === ALL_LISTINGS_ID) {
      params.set("aggregate", "true");
      params.set("status", filter);
      if (selectedStoreId) params.set("storeId", selectedStoreId);
    } else {
      for (const listing of listings) params.append("listingId", listing.id);
    }

    setOrdersLoading(true);
    fetch(`/api/listings/order-stats?${params.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Unable to load listing order stats");
        return response.json() as Promise<{ stats: Record<string, ListingOrderStats> }>;
      })
      .then((data) => setOrderStats(data.stats))
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setOrderStats({});
      })
      .finally(() => {
        if (!controller.signal.aborted) setOrdersLoading(false);
      });

    return () => controller.abort();
  }, [filter, fromDate, listings, selectedListingId, selectedStoreId, toDate, total]);

  async function fetchListings(
    status: string,
    storeId = selectedStoreId,
    nextPage = page,
    q = searchQuery,
  ) {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        status,
        page: String(nextPage),
        limit: String(PAGE_SIZE),
      });
      if (storeId) params.set("storeId", storeId);
      if (q.trim()) params.set("q", q.trim());

      const url = `/api/listings?${params.toString()}`;
      const res = await fetch(url);
      const data = await res.json();
      if (res.ok) {
        setListings(data.listings);
        setTotal(data.total);
        setPage(data.page);
        setSelectedRetryIds(new Set());
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }

  function handleFilterChange(key: string) {
    setFilter(key);
    setPage(1);
    fetchListings(key, selectedStoreId, 1, searchQuery);
  }

  function handleStoreChange(storeId: string) {
    setSelectedStoreId(storeId);
    setPage(1);
    fetchListings(filter, storeId, 1, searchQuery);
  }

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPage(1);
    fetchListings(filter, selectedStoreId, 1, searchQuery);
  }

  function handlePageChange(nextPage: number) {
    if (nextPage < 1 || nextPage > totalPages || nextPage === page) return;
    fetchListings(filter, selectedStoreId, nextPage, searchQuery);
  }

  function toggleRetrySelect(id: string) {
    setSelectedRetryIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleBulkRetry() {
    const targets = retryableListings.filter((l) => selectedRetryIds.has(l.id));
    if (targets.length === 0) return;
    setBulkRetrying(true);
    let okCount = 0;
    let failCount = 0;
    try {
      const CONCURRENCY = 3;
      let idx = 0;
      const runWorker = async () => {
        while (idx < targets.length) {
          const item = targets[idx++];
          const endpoint =
            item.status === "PARTIAL_FAILURE"
              ? `/api/listings/${item.id}/retry-printify`
              : `/api/listings/${item.id}/force-republish`;
          try {
            const res = await fetch(endpoint, { method: "POST" });
            if (res.ok) okCount++;
            else failCount++;
          } catch {
            failCount++;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => runWorker()),
      );
      if (okCount > 0 && failCount === 0) {
        toast.success(`Đã kích hoạt retry cho ${okCount} listing lỗi!`);
      } else if (okCount > 0) {
        toast.warning(`Đã retry ${okCount} listing, ${failCount} listing chưa kích hoạt được.`);
      } else {
        toast.error(`Không retry được ${failCount} listing đã chọn.`);
      }
      setSelectedRetryIds(new Set());
      await fetchListings(filter, selectedStoreId, page, searchQuery);
    } finally {
      setBulkRetrying(false);
    }
  }

  async function handleQuickSync(listing: Listing) {
    setSyncingId(listing.id);
    try {
      const res = await fetch(`/api/listings/${listing.id}/update-design`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "sync_latest", blockPrintifyMockups: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Đồng bộ thất bại");
        return;
      }
      const sync = data.syncResult as
        | {
            shopify?: { synced: boolean; uploadedMediaCount: number; error?: string };
            printify?: { synced: boolean; error?: string };
          }
        | undefined;
      const warnings = [
        sync?.shopify?.error ? `Shopify: ${sync.shopify.error}` : null,
        sync?.printify?.error ? `Printify: ${sync.printify.error}` : null,
      ].filter(Boolean);

      if (warnings.length > 0) {
        toast.warning(
          `Đã cập nhật "${listing.title}" v${data.appliedDesignVersion}, nhưng có cảnh báo: ${warnings.join(" | ")}`,
        );
      } else {
        const shopifyCount = sync?.shopify?.uploadedMediaCount ?? 0;
        toast.success(
          `Đã đồng bộ "${listing.title}" lên v${data.appliedDesignVersion}` +
            (shopifyCount > 0 ? ` (${shopifyCount} ảnh Shopify + Printify)` : ""),
        );
      }
      fetchListings(filter, selectedStoreId, page);
    } catch {
      toast.error("Lỗi mạng khi đồng bộ listing");
    } finally {
      setSyncingId(null);
    }
  }

  const selectedListing = listings.find((listing) => listing.id === selectedListingId);
  const isAllListingsSelected = selectedListingId === ALL_LISTINGS_ID;
  const selectedListingStats = selectedListingId ? orderStats[selectedListingId] : undefined;
  const chartData = buildChartData(selectedListingStats, fromDate, toDate);
  const pickerListings = listings.filter((listing) =>
    (listing.title || "Untitled").toLowerCase().includes(listingSearch.trim().toLowerCase()),
  );

  async function handleDelete(id: string) {
    if (!confirm("Archive listing này?")) return;
    await fetch(`/api/listings/${id}`, { method: "DELETE" });
    const nextPage = listings.length === 1 && page > 1 ? page - 1 : page;
    fetchListings(filter, selectedStoreId, nextPage);
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const firstVisible = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const lastVisible = Math.min(page * PAGE_SIZE, total);

  return (
    <div>
      <div className="flex items-center justify-between" style={{ marginBottom: 24 }}>
        <div>
          <h1 className="page-title">Listings</h1>
          <p className="page-subtitle">Sản phẩm đã publish</p>
        </div>
      </div>

      {/* Filter tabs and store selector */}
      <div
        className="flex items-center justify-between gap-3"
        style={{ marginBottom: 20, flexWrap: "wrap" }}
      >
        <div className="flex gap-2">
          {FILTER_TABS.map((tab) => (
            <button
              type="button"
              key={tab.key}
              onClick={() => handleFilterChange(tab.key)}
              style={{
                padding: "6px 14px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-default)",
                backgroundColor: filter === tab.key ? "var(--color-wise-green)" : "transparent",
                color: filter === tab.key ? "white" : "inherit",
                fontSize: "0.8rem",
                fontWeight: 600,
                cursor: "pointer",
                transition: "all 0.15s",
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2" style={{ flexWrap: "wrap" }}>
          <form onSubmit={handleSearchSubmit} className="flex items-center gap-1.5">
            <div style={{ position: "relative" }}>
              <Search
                size={14}
                style={{
                  position: "absolute",
                  left: 10,
                  top: "50%",
                  transform: "translateY(-50%)",
                  opacity: 0.45,
                  pointerEvents: "none",
                }}
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  const val = e.target.value;
                  setSearchQuery(val);
                  if (val === "") {
                    setPage(1);
                    fetchListings(filter, selectedStoreId, 1, "");
                  }
                }}
                placeholder="Tìm tiêu đề hoặc SKU..."
                style={{
                  width: 210,
                  padding: "6px 10px 6px 30px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-default)",
                  background: "var(--bg-primary)",
                  color: "inherit",
                  fontSize: "0.8rem",
                }}
              />
            </div>
            <button
              type="submit"
              className="btn btn-secondary"
              style={{ padding: "6px 10px", fontSize: "0.78rem" }}
            >
              Tìm
            </button>
          </form>

          <label className="flex items-center gap-2" style={{ fontSize: "0.8rem" }}>
            <span style={{ opacity: 0.6 }}>Store</span>
            <select
              aria-label="Filter listings by store"
              value={selectedStoreId}
              onChange={(event) => handleStoreChange(event.target.value)}
              style={{
                minWidth: 190,
                maxWidth: "min(260px, 70vw)",
                padding: "7px 30px 7px 10px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-default)",
                background: "var(--bg-primary)",
                color: "inherit",
                fontSize: "0.8rem",
                cursor: "pointer",
              }}
            >
              <option value="">All stores</option>
              {stores.map((store) => (
                <option key={store.id} value={store.id}>
                  {store.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {retryableListings.length > 0 && (
        <div
          className="flex items-center justify-between gap-3"
          style={{
            marginBottom: 14,
            padding: "10px 14px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid rgba(245, 158, 11, 0.35)",
            backgroundColor: "rgba(245, 158, 11, 0.08)",
            fontSize: "0.8rem",
            flexWrap: "wrap",
          }}
        >
          <div className="flex items-center gap-3">
            <span style={{ fontWeight: 600 }}>
              Có {retryableListings.length} listing lỗi / chưa hoàn tất trên trang này
            </span>
            <button
              type="button"
              onClick={() => {
                if (selectedRetryIds.size === retryableListings.length) {
                  setSelectedRetryIds(new Set());
                } else {
                  setSelectedRetryIds(new Set(retryableListings.map((l) => l.id)));
                }
              }}
              className="btn btn-secondary"
              style={{ padding: "4px 10px", fontSize: "0.75rem" }}
            >
              {selectedRetryIds.size === retryableListings.length
                ? "Bỏ chọn tất cả"
                : `Chọn tất cả (${retryableListings.length})`}
            </button>
          </div>
          <button
            type="button"
            disabled={selectedRetryIds.size === 0 || bulkRetrying}
            onClick={handleBulkRetry}
            className="btn btn-primary"
            style={{ padding: "5px 12px", fontSize: "0.78rem" }}
          >
            {bulkRetrying ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            Retry đã chọn ({selectedRetryIds.size})
          </button>
        </div>
      )}

      <div className="card" style={{ padding: 20, marginBottom: 20 }}>
        <div className="flex items-center justify-between gap-4" style={{ flexWrap: "wrap" }}>
          <div>
            <h2 style={{ fontWeight: 700, fontSize: "1rem", margin: 0 }}>Orders theo ngày</h2>
            <p style={{ fontSize: "0.78rem", opacity: 0.5, margin: "4px 0 0" }}>
              Tính các order đã gắn với listing đang chọn hoặc toàn bộ listing đang lọc.
            </p>
          </div>
          <div className="flex items-center gap-2" style={{ flexWrap: "wrap" }}>
            <label
              style={{ fontSize: "0.75rem", opacity: 0.6 }}
              htmlFor={`${idPrefix}-listing-order-select`}
            >
              Listing
            </label>
            <div style={{ position: "relative" }}>
              <button
                id={`${idPrefix}-listing-order-select`}
                type="button"
                aria-haspopup="listbox"
                aria-expanded={listingPickerOpen}
                onClick={() => setListingPickerOpen((open) => !open)}
                disabled={listings.length === 0}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  width: 260,
                  maxWidth: "min(260px, 58vw)",
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-default)",
                  background: "var(--bg-primary)",
                  color: "inherit",
                  fontSize: "0.8rem",
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                <span
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {isAllListingsSelected
                    ? "All listings"
                    : selectedListing?.title || "Chọn listing"}
                </span>
                <ChevronDown size={15} style={{ flexShrink: 0, opacity: 0.6 }} />
              </button>
              {listingPickerOpen && (
                <div
                  style={{
                    position: "absolute",
                    zIndex: 20,
                    top: "calc(100% + 6px)",
                    right: 0,
                    width: 280,
                    maxWidth: "min(280px, 72vw)",
                    padding: 8,
                    border: "1px solid var(--border-default)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-primary)",
                    boxShadow: "0 12px 30px rgba(0,0,0,0.18)",
                  }}
                >
                  <div
                    className="flex items-center gap-2"
                    style={{
                      padding: "0 8px",
                      border: "1px solid var(--border-default)",
                      borderRadius: "var(--radius-sm)",
                    }}
                  >
                    <Search size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
                    <input
                      value={listingSearch}
                      onChange={(event) => setListingSearch(event.target.value)}
                      placeholder="Tìm listing..."
                      style={{
                        width: "100%",
                        padding: "8px 0",
                        border: 0,
                        outline: 0,
                        background: "transparent",
                        color: "inherit",
                        fontSize: "0.8rem",
                      }}
                    />
                  </div>
                  <div role="listbox" style={{ maxHeight: 220, overflowY: "auto", marginTop: 6 }}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isAllListingsSelected}
                      onClick={() => {
                        setSelectedListingId(ALL_LISTINGS_ID);
                        setListingPickerOpen(false);
                        setListingSearch("");
                      }}
                      style={{
                        display: "block",
                        width: "100%",
                        padding: "9px 8px",
                        border: 0,
                        borderRadius: "var(--radius-sm)",
                        background: isAllListingsSelected ? "var(--bg-tertiary)" : "transparent",
                        color: "inherit",
                        textAlign: "left",
                        fontSize: "0.8rem",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      All listings
                    </button>
                    {pickerListings.length === 0 ? (
                      <div style={{ padding: "10px 8px", fontSize: "0.8rem", opacity: 0.5 }}>
                        Không tìm thấy listing
                      </div>
                    ) : (
                      pickerListings.map((listing) => (
                        <button
                          key={listing.id}
                          type="button"
                          role="option"
                          aria-selected={listing.id === selectedListingId}
                          onClick={() => {
                            setSelectedListingId(listing.id);
                            setListingPickerOpen(false);
                            setListingSearch("");
                          }}
                          style={{
                            display: "block",
                            width: "100%",
                            padding: "9px 8px",
                            border: 0,
                            borderRadius: "var(--radius-sm)",
                            background:
                              listing.id === selectedListingId
                                ? "var(--bg-tertiary)"
                                : "transparent",
                            color: "inherit",
                            textAlign: "left",
                            fontSize: "0.8rem",
                            cursor: "pointer",
                          }}
                        >
                          {listing.title || "Untitled"}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <div style={{ marginTop: 16, fontSize: "0.78rem", opacity: 0.55 }}>
          Khoảng thời gian: 30 ngày gần nhất
        </div>

        <div style={{ height: 220, marginTop: 18 }}>
          {ordersLoading ? (
            <div
              className="flex items-center justify-center"
              style={{ height: "100%", opacity: 0.5 }}
            >
              <Loader2 size={20} className="animate-spin" />
            </div>
          ) : !isAllListingsSelected && !selectedListing ? (
            <div
              className="flex items-center justify-center"
              style={{ height: "100%", opacity: 0.5 }}
            >
              Chưa có listing để hiển thị
            </div>
          ) : (
            <ListingOrdersChart data={chartData} />
          )}
        </div>
        {(isAllListingsSelected || selectedListing) && (
          <div style={{ fontSize: "0.8rem", opacity: 0.65, marginTop: 4 }}>
            {isAllListingsSelected ? "All listings" : selectedListing?.title || "Untitled"}:{" "}
            <strong>{selectedListingStats?.orderCount ?? 0}</strong> orders
          </div>
        )}
      </div>

      {loading && (
        <div className="flex items-center justify-center" style={{ padding: 64, opacity: 0.5 }}>
          <Loader2 size={24} className="animate-spin" />
        </div>
      )}

      {!loading && listings.length === 0 && (
        <div className="card" style={{ padding: 64, textAlign: "center" }}>
          <div
            style={{
              width: 72,
              height: 72,
              borderRadius: "50%",
              backgroundColor: "var(--bg-tertiary)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              margin: "0 auto 16px",
            }}
          >
            <ShoppingBag size={32} style={{ opacity: 0.3 }} />
          </div>
          <h3 style={{ fontWeight: 700, margin: "0 0 8px" }}>Chưa có listing nào</h3>
          <p style={{ opacity: 0.5, fontSize: "0.875rem" }}>
            Publish từ Wizard để tạo listing đầu tiên
          </p>
        </div>
      )}

      {!loading && listings.length > 0 && (
        <>
          <div className="card" style={{ overflow: "hidden" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr
                  style={{
                    borderBottom: "1px solid var(--border-default)",
                    fontSize: "0.8rem",
                    fontWeight: 600,
                    opacity: 0.5,
                  }}
                >
                  <th style={{ textAlign: "left", padding: "12px 16px" }}>Title</th>
                  <th style={{ textAlign: "left", padding: "12px 16px" }}>Colors</th>
                  <th style={{ textAlign: "left", padding: "12px 16px" }}>Status</th>
                  <th style={{ textAlign: "right", padding: "12px 16px" }}>Orders</th>
                  <th style={{ textAlign: "right", padding: "12px 16px" }}>Price</th>
                  <th style={{ textAlign: "right", padding: "12px 16px" }}>Date</th>
                  <th style={{ textAlign: "right", padding: "12px 16px" }}></th>
                </tr>
              </thead>
              <tbody>
                {listings.map((listing, idx) => {
                  const statusCfg = STATUS_CONFIG[listing.status] || STATUS_CONFIG.FAILED;
                  return (
                    <tr
                      key={listing.id}
                      style={{
                        borderBottom:
                          idx < listings.length - 1 ? "1px solid var(--border-default)" : "none",
                        cursor: "pointer",
                      }}
                      onClick={() => router.push(`/listings/${listing.id}`)}
                    >
                      <td style={{ padding: "12px 16px" }}>
                        <div className="flex items-start gap-2.5">
                          {(listing.status === "FAILED" || listing.status === "PARTIAL_FAILURE") && (
                            <input
                              type="checkbox"
                              checked={selectedRetryIds.has(listing.id)}
                              onChange={() => toggleRetrySelect(listing.id)}
                              onClick={(e) => e.stopPropagation()}
                              aria-label={`Chọn retry ${listing.title}`}
                              style={{ marginTop: 4, cursor: "pointer" }}
                            />
                          )}
                          <div className="flex flex-col gap-1">
                            <Link
                              href={`/listings/${listing.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="hover:underline"
                              style={{ fontWeight: 600, fontSize: "0.9rem", color: "inherit" }}
                            >
                              {listing.title || "Untitled"}
                            </Link>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {listing.blockPrintifyMockups !== false && (
                              <span
                                className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 border border-emerald-200"
                                title="Chặn Printify tự đẩy ảnh mockup đè lên Shopify (images: false)"
                              >
                                <ShieldCheck size={10} /> Chặn Printify
                              </span>
                            )}
                            {listing.currentDesignVersion &&
                              (listing.appliedDesignVersion ?? 1) < listing.currentDesignVersion && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700 border border-amber-200">
                                  Cần sync v{listing.appliedDesignVersion ?? 1}→v
                                  {listing.currentDesignVersion}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td style={{ padding: "12px 16px" }}>
                        {(() => {
                          const seen = new Set<string>();
                          const uniqueColors = listing.variants.filter((v) => {
                            const key = v.colorName.trim().toLowerCase();
                            if (seen.has(key)) return false;
                            seen.add(key);
                            return true;
                          });
                          return (
                            <div className="flex items-center gap-1">
                              {uniqueColors.slice(0, 5).map((v) => (
                                <div
                                  key={v.id}
                                  title={v.colorName}
                                  style={{
                                    width: 20,
                                    height: 20,
                                    borderRadius: "50%",
                                    backgroundColor: v.colorHex,
                                    border: "1px solid var(--border-default)",
                                  }}
                                />
                              ))}
                              {uniqueColors.length > 5 && (
                                <span style={{ fontSize: "0.75rem", opacity: 0.5 }}>
                                  +{uniqueColors.length - 5}
                                </span>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td style={{ padding: "12px 16px" }}>
                        <span
                          className="flex items-center gap-1"
                          style={{
                            color: statusCfg.color,
                            fontWeight: 600,
                            fontSize: "0.8rem",
                          }}
                        >
                          {statusCfg.icon} {statusCfg.label}
                        </span>
                      </td>
                      <td
                        style={{
                          padding: "12px 16px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "0.9rem",
                        }}
                      >
                        <div className="flex items-center justify-end gap-3">
                          <span>
                            {ordersLoading ? "…" : (orderStats[listing.id]?.orderCount ?? 0)}
                          </span>
                          <ListingOrdersSparkline
                            data={buildChartData(orderStats[listing.id], fromDate, toDate)}
                          />
                        </div>
                      </td>
                      <td
                        style={{
                          padding: "12px 16px",
                          textAlign: "right",
                          fontWeight: 600,
                          fontSize: "0.9rem",
                        }}
                      >
                        ${listing.priceUsd.toFixed(2)}
                      </td>
                      <td
                        suppressHydrationWarning
                        style={{
                          padding: "12px 16px",
                          textAlign: "right",
                          fontSize: "0.8rem",
                          opacity: 0.5,
                        }}
                      >
                        {new Date(listing.createdAt).toLocaleDateString("vi-VN", {
                          timeZone: "Asia/Ho_Chi_Minh",
                        })}
                      </td>
                      <td style={{ padding: "12px 16px", textAlign: "right" }}>
                        <div className="flex items-center justify-end gap-1.5">
                          {listing.currentDesignVersion &&
                          (listing.appliedDesignVersion ?? 1) < listing.currentDesignVersion ? (
                            <button
                              type="button"
                              disabled={syncingId === listing.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleQuickSync(listing);
                              }}
                              title={`Sync nhanh lên v${listing.currentDesignVersion}`}
                              className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-2 py-1 text-[11px] font-medium text-white hover:bg-amber-600 disabled:opacity-50"
                            >
                              {syncingId === listing.id ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <RefreshCw size={12} />
                              )}
                              Sync v{listing.currentDesignVersion}
                            </button>
                          ) : (
                            (listing.shopifyProductId || listing.printifyProductId) && (
                              <button
                                type="button"
                                disabled={syncingId === listing.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleQuickSync(listing);
                                }}
                                title="Đồng bộ lại mockup Shopify & file in Printify"
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                              >
                                {syncingId === listing.id ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <RefreshCw size={12} />
                                )}
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingDesignListing(listing);
                            }}
                            title="Sửa file design hoặc đổi design khác"
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Upload size={12} />
                            Design
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setHistoryListing(listing);
                            }}
                            title="Lịch sử phiên bản & Rollback"
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                          >
                            <History size={12} />
                            {listing.revisionCount ? listing.revisionCount : ""}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDelete(listing.id);
                            }}
                            style={{
                              background: "none",
                              border: "none",
                              cursor: "pointer",
                              padding: 4,
                              color: "var(--color-danger)",
                              opacity: 0.5,
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                          <ExternalLink size={14} style={{ opacity: 0.3 }} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div
            className="flex items-center justify-between gap-3"
            style={{ marginTop: 12, fontSize: "0.8rem", opacity: 0.65, flexWrap: "wrap" }}
          >
            <span>
              Showing {firstVisible}-{lastVisible} of {total} listings
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handlePageChange(page - 1)}
                disabled={loading || page <= 1}
                aria-label="Previous listings page"
                style={paginationButton}
              >
                <ChevronLeft size={15} />
              </button>
              <span>
                Page {page} of {totalPages}
              </span>
              <button
                type="button"
                onClick={() => handlePageChange(page + 1)}
                disabled={loading || page >= totalPages}
                aria-label="Next listings page"
                style={paginationButton}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          </div>
        </>
      )}

      {editingDesignListing && (
        <ListingUpdateDesignModal
          listingId={editingDesignListing.id}
          listingTitle={editingDesignListing.title || "Untitled"}
          onClose={() => setEditingDesignListing(null)}
          onSuccess={() => fetchListings(filter, selectedStoreId, page)}
        />
      )}

      {historyListing && (
        <RevisionRollbackModal
          entityType="listing"
          entityId={historyListing.id}
          entityTitle={historyListing.title || "Untitled"}
          onClose={() => setHistoryListing(null)}
          onSuccess={() => fetchListings(filter, selectedStoreId, page)}
        />
      )}
    </div>
  );
}

const paginationButton: React.CSSProperties = {
  width: 30,
  height: 30,
  display: "grid",
  placeItems: "center",
  border: "1px solid var(--border-default)",
  borderRadius: "var(--radius-sm)",
  background: "var(--bg-primary)",
  color: "inherit",
  cursor: "pointer",
};

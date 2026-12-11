"use client";

import {
  ArrowLeftRight,
  CheckCircle2,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

/* ─── Shared Types ─────────────────────────────────────────────────── */

interface AffectedListing {
  id: string;
  title: string;
  status: string;
  appliedDesignVersion: number;
  blockPrintifyMockups: boolean;
}

interface DesignVersionItem {
  id: string;
  version: number;
  width: number;
  height: number;
  dpi: number | null;
  fileSizeBytes: number;
  note: string | null;
  previewUrl: string | null;
  createdAt: string;
}

interface ListingRevisionItem {
  id: string;
  action: string;
  summary: string;
  note: string | null;
  blockPrintifyMockups: boolean;
  designId: string | null;
  designVersion: number | null;
  designName: string | null;
  previewUrl: string | null;
  createdAt: string;
}

interface StoreDesignOption {
  id: string;
  name: string;
  currentVersion: number;
  width: number;
  height: number;
  previewUrl: string | null;
}

interface SyncExecutionSummary {
  shopify?: { synced: boolean; uploadedMediaCount: number; error?: string };
  printify?: { synced: boolean; error?: string };
}

function notifySyncFeedback(baseMessage: string, syncResult?: SyncExecutionSummary | null) {
  if (!syncResult) {
    toast.success(baseMessage);
    return;
  }
  const warnings = [
    syncResult.shopify?.error ? `Shopify: ${syncResult.shopify.error}` : null,
    syncResult.printify?.error ? `Printify: ${syncResult.printify.error}` : null,
  ].filter(Boolean);

  if (warnings.length > 0) {
    toast.warning(`${baseMessage} — Cảnh báo: ${warnings.join(" | ")}`);
    return;
  }
  const shopifyCount = syncResult.shopify?.uploadedMediaCount ?? 0;
  const suffix = shopifyCount > 0 ? ` (${shopifyCount} ảnh Shopify + Printify)` : "";
  toast.success(`${baseMessage}${suffix}`);
}

function formatDateTime(iso: string) {
  try {
    return new Date(iso).toLocaleString("vi-VN", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function PrintifyShieldBanner({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (val: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500"
      />
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5 font-semibold">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          Chặn Printify tự đẩy ảnh mockup đè lên Shopify (`images: false`)
        </div>
        <p className="text-emerald-800/80">
          Tool sẽ giữ nguyên bộ ảnh mockup custom đã render và chỉ đồng bộ file in &amp; biến thể sang Printify.
        </p>
      </div>
    </label>
  );
}

/* ─── 1. UpdateDesignFileModal (Same-design v2, v3... + sync listings) ─── */

export function UpdateDesignFileModal({
  designId,
  designName,
  onClose,
  onSuccess,
}: {
  designId: string;
  designName: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [currentVersion, setCurrentVersion] = useState(1);
  const [affectedListings, setAffectedListings] = useState<AffectedListing[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState("");
  const [blockPrintify, setBlockPrintify] = useState(true);

  useEffect(() => {
    let active = true;
    fetch(`/api/designs/${designId}/versions`)
      .then((res) => res.json())
      .then((data) => {
        if (!active) return;
        if (data.error) {
          toast.error(data.error);
          return;
        }
        setCurrentVersion(data.design?.currentVersion ?? 1);
        const list: AffectedListing[] = data.affectedListings ?? [];
        setAffectedListings(list);
        setSelectedIds(list.map((l) => l.id));
      })
      .catch(() => toast.error("Không thể tải thông tin phiên bản design"))
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [designId]);

  const toggleListing = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      toast.error("Vui lòng chọn file ảnh PNG/JPG mới");
      return;
    }
    setSubmitting(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("note", note);
      form.append("blockPrintifyMockups", String(blockPrintify));
      form.append("syncListingIds", JSON.stringify(selectedIds));

      const res = await fetch(`/api/designs/${designId}/versions`, {
        method: "POST",
        body: form,
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Cập nhật file design thất bại");
        return;
      }
      const syncResults = Array.isArray(data.syncResults)
        ? (data.syncResults as Array<{ listingId: string; result?: SyncExecutionSummary }>)
        : [];
      const warnings = syncResults.flatMap((entry) =>
        [
          entry.result?.shopify?.error ? `Shopify: ${entry.result.shopify.error}` : null,
          entry.result?.printify?.error ? `Printify: ${entry.result.printify.error}` : null,
        ].filter(Boolean),
      );
      const baseMsg =
        `Đã lưu "${designName}" lên v${data.currentVersion}` +
        (data.syncedListingsCount > 0
          ? ` và đồng bộ ${data.syncedListingsCount} listing`
          : "");
      if (warnings.length > 0) {
        toast.warning(`${baseMsg} — Cảnh báo: ${warnings[0]}`);
      } else {
        toast.success(baseMsg);
      }
      onSuccess();
      onClose();
    } catch {
      toast.error("Lỗi mạng khi upload file mới");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Cập nhật file Design (tạo bản v{currentVersion + 1})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 truncate max-w-sm">
              {designName} • Hiện tại: v{currentVersion}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Chọn file ảnh thay thế (PNG / JPG / WebP)
            </label>
            <label className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-slate-300 bg-slate-50/70 px-4 py-5 text-center hover:border-indigo-400 hover:bg-indigo-50/30 transition">
              <Upload className="h-5 w-5 text-slate-400 mb-1.5" />
              <span className="text-xs font-medium text-slate-700">
                {file ? file.name : "Click để chọn file design đã sửa"}
              </span>
              <span className="text-[11px] text-slate-500 mt-0.5">
                {file
                  ? `${(file.size / 1024 / 1024).toFixed(2)} MB`
                  : "Bản cũ v" + currentVersion + " vẫn được lưu để Rollback bất cứ lúc nào"}
              </span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </label>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Ghi chú thay đổi (tuỳ chọn)
            </label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="VD: Sửa lỗi chính tả, tăng độ tương phản chữ..."
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <PrintifyShieldBanner checked={blockPrintify} onChange={setBlockPrintify} />

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-medium text-slate-700">
                Listing đang dùng design này ({affectedListings.length})
              </span>
              {affectedListings.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIds(
                      selectedIds.length === affectedListings.length
                        ? []
                        : affectedListings.map((l) => l.id),
                    )
                  }
                  className="text-[11px] font-medium text-indigo-600 hover:underline"
                >
                  {selectedIds.length === affectedListings.length ? "Bỏ chọn hết" : "Chọn tất cả"}
                </button>
              )}
            </div>

            {loading ? (
              <div className="flex items-center gap-2 py-3 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Đang kiểm tra listing liên kết...
              </div>
            ) : affectedListings.length === 0 ? (
              <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
                Chưa có listing nào đang gắn với design này. File mới vẫn sẽ được lưu thành v
                {currentVersion + 1}.
              </p>
            ) : (
              <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 p-2">
                {affectedListings.map((item) => (
                  <label
                    key={item.id}
                    className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-slate-50 cursor-pointer"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(item.id)}
                        onChange={() => toggleListing(item.id)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                      />
                      <span className="truncate font-medium text-slate-800">{item.title}</span>
                    </span>
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-mono text-slate-600">
                      v{item.appliedDesignVersion}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              Huỷ
            </button>
            <button
              type="submit"
              disabled={submitting || !file}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              Lưu v{currentVersion + 1}
              {selectedIds.length > 0 ? ` & Sync (${selectedIds.length})` : ""}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ─── 2. ListingUpdateDesignModal (2 modes: Same-design Update vs Swap Design) ─── */

export function ListingUpdateDesignModal({
  listingId,
  listingTitle,
  onClose,
  onSuccess,
}: {
  listingId: string;
  listingTitle: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [tab, setTab] = useState<"same" | "swap">("same");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [uploadTargetDesign, setUploadTargetDesign] = useState<StoreDesignOption | null>(null);

  const [appliedVersion, setAppliedVersion] = useState(1);
  const [currentDesign, setCurrentDesign] = useState<StoreDesignOption | null>(null);
  const [darkDesign, setDarkDesign] = useState<StoreDesignOption | null>(null);
  const [storeDesigns, setStoreDesigns] = useState<StoreDesignOption[]>([]);
  const [selectedSwapId, setSelectedSwapId] = useState("");
  const [selectedDarkSwapId, setSelectedDarkSwapId] = useState("");
  const [swapPickerSlot, setSwapPickerSlot] = useState<"light" | "dark">("light");
  const [newTitle, setNewTitle] = useState(listingTitle);
  const [note, setNote] = useState("");
  const [blockPrintify, setBlockPrintify] = useState(true);

  const loadContext = useCallback(() => {
    setLoading(true);
    fetch(`/api/listings/${listingId}/revisions`)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          toast.error(data.error);
          return;
        }
        setAppliedVersion(data.listing?.appliedDesignVersion ?? 1);
        setBlockPrintify(data.listing?.blockPrintifyMockups ?? true);
        setCurrentDesign(data.currentDesign ?? null);
        setDarkDesign(data.darkDesign ?? null);
        if (data.currentDesign?.id) {
          setSelectedSwapId((prev) => prev || data.currentDesign.id);
        }
        if (data.darkDesign?.id) {
          setSelectedDarkSwapId((prev) => prev || data.darkDesign.id);
        }
        const options: StoreDesignOption[] = data.storeDesigns ?? [];
        setStoreDesigns(options);
        if (!data.currentDesign) {
          setTab("swap");
        }
      })
      .catch(() => toast.error("Không thể tải thông tin design của listing"))
      .finally(() => setLoading(false));
  }, [listingId]);

  useEffect(() => {
    loadContext();
  }, [loadContext]);

  const handleSyncLatest = async () => {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/listings/${listingId}/update-design`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "sync_latest",
          note: note.trim() || undefined,
          blockPrintifyMockups: blockPrintify,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Đồng bộ thất bại");
        return;
      }
      notifySyncFeedback(`Đã đồng bộ listing lên bản v${data.appliedDesignVersion}`, data.syncResult);
      onSuccess();
      onClose();
    } catch {
      toast.error("Lỗi mạng khi đồng bộ listing");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSwapDesign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSwapId) {
      toast.error("Vui lòng chọn design muốn đổi sang");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/listings/${listingId}/update-design`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "swap_design",
          targetDesignId: selectedSwapId,
          targetDarkDesignId: darkDesign && selectedDarkSwapId ? selectedDarkSwapId : undefined,
          newTitle: newTitle.trim() || undefined,
          note: note.trim() || undefined,
          blockPrintifyMockups: blockPrintify,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Đổi design thất bại");
        return;
      }
      notifySyncFeedback("Đã đổi sang design mới (chặn ảnh tự sinh Printify)", data.syncResult);
      onSuccess();
      onClose();
    } catch {
      toast.error("Lỗi mạng khi đổi design");
    } finally {
      setSubmitting(false);
    }
  };

  if (uploadTargetDesign) {
    return (
      <UpdateDesignFileModal
        designId={uploadTargetDesign.id}
        designName={uploadTargetDesign.name}
        onClose={() => setUploadTargetDesign(null)}
        onSuccess={() => {
          onSuccess();
          setUploadTargetDesign(null);
          if (darkDesign) {
            loadContext();
          } else {
            onClose();
          }
        }}
      />
    );
  }

  const maxLinkedVersion = Math.max(
    currentDesign?.currentVersion ?? 0,
    darkDesign?.currentVersion ?? 0,
  );
  const isOutdated = maxLinkedVersion > appliedVersion;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-900">Cập nhật Design cho Listing</h3>
            <p className="text-xs text-slate-500 truncate mt-0.5">{listingTitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 2-Mode Tabs */}
        <div className="grid grid-cols-2 gap-1 border-b border-slate-200 bg-slate-50 p-1.5 text-xs">
          <button
            type="button"
            onClick={() => setTab("same")}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 font-medium transition ${
              tab === "same"
                ? "bg-white text-indigo-700 shadow-sm"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            Sửa file design hiện tại (Chính)
          </button>
          <button
            type="button"
            onClick={() => setTab("swap")}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 font-medium transition ${
              tab === "swap"
                ? "bg-white text-indigo-700 shadow-sm"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            Đổi sang design khác
          </button>
        </div>

        <div className="p-5">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Đang tải dữ liệu...
            </div>
          ) : tab === "same" ? (
            <div className="space-y-4">
              {currentDesign ? (
                <>
                  <div className="space-y-2.5">
                    {/* Primary / Ver Sáng */}
                    <div className="flex items-center gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                      {currentDesign.previewUrl ? (
                        <img
                          src={currentDesign.previewUrl}
                          alt={currentDesign.name}
                          className="h-14 w-14 shrink-0 rounded-lg border border-slate-200 bg-white object-contain p-1"
                        />
                      ) : (
                        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-[10px] text-slate-400">
                          No img
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          {darkDesign && (
                            <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800">
                              Ver Sáng
                            </span>
                          )}
                          <p className="text-xs font-semibold text-slate-900 truncate">
                            {currentDesign.name}
                          </p>
                        </div>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          {currentDesign.width}×{currentDesign.height}px • Listing{" "}
                          <span className="font-mono font-semibold text-slate-800">
                            v{appliedVersion}
                          </span>{" "}
                          / Thư viện{" "}
                          <span className="font-mono font-semibold text-indigo-600">
                            v{currentDesign.currentVersion}
                          </span>
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setUploadTargetDesign(currentDesign)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        Upload (v{currentDesign.currentVersion + 1})
                      </button>
                    </div>

                    {/* Paired Ver Tối (if listing uses a light+dark pair) */}
                    {darkDesign && (
                      <div className="flex items-center gap-3 rounded-lg border border-slate-300 bg-slate-900/5 p-3">
                        {darkDesign.previewUrl ? (
                          <img
                            src={darkDesign.previewUrl}
                            alt={darkDesign.name}
                            className="h-14 w-14 shrink-0 rounded-lg border border-slate-700 bg-slate-900 object-contain p-1"
                          />
                        ) : (
                          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-[10px] text-slate-400">
                            No img
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-bold text-white">
                              Ver Tối
                            </span>
                            <p className="text-xs font-semibold text-slate-900 truncate">
                              {darkDesign.name}
                            </p>
                          </div>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            {darkDesign.width}×{darkDesign.height}px • Listing{" "}
                            <span className="font-mono font-semibold text-slate-800">
                              v{appliedVersion}
                            </span>{" "}
                            / Thư viện{" "}
                            <span className="font-mono font-semibold text-indigo-600">
                              v{darkDesign.currentVersion}
                            </span>
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setUploadTargetDesign(darkDesign)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-900"
                        >
                          <Upload className="h-3.5 w-3.5" />
                          Upload (v{darkDesign.currentVersion + 1})
                        </button>
                      </div>
                    )}
                  </div>

                  <PrintifyShieldBanner checked={blockPrintify} onChange={setBlockPrintify} />

                  {isOutdated && (
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleSyncLatest}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-medium text-white hover:bg-amber-600 disabled:opacity-50"
                      >
                        {submitting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        Sync ngay lên v{maxLinkedVersion}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800">
                  Listing này chưa gắn với design nào trong thư viện. Vui lòng chuyển sang tab{" "}
                  <strong>Đổi sang design khác</strong> để chọn design.
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleSwapDesign} className="space-y-4">
              {darkDesign && (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => setSwapPickerSlot("light")}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      swapPickerSlot === "light"
                        ? "border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500"
                        : "border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    <span className="text-[10px] font-bold uppercase text-sky-700">
                      1. Chọn Ver Sáng (Áo sáng)
                    </span>
                    <p className="mt-0.5 truncate font-semibold text-slate-900">
                      {storeDesigns.find((d) => d.id === selectedSwapId)?.name ||
                        currentDesign?.name ||
                        "Chưa chọn"}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSwapPickerSlot("dark")}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      swapPickerSlot === "dark"
                        ? "border-slate-800 bg-slate-100 ring-1 ring-slate-800"
                        : "border-slate-200 hover:bg-slate-50"
                    }`}
                  >
                    <span className="text-[10px] font-bold uppercase text-slate-700">
                      2. Chọn Ver Tối (Áo tối)
                    </span>
                    <p className="mt-0.5 truncate font-semibold text-slate-900">
                      {storeDesigns.find((d) => d.id === selectedDarkSwapId)?.name ||
                        darkDesign.name ||
                        "Giữ nguyên"}
                    </p>
                  </button>
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  {darkDesign
                    ? swapPickerSlot === "dark"
                      ? `Chọn design mới cho Ver Tối (${storeDesigns.length})`
                      : `Chọn design mới cho Ver Sáng (${storeDesigns.length})`
                    : `Chọn design mới trong cùng Store (${storeDesigns.length})`}
                </label>
                <div className="max-h-48 grid grid-cols-2 gap-2 overflow-y-auto rounded-lg border border-slate-200 p-2">
                  {storeDesigns.map((d) => {
                    const activeSlotId =
                      darkDesign && swapPickerSlot === "dark" ? selectedDarkSwapId : selectedSwapId;
                    const selected = activeSlotId === d.id;
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          if (darkDesign && swapPickerSlot === "dark") {
                            setSelectedDarkSwapId(d.id);
                          } else {
                            setSelectedSwapId(d.id);
                          }
                        }}
                        className={`flex items-center gap-2 rounded-lg border p-2 text-left transition ${
                          selected
                            ? "border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500"
                            : "border-slate-200 hover:border-slate-300 hover:bg-slate-50"
                        }`}
                      >
                        {d.previewUrl ? (
                          <img
                            src={d.previewUrl}
                            alt={d.name}
                            className="h-10 w-10 shrink-0 rounded border border-slate-200 bg-white object-contain p-0.5"
                          />
                        ) : (
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-100 text-[9px] text-slate-400">
                            No img
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-medium text-slate-800 truncate">{d.name}</p>
                          <p className="text-[10px] text-slate-500">
                            v{d.currentVersion} • {d.width}×{d.height}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tiêu đề sản phẩm (tuỳ chọn sửa)
                  </label>
                  <input
                    type="text"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Ghi chú đổi mẫu
                  </label>
                  <input
                    type="text"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="VD: Thay mẫu bán chậm bằng mẫu mới..."
                    className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>

              <PrintifyShieldBanner checked={blockPrintify} onChange={setBlockPrintify} />

              <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  Huỷ
                </button>
                <button
                  type="submit"
                  disabled={submitting || !selectedSwapId}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                  )}
                  Xác nhận đổi Design
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─── 3. RevisionRollbackModal (History + 1-click Rollback for Listing or Design) ─── */

export function RevisionRollbackModal({
  entityType,
  entityId,
  entityTitle,
  onClose,
  onSuccess,
}: {
  entityType: "listing" | "design";
  entityId: string;
  entityTitle: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);
  const [designVersions, setDesignVersions] = useState<DesignVersionItem[]>([]);
  const [listingRevisions, setListingRevisions] = useState<ListingRevisionItem[]>([]);
  const [currentVersion, setCurrentVersion] = useState<number>(1);

  const loadHistory = useCallback(() => {
    setLoading(true);
    const url =
      entityType === "design"
        ? `/api/designs/${entityId}/versions`
        : `/api/listings/${entityId}/revisions`;

    fetch(url)
      .then((res) => res.json())
      .then((data) => {
        if (data.error) {
          toast.error(data.error);
          return;
        }
        if (entityType === "design") {
          setDesignVersions(data.versions ?? []);
          setCurrentVersion(data.design?.currentVersion ?? 1);
        } else {
          setListingRevisions(data.revisions ?? []);
        }
      })
      .catch(() => toast.error("Không thể tải lịch sử phiên bản"))
      .finally(() => setLoading(false));
  }, [entityId, entityType]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const rollbackDesign = async (version: number) => {
    setRollingBackId(String(version));
    try {
      const res = await fetch(`/api/designs/${entityId}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetVersion: version,
          syncAffectedListings: true,
          blockPrintifyMockups: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Rollback thất bại");
        return;
      }
      toast.success(
        `Đã rollback về v${version} (lưu thành v${data.currentVersion})` +
          (data.syncedListingsCount > 0 ? ` & đồng bộ ${data.syncedListingsCount} listing` : ""),
      );
      onSuccess();
      loadHistory();
    } catch {
      toast.error("Lỗi mạng khi rollback");
    } finally {
      setRollingBackId(null);
    }
  };

  const rollbackListing = async (revisionId: string) => {
    setRollingBackId(revisionId);
    try {
      const res = await fetch(`/api/listings/${entityId}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revisionId, blockPrintifyMockups: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Rollback listing thất bại");
        return;
      }
      notifySyncFeedback(
        "Đã khôi phục listing về bản ghi đã chọn (chặn Printify auto-mockup)",
        data.syncResult,
      );
      onSuccess();
      loadHistory();
    } catch {
      toast.error("Lỗi mạng khi rollback listing");
    } finally {
      setRollingBackId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <History className="h-4 w-4 text-indigo-600 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900">
                Lịch sử phiên bản &amp; Rollback
              </h3>
              <p className="text-xs text-slate-500 truncate">{entityTitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[65vh] overflow-y-auto p-5">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Đang tải lịch sử...
            </div>
          ) : entityType === "design" ? (
            designVersions.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">Chưa có lịch sử phiên bản.</p>
            ) : (
              <div className="space-y-2.5">
                {designVersions.map((v) => {
                  const isCurrent = v.version === currentVersion;
                  return (
                    <div
                      key={v.id}
                      className={`flex items-center justify-between gap-3 rounded-lg border p-3 ${
                        isCurrent ? "border-indigo-200 bg-indigo-50/40" : "border-slate-200"
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {v.previewUrl ? (
                          <img
                            src={v.previewUrl}
                            alt={`v${v.version}`}
                            className="h-11 w-11 shrink-0 rounded border border-slate-200 bg-white object-contain p-0.5"
                          />
                        ) : (
                          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-50 text-[10px] font-mono text-slate-500">
                            v{v.version}
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-semibold text-slate-900">
                              Phiên bản v{v.version}
                            </span>
                            {isCurrent && (
                              <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                                <CheckCircle2 className="h-3 w-3" /> Hiện tại
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-600 truncate">
                            {v.note || "Cập nhật file design"} • {v.width}×{v.height}px
                          </p>
                          <p className="text-[10px] text-slate-400">
                            {formatDateTime(v.createdAt)}
                          </p>
                        </div>
                      </div>

                      {!isCurrent && (
                        <button
                          type="button"
                          disabled={rollingBackId !== null}
                          onClick={() => rollbackDesign(v.version)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {rollingBackId === String(v.version) ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5" />
                          )}
                          Rollback
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : listingRevisions.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">
              Chưa có bản ghi thay đổi design nào cho listing này.
            </p>
          ) : (
            <div className="space-y-2.5">
              {listingRevisions.map((r, idx) => (
                <div
                  key={r.id}
                  className={`flex items-center justify-between gap-3 rounded-lg border p-3 ${
                    idx === 0 ? "border-indigo-200 bg-indigo-50/40" : "border-slate-200"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-slate-900">{r.summary}</span>
                      {idx === 0 && (
                        <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                          Mới nhất
                        </span>
                      )}
                      {r.blockPrintifyMockups && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                          <ShieldCheck className="h-2.5 w-2.5" /> Chặn Printify
                        </span>
                      )}
                    </div>
                    {r.note && <p className="text-[11px] text-slate-600 mt-0.5">{r.note}</p>}
                    <p className="text-[10px] text-slate-400 mt-0.5">
                      {formatDateTime(r.createdAt)}
                    </p>
                  </div>

                  {idx > 0 && (
                    <button
                      type="button"
                      disabled={rollingBackId !== null}
                      onClick={() => rollbackListing(r.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {rollingBackId === r.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5" />
                      )}
                      Rollback
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

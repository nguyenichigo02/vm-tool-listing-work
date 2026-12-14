"use client";

import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Search,
  Send,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { FfmStoreConfigDto } from "./types";

/* ==================== 1. CKF PUSH TAB ==================== */
interface CkfRow {
  itemId: string;
  orderCode: string;
  customerName: string;
  parsedTitle: string;
  size: string;
  color: string;
  quantity: number;
  productType: string;
  designLink: string;
  mockupLink: string;
  customerNote: string;
  missingDesign: boolean;
  action: "PUSH" | "SKIP_EXISTS";
}

export function CkfTab({ stores }: { stores: FfmStoreConfigDto[] }) {
  const ckfStores = stores.filter((s) => Boolean(s.ckfTabName));
  const [storeCode, setStoreCode] = useState(ckfStores[0]?.code ?? "TM");
  const [scanDays, setScanDays] = useState(7);
  const [loading, setLoading] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [rows, setRows] = useState<CkfRow[]>([]);
  const [overrides, setOverrides] = useState<
    Record<string, { productType?: string; designLink?: string; mockupLink?: string }>
  >({});

  const runPreview = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/fulfillment/ckf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview", storeCode, scanDays }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi preview CKF");
      setBatchId(data.batchId);
      setRows(data.rows ?? []);
      setOverrides({});
      toast.success(
        `Preview CKF (${storeCode}): ${data.pushCount} dòng sẽ đẩy (${data.missingDesignCount} thiếu design/mockup).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi preview CKF");
    } finally {
      setLoading(false);
    }
  };

  const runCommit = async () => {
    if (!batchId) return;
    setPushing(true);
    try {
      const res = await fetch("/api/fulfillment/ckf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "commit", batchId, overrides }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi đẩy CKF");
      toast.success(`Đã đẩy ${data.pushedCount} dòng sang sheet CKF và đánh dấu FF_DONE.`);
      setBatchId(null);
      setRows([]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi đẩy CKF");
    } finally {
      setPushing(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 flex flex-wrap items-center gap-3">
        <select
          value={storeCode}
          onChange={(e) => setStoreCode(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-sm"
        >
          {ckfStores.map((s) => (
            <option key={s.code} value={s.code}>
              {s.code} — {s.label} ({s.ckfTabName})
            </option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
          Quét (ngày):
          <input
            type="number"
            min={0}
            max={60}
            value={scanDays}
            onChange={(e) => setScanDays(Number(e.target.value) || 0)}
            className="w-16 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
          />
        </label>
        <button
          type="button"
          onClick={runPreview}
          disabled={loading}
          className="btn btn-secondary text-xs flex items-center gap-1.5"
        >
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          1. Xem trước item đi CKF (phiên riêng)
        </button>
        {batchId && rows.some((r) => r.action === "PUSH") && (
          <button
            type="button"
            onClick={runCommit}
            disabled={pushing}
            className="btn btn-primary text-xs flex items-center gap-1.5"
          >
            {pushing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            2. Đẩy sang Sheet CKF ({rows.filter((r) => r.action === "PUSH").length} dòng)
          </button>
        )}
      </div>

      {rows.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="p-2.5">Hành động</th>
                <th className="p-2.5">Mã đơn</th>
                <th className="p-2.5">Khách</th>
                <th className="p-2.5">Sản phẩm / Size / Màu</th>
                <th className="p-2.5">SL</th>
                <th className="p-2.5">Product Type</th>
                <th className="p-2.5">Design Link</th>
                <th className="p-2.5">Mockup Link</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const ov = overrides[r.itemId] ?? {};
                return (
                  <tr
                    key={r.itemId}
                    className={`border-b border-[var(--border)]/50 ${
                      r.action === "PUSH" && r.missingDesign ? "bg-amber-500/10" : ""
                    }`}
                  >
                    <td className="p-2.5 font-medium">
                      {r.action === "PUSH" ? (
                        <span className="text-emerald-500">SẼ ĐẨY</span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">ĐÃ CÓ CKF</span>
                      )}
                    </td>
                    <td className="p-2.5 font-mono">{r.orderCode}</td>
                    <td className="p-2.5">{r.customerName}</td>
                    <td className="p-2.5">
                      <div className="font-medium">{r.parsedTitle}</div>
                      <div className="text-[var(--text-secondary)]">
                        {r.size} {r.color ? `· ${r.color}` : ""}
                      </div>
                    </td>
                    <td className="p-2.5">{r.quantity}</td>
                    <td className="p-2.5">
                      <input
                        value={ov.productType ?? r.productType}
                        onChange={(e) =>
                          setOverrides({
                            ...overrides,
                            [r.itemId]: { ...ov, productType: e.target.value },
                          })
                        }
                        className="w-24 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-1 font-mono text-[11px]"
                      />
                    </td>
                    <td className="p-2.5">
                      <input
                        value={ov.designLink ?? r.designLink}
                        placeholder="Thiếu link design..."
                        onChange={(e) =>
                          setOverrides({
                            ...overrides,
                            [r.itemId]: { ...ov, designLink: e.target.value },
                          })
                        }
                        className="w-44 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-1 text-[11px]"
                      />
                    </td>
                    <td className="p-2.5">
                      <input
                        value={ov.mockupLink ?? r.mockupLink}
                        placeholder="Thiếu link mockup..."
                        onChange={(e) =>
                          setOverrides({
                            ...overrides,
                            [r.itemId]: { ...ov, mockupLink: e.target.value },
                          })
                        }
                        className="w-44 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-1.5 py-1 text-[11px]"
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ==================== 2. MERCHIZE & CUSTOM TAB ==================== */
export function MerchizeTab({ stores }: { stores: FfmStoreConfigDto[] }) {
  const merchStores = stores.filter((s) => Boolean(s.merchizeBatchTab));
  const [storeCode, setStoreCode] = useState(merchStores[0]?.code ?? "TM");
  const [scanDays, setScanDays] = useState(7);
  const [busy, setBusy] = useState<string | null>(null);
  const [customBatchId, setCustomBatchId] = useState<string | null>(null);
  const [customRows, setCustomRows] = useState<
    Array<{
      itemId: string;
      orderCode: string;
      title: string;
      customText: string;
      size: string;
      action: string;
      reason: string;
    }>
  >([]);
  const [merchBatchId, setMerchBatchId] = useState<string | null>(null);
  const [merchRows, setMerchRows] = useState<
    Array<{
      itemId: string;
      orderNumber: string;
      title: string;
      size: string;
      merchizeSku: string;
      quantity: number;
      designFront: string;
      customerName: string;
      action: string;
      reason: string;
    }>
  >([]);

  const callMerchize = async (action: string, payload: Record<string, unknown>) => {
    setBusy(action);
    try {
      const res = await fetch("/api/fulfillment/merchize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi Merchize");
      return data;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi thao tác Merchize");
      return null;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 flex flex-wrap items-center gap-3">
        <select
          value={storeCode}
          onChange={(e) => setStoreCode(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-sm"
        >
          {merchStores.map((s) => (
            <option key={s.code} value={s.code}>
              {s.code} — {s.label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1 rounded-lg border border-[var(--border)] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setScanDays(7)}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              scanDays === 7
                ? "bg-emerald-600 text-white shadow-sm"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            7 ngày
          </button>
          <button
            type="button"
            onClick={() => setScanDays(14)}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              scanDays === 14
                ? "bg-emerald-600 text-white shadow-sm"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            Rà soát 14 ngày
          </button>
        </div>

        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await callMerchize("custom_preview", { storeCode, scanDays });
            if (d) {
              setCustomBatchId(d.batchId);
              setCustomRows(d.rows ?? []);
              toast.success(
                `B1 Custom (${storeCode}): ${d.pushCount} dòng mới sang Sheet Designer.`,
              );
            }
          }}
          className="btn btn-secondary text-xs"
        >
          {busy === "custom_preview" ? "Đang quét..." : "B1. Xem trước → Sheet Custom"}
        </button>

        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await callMerchize("merchize_preview", { storeCode, scanDays });
            if (d) {
              setMerchBatchId(d.batchId);
              setMerchRows(d.rows ?? []);
              toast.success(
                `B2 Merchize (${storeCode}): ${d.pushCount} sẵn sàng đẩy, ${d.waitingDesignCount} chờ Designer, ${d.missingSkuCount} thiếu SKU.`,
              );
            }
          }}
          className="btn btn-secondary text-xs"
        >
          {busy === "merchize_preview" ? "Đang quét..." : "B2. Xem trước → FF Merchize"}
        </button>

        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await callMerchize("sync_whole", { storeCode, scanDays });
            if (d)
              toast.success(
                `B3 Whole Order (${storeCode}): đã chuyển ${d.updatedItems} dòng sang FF_DONE.`,
              );
          }}
          className="btn btn-secondary text-xs"
        >
          {busy === "sync_whole" ? "Đang đồng bộ..." : "B3. Đồng bộ Whole Order → FF Done"}
        </button>
      </div>

      {customRows.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">
              Bước 1 — Preview ghi sang Sheet Custom (Designer)
            </h3>
            {customBatchId && customRows.some((r) => r.action === "PUSH_CUSTOM") && (
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={async () => {
                  const d = await callMerchize("custom_commit", { batchId: customBatchId });
                  if (d) {
                    toast.success(`Đã ghi ${d.pushedCount} dòng sang Sheet Custom.`);
                    setCustomBatchId(null);
                    setCustomRows([]);
                  }
                }}
                className="btn btn-primary text-xs"
              >
                Xác nhận ghi Sheet Custom (
                {customRows.filter((r) => r.action === "PUSH_CUSTOM").length})
              </button>
            )}
          </div>
          <div className="overflow-x-auto max-h-64">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="py-1.5 pr-2">Việc</th>
                  <th className="py-1.5 pr-2">Mã đơn</th>
                  <th className="py-1.5 pr-2">Sản phẩm</th>
                  <th className="py-1.5 pr-2">Yêu cầu Custom</th>
                  <th className="py-1.5 pr-2">Size</th>
                  <th className="py-1.5">Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {customRows.map((r) => (
                  <tr key={r.itemId} className="border-b border-[var(--border)]/40">
                    <td className="py-1.5 pr-2 font-medium">
                      {r.action === "PUSH_CUSTOM" ? (
                        <span className="text-emerald-500">GHI CUSTOM</span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">BỎ QUA</span>
                      )}
                    </td>
                    <td className="py-1.5 pr-2 font-mono">{r.orderCode}</td>
                    <td className="py-1.5 pr-2">{r.title}</td>
                    <td className="py-1.5 pr-2">{r.customText || "—"}</td>
                    <td className="py-1.5 pr-2">{r.size}</td>
                    <td className="py-1.5 text-[var(--text-secondary)]">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {merchRows.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">Bước 2 — Preview đẩy sang FF Merchize</h3>
            {merchBatchId && merchRows.some((r) => r.action === "PUSH_BATCH") && (
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={async () => {
                  const d = await callMerchize("merchize_commit", { batchId: merchBatchId });
                  if (d) {
                    toast.success(`Đã đẩy ${d.pushedCount} dòng sang tab lô Merchize.`);
                    setMerchBatchId(null);
                    setMerchRows([]);
                  }
                }}
                className="btn btn-primary text-xs"
              >
                Xác nhận đẩy Merchize ({merchRows.filter((r) => r.action === "PUSH_BATCH").length})
              </button>
            )}
          </div>
          <div className="overflow-x-auto max-h-72">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="py-1.5 pr-2">Trạng thái</th>
                  <th className="py-1.5 pr-2">orderNumber</th>
                  <th className="py-1.5 pr-2">Title</th>
                  <th className="py-1.5 pr-2">Size</th>
                  <th className="py-1.5 pr-2">merchizeSku</th>
                  <th className="py-1.5 pr-2">SL</th>
                  <th className="py-1.5">Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {merchRows.map((r) => (
                  <tr key={r.itemId} className="border-b border-[var(--border)]/40">
                    <td className="py-1.5 pr-2 font-medium">
                      {r.action === "PUSH_BATCH" ? (
                        <span className="text-emerald-500">GHI MERCHIZE</span>
                      ) : r.action === "WAIT_DESIGN" ? (
                        <span className="text-amber-500">CHỜ DESIGN</span>
                      ) : r.action === "MISSING_SKU" ? (
                        <span className="text-rose-500">THIẾU SKU</span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">ĐÃ CÓ</span>
                      )}
                    </td>
                    <td className="py-1.5 pr-2 font-mono">{r.orderNumber}</td>
                    <td className="py-1.5 pr-2">{r.title}</td>
                    <td className="py-1.5 pr-2">{r.size}</td>
                    <td className="py-1.5 pr-2 font-mono">{r.merchizeSku || "—"}</td>
                    <td className="py-1.5 pr-2">{r.quantity}</td>
                    <td className="py-1.5 text-[var(--text-secondary)]">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

/* ==================== 3. INKHUB SYNC TAB ==================== */
export function InkhubTab() {
  const [rawText, setRawText] = useState("");
  const [daysBack, setDaysBack] = useState(14);
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [summary, setSummary] = useState<{
    source: string;
    totalRead: number;
    matchedOrders: number;
    partialOrders: number;
    unmatchedItems: number;
    notFoundOrders: number;
    itemsToMarkDone: number;
  } | null>(null);
  const [rows, setRows] = useState<
    Array<{
      result: string;
      inkhubOrderCode: string;
      shop: string;
      printerRaw: string;
      resolvedFactoryCode: string | null;
      customerName: string;
      skus: string;
      matchedOrderCode: string | null;
      note: string;
    }>
  >([]);

  const runPreview = async (usePaste: boolean) => {
    setLoading(true);
    try {
      const res = await fetch("/api/fulfillment/inkhub", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview",
          ...(usePaste ? { rawText } : { daysBack }),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi đối soát InkHub");
      setBatchId(data.batchId);
      setSummary(data);
      setRows(data.rows ?? []);
      toast.success(
        `Đọc ${data.totalRead} đơn InkHub: khớp ${data.matchedOrders}, khớp 1 phần ${data.partialOrders}, sẽ ghi FF_DONE ${data.itemsToMarkDone} dòng.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi InkHub Sync");
    } finally {
      setLoading(false);
    }
  };

  const runCommit = async () => {
    if (!batchId) return;
    setCommitting(true);
    try {
      const res = await fetch("/api/fulfillment/inkhub", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "commit", batchId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi ghi InkHub");
      toast.success(
        `Đã cập nhật ${data.updatedItems} dòng sang FF_DONE (${data.loggedIssues} ngoại lệ).`,
      );
      setBatchId(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi áp dụng InkHub");
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => runPreview(false)}
              className="btn btn-primary text-xs flex items-center gap-1.5"
            >
              {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Đối soát trực tiếp từ InkHub DB ({daysBack} ngày)
            </button>
            <input
              type="number"
              min={1}
              max={60}
              value={daysBack}
              onChange={(e) => setDaysBack(Number(e.target.value) || 14)}
              className="w-16 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 text-xs"
            />
          </div>
          {batchId && summary && summary.itemsToMarkDone > 0 && (
            <button
              type="button"
              disabled={committing}
              onClick={runCommit}
              className="btn btn-primary text-xs flex items-center gap-1.5"
            >
              {committing ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <CheckCircle2 size={14} />
              )}
              Áp dụng vào FFM ({summary.itemsToMarkDone} dòng FF_DONE)
            </button>
          )}
        </div>

        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            Dự phòng: Dán dữ liệu copy từ file export InkHub (.tsv / .csv)
          </summary>
          <div className="mt-2 space-y-2">
            <textarea
              rows={4}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              placeholder="Dán toàn bộ bảng export InkHub (bao gồm dòng tiêu đề Order Code, Shop Order Label, Shop, Status, Printer, SKUs...)"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-2 font-mono text-[11px]"
            />
            <button
              type="button"
              disabled={loading || !rawText.trim()}
              onClick={() => runPreview(true)}
              className="btn btn-secondary text-xs flex items-center gap-1.5"
            >
              <Upload size={13} /> Đối soát dữ liệu vừa dán
            </button>
          </div>
        </details>
      </div>

      {rows.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] overflow-x-auto max-h-96">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="p-2.5">Kết quả</th>
                <th className="p-2.5">Đơn InkHub</th>
                <th className="p-2.5">Xưởng (InkHub → Chuẩn)</th>
                <th className="p-2.5">SKUs</th>
                <th className="p-2.5">Đơn FFM</th>
                <th className="p-2.5">Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr
                  key={`${r.inkhubOrderCode}-${i}`}
                  className="border-b border-[var(--border)]/40"
                >
                  <td className="p-2.5 font-medium">
                    <span
                      className={
                        r.result === "MATCHED"
                          ? "text-emerald-500"
                          : r.result === "PARTIAL"
                            ? "text-amber-500"
                            : "text-rose-500"
                      }
                    >
                      {r.result}
                    </span>
                  </td>
                  <td className="p-2.5 font-mono">{r.inkhubOrderCode}</td>
                  <td className="p-2.5">
                    {r.printerRaw} →{" "}
                    <span className="font-semibold">{r.resolvedFactoryCode ?? "?"}</span>
                  </td>
                  <td className="p-2.5 font-mono text-[11px]">{r.skus}</td>
                  <td className="p-2.5 font-mono">{r.matchedOrderCode ?? "—"}</td>
                  <td className="p-2.5 text-[var(--text-secondary)]">{r.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ==================== 4. TRACKING SYNC TAB ==================== */
interface TrackingQueueRow {
  id: string;
  storeCode: string;
  orderCode: string;
  yanwenNo: string;
  itemsSummary: string;
  trackingStatus: string | null;
  lastMileCarrier: string | null;
  lastMileNo: string | null;
  trackingUrl: string | null;
  state: string;
  note: string | null;
  approved: boolean;
}

interface TrackingSummaryDto {
  stuckDays: number;
  lookupMode: string;
  stores: Array<{
    storeCode: string;
    done: number;
    ready: number;
    waiting: number;
    review: number;
    skipped: number;
    lateWaiting: number;
    nextOrder: string | null;
  }>;
  needManual: TrackingQueueRow[];
  yanwenBatches: Array<{ index: number; count: number; rangeLabel: string; url: string }>;
}

export function TrackingTab() {
  const [summary, setSummary] = useState<TrackingSummaryDto | null>(null);
  const [queue, setQueue] = useState<TrackingQueueRow[]>([]);
  const [storeFilter, setStoreFilter] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const queueSectionRef = useRef<HTMLDivElement | null>(null);

  const handleSelectStoreState = (targetStore: string, targetState: string) => {
    const isSame = storeFilter === targetStore && stateFilter === targetState;
    if (isSame) {
      setStoreFilter("");
      setStateFilter("");
    } else {
      setStoreFilter(targetStore);
      setStateFilter(targetState);
      queueSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadTracking = useCallback(async () => {
    const params = new URLSearchParams();
    if (storeFilter) params.set("storeCode", storeFilter);
    if (stateFilter) params.set("state", stateFilter);
    if (searchQuery) params.set("search", searchQuery);
    const res = await fetch(`/api/fulfillment/tracking?${params.toString()}`);
    if (res.ok) {
      const data = await res.json();
      setSummary(data.summary);
      setQueue(data.queue ?? []);
    }
  }, [storeFilter, stateFilter, searchQuery]);

  useEffect(() => {
    void loadTracking();
  }, [loadTracking]);

  const postAction = async (action: string, payload: Record<string, unknown> = {}) => {
    setBusy(action);
    try {
      const res = await fetch("/api/fulfillment/tracking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Thao tác Tracking thất bại");
      await loadTracking();
      return data;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi Tracking Sync");
      return null;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Action toolbar */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await postAction("sync_supplier");
            if (d) toast.success(`Đồng bộ CKF: thêm ${d.added} mã Yanwen mới.`);
          }}
          className="btn btn-secondary text-xs"
        >
          {busy === "sync_supplier" ? "Đang sync..." : "1. Sync Yanwen từ Sheet CKF"}
        </button>
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await postAction("check_shopify", {
              storeCode: storeFilter || undefined,
            });
            if (d) {
              toast.success(
                `Đã kiểm tra Shopify (${d.checked} dòng): ${d.markedDone} đã điền (DONE), ${d.markedSkipped} đã hủy${d.reopened ? `, mở lại ${d.reopened} đơn giao 1 phần chưa điền CKF` : ""}, còn ${d.stillPending} chưa điền.`,
              );
            }
          }}
          className="btn btn-secondary text-xs flex items-center gap-1"
          title="Kiểm tra trực tiếp trên Shopify xem đơn nào đã điền tracking / Fulfilled để tự chuyển sang DONE, chỉ giữ lại đơn thực sự chưa điền"
        >
          {busy === "check_shopify" ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <RefreshCw size={13} />
          )}
          {busy === "check_shopify"
            ? "Đang kiểm tra Shopify..."
            : `Check đã điền trên Shopify ${storeFilter ? `(${storeFilter})` : "(Tất cả)"}`}
        </button>
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await postAction("approve", {
              approveAllReady: true,
              storeCode: storeFilter || undefined,
              approved: true,
            });
            if (d) toast.success(`Đã duyệt (Approve) ${d.updatedCount} dòng READY.`);
          }}
          className="btn btn-secondary text-xs"
        >
          Approve tất cả READY {storeFilter ? `(${storeFilter})` : ""}
        </button>
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={async () => {
            const d = await postAction("push_shopify", {
              storeCode: storeFilter || undefined,
            });
            if (d)
              toast.success(
                `Push Shopify: thành công ${d.pushed}, bỏ qua ${d.skipped}, review ${d.review}.`,
              );
          }}
          className="btn btn-primary text-xs"
        >
          {busy === "push_shopify" ? "Đang đẩy..." : "3. Push APPROVED lên Shopify"}
        </button>
      </div>

      {/* Store Summary Cards */}
      {summary && summary.stores.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {summary.stores.map((s) => {
            const tiles = [
              {
                state: "DONE",
                label: "Done",
                count: s.done,
                bg: "bg-emerald-500/10 hover:bg-emerald-500/20",
                text: "text-emerald-600",
                ring: "ring-2 ring-emerald-500",
              },
              {
                state: "READY",
                label: "Ready",
                count: s.ready,
                bg: "bg-blue-500/10 hover:bg-blue-500/20",
                text: "text-blue-600",
                ring: "ring-2 ring-blue-500",
              },
              {
                state: "WAITING",
                label: "Waiting",
                count: s.waiting,
                bg: "bg-amber-500/10 hover:bg-amber-500/20",
                text: "text-amber-600",
                ring: "ring-2 ring-amber-500",
              },
              {
                state: "REVIEW",
                label: "Review",
                count: s.review,
                bg: "bg-rose-500/10 hover:bg-rose-500/20",
                text: "text-rose-600",
                ring: "ring-2 ring-rose-500",
              },
              {
                state: "SKIPPED",
                label: "Skipped",
                count: s.skipped,
                bg: "bg-[var(--bg-primary)] hover:bg-[var(--bg-hover)]",
                text: "text-[var(--text-primary)]",
                ring: "ring-2 ring-[var(--accent)]",
              },
            ] as const;

            return (
              <div
                key={s.storeCode}
                className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 text-xs space-y-2"
              >
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => handleSelectStoreState(s.storeCode, "")}
                    title={`Lọc tất cả đơn của ${s.storeCode} (bấm lại để bỏ lọc)`}
                    className={`font-semibold text-sm cursor-pointer hover:underline ${
                      storeFilter === s.storeCode && !stateFilter ? "text-[var(--accent)]" : ""
                    }`}
                  >
                    {s.storeCode}
                  </button>
                  <span className="text-[var(--text-secondary)]">
                    Tiếp theo: <strong className="font-mono">{s.nextOrder ?? "—"}</strong>
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1 text-center">
                  {tiles.map((t) => {
                    const isActive = storeFilter === s.storeCode && stateFilter === t.state;
                    return (
                      <button
                        key={t.state}
                        type="button"
                        onClick={() => handleSelectStoreState(s.storeCode, t.state)}
                        title={`Xem ${t.count} đơn ${t.label} của ${s.storeCode} (bấm lại để bỏ lọc)`}
                        className={`rounded py-1 transition cursor-pointer ${t.bg} ${
                          isActive ? t.ring : ""
                        }`}
                      >
                        <div className={`font-semibold ${t.text}`}>{t.count}</div>
                        <div className="text-[10px]">{t.label}</div>
                      </button>
                    );
                  })}
                </div>
                {s.lateWaiting > 0 && (
                  <button
                    type="button"
                    onClick={() => handleSelectStoreState(s.storeCode, "WAITING")}
                    className="text-rose-500 hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <AlertTriangle size={12} /> {s.lateWaiting} đơn trễ ≥ {summary.stuckDays} ngày
                    chưa có US tracking
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Yanwen Lookup & Paste Box (per-user isolated) */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            2. Tra cứu Yanwen (Paste riêng theo phiên — không đụng NV khác)
          </h3>
          <div className="flex flex-wrap gap-2">
            {(summary?.yanwenBatches ?? []).map((b) => (
              <a
                key={b.index}
                href={b.url}
                target="_blank"
                rel="noreferrer"
                className="btn btn-secondary text-xs inline-flex items-center gap-1"
              >
                Mở Batch {b.index} ({b.count} mã) <ExternalLink size={12} />
              </a>
            ))}
          </div>
        </div>
        <div className="flex flex-col md:flex-row gap-2">
          <textarea
            rows={3}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder="Mở link Batch ở trên → Ctrl+A, Ctrl+C trên trang Yanwen → Dán vào đây rồi bấm Đọc kết quả..."
            className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-2 font-mono text-xs"
          />
          <button
            type="button"
            disabled={Boolean(busy) || !pasteText.trim()}
            onClick={async () => {
              const d = await postAction("yanwen_paste", { rawText: pasteText });
              if (d) {
                toast.success(
                  `Đọc Yanwen: nhận ${d.parsedCount} mã, cập nhật ${d.updatedCount} dòng (${d.readyCount} READY, ${d.reviewCount} REVIEW).`,
                );
                setPasteText("");
              }
            }}
            className="btn btn-primary text-xs self-end"
          >
            {busy === "yanwen_paste" ? "Đang đọc..." : "Đọc kết quả Yanwen"}
          </button>
        </div>
      </div>

      {/* Queue Filter + Table */}
      <div
        ref={queueSectionRef}
        className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] overflow-hidden"
      >
        <div className="p-3 border-b border-[var(--border)] flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <Search className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Tìm mã đơn, Yanwen No, Last-mile, sản phẩm..."
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] pl-8 pr-7 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[var(--accent)]"
            />
            {searchInput ? (
              <button
                type="button"
                onClick={() => {
                  setSearchInput("");
                  setSearchQuery("");
                }}
                aria-label="Xóa từ khóa tìm kiếm"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            ) : null}
          </div>
          <select
            value={storeFilter}
            onChange={(e) => setStoreFilter(e.target.value)}
            className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
          >
            <option value="">Tất cả Store</option>
            <option value="TM">TM</option>
            <option value="YM">YM</option>
            <option value="TLL">TLL</option>
          </select>
          <select
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
            className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1 text-xs"
          >
            <option value="">Tất cả trạng thái</option>
            <option value="READY">READY</option>
            <option value="WAITING">WAITING</option>
            <option value="REVIEW">REVIEW</option>
            <option value="DONE">DONE</option>
            <option value="SKIPPED">SKIPPED</option>
          </select>
          <span className="ml-auto text-[11px] text-[var(--text-secondary)]">
            {queue.length} dòng
          </span>
        </div>
        <div className="overflow-x-auto max-h-96">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="p-2">Approve</th>
                <th className="p-2">Store</th>
                <th className="p-2">Order</th>
                <th className="p-2">Yanwen No</th>
                <th className="p-2">Last-mile</th>
                <th className="p-2">Status</th>
                <th className="p-2">State</th>
                <th className="p-2">Ghi chú</th>
              </tr>
            </thead>
            <tbody>
              {queue.map((q) => (
                <tr key={q.id} className="border-b border-[var(--border)]/40">
                  <td className="p-2">
                    <input
                      type="checkbox"
                      checked={q.approved}
                      disabled={
                        !(q.state === "READY" || (q.state === "REVIEW" && Boolean(q.lastMileNo)))
                      }
                      onChange={(e) =>
                        void postAction("approve", { ids: [q.id], approved: e.target.checked })
                      }
                    />
                  </td>
                  <td className="p-2 font-mono">{q.storeCode}</td>
                  <td className="p-2 font-mono font-medium">{q.orderCode}</td>
                  <td className="p-2 font-mono text-[11px]">{q.yanwenNo}</td>
                  <td className="p-2 font-mono text-[11px]">
                    {q.lastMileCarrier ? `${q.lastMileCarrier}: ` : ""}
                    {q.lastMileNo ?? "—"}
                  </td>
                  <td className="p-2">{q.trackingStatus ?? "—"}</td>
                  <td className="p-2 font-semibold">{q.state}</td>
                  <td
                    className="p-2 text-[var(--text-secondary)] max-w-sm whitespace-normal break-words"
                    title={q.note ?? ""}
                  >
                    {q.note ?? ""}
                  </td>
                </tr>
              ))}
              {queue.length === 0 && (
                <tr>
                  <td colSpan={8} className="p-6 text-center text-[var(--text-secondary)]">
                    Chưa có dữ liệu Tracking Queue. Bấm &ldquo;1. Sync Yanwen từ Sheet CKF&rdquo; để
                    bắt đầu.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

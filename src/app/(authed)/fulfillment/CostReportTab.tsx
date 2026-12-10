"use client";

import { AlertTriangle, DollarSign, Download, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { FfmStoreConfigDto } from "./types";

interface CostReportData {
  orderMonth: string;
  summary: {
    totalItems: number;
    costedItems: number;
    missingCostItems: number;
    totalCost: number;
    totalBaseCost: number;
    totalShippingCost: number;
  };
  byStore: Array<{
    storeCode: string;
    orders: number;
    items: number;
    totalCost: number;
    missingCost: number;
  }>;
  byFactory: Array<{
    factoryCode: string;
    factoryLabel: string;
    colorHex: string;
    items: number;
    totalCost: number;
    missingCost: number;
  }>;
  missingCostRows: Array<{
    id: string;
    version: number;
    storeCode: string;
    orderCode: string;
    orderDate: string;
    customerName: string;
    factoryCode: string | null;
    factoryLabel: string;
    status: string;
    parsedTitle: string;
    quantity: number;
    trackingNumber: string | null;
  }>;
}

function fmtUsd(n: number): string {
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function CostReportTab({
  stores,
  availableMonths,
}: {
  stores: FfmStoreConfigDto[];
  availableMonths: string[];
}) {
  const defaultMonth =
    availableMonths[0] ??
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;

  const [orderMonth, setOrderMonth] = useState(defaultMonth);
  const [storeCode, setStoreCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [report, setReport] = useState<CostReportData | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ orderMonth });
      if (storeCode) params.set("storeCode", storeCode);
      const res = await fetch(`/api/fulfillment/costs?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lỗi tải báo cáo Cost");
      setReport(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi tải báo cáo Cost");
    } finally {
      setLoading(false);
    }
  }, [orderMonth, storeCode]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const runSync = async (source: "inkhub_live" | "ckf_sheet" | "merchize_api") => {
    setSyncing(source);
    try {
      const res = await fetch("/api/fulfillment/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source,
          orderMonth,
          ...(storeCode ? { storeCode } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Đồng bộ thất bại");

      if (source === "inkhub_live") {
        const r = data.result;
        toast.success(
          `InkHub Live: khớp ${r.matchedOrders} đơn, cập nhật ${r.itemsUpdated} dòng (+${r.costsUpdated} cost, ${r.missingItemFlagged} cảnh báo thiếu item).`,
        );
      } else if (source === "ckf_sheet") {
        const r = data.result;
        toast.success(
          `CKF Sheet: cập nhật ${r.costsUpdated} dòng cost (từ ${r.rowsRead} dòng sheet).`,
        );
      } else {
        const r = data.result;
        toast.success(
          `Merchize API: kiểm tra ${r.queriedOrders} đơn, cập nhật ${r.costsUpdated} dòng cost.`,
        );
      }
      await loadReport();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi đồng bộ Cost");
    } finally {
      setSyncing(null);
    }
  };

  const handleManualCostSave = async (
    row: CostReportData["missingCostRows"][number],
    rawValue: string,
  ) => {
    const val = Number(rawValue.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(val) || val < 0) {
      toast.error("Giá trị cost không hợp lệ.");
      return;
    }
    const res = await fetch(`/api/fulfillment/items/${row.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: row.version, totalCost: val }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Lưu cost thất bại");
      return;
    }
    toast.success(`Đã lưu cost ${fmtUsd(val)} cho ${row.orderCode}`);
    await loadReport();
  };

  const handleExportCsv = () => {
    if (!report) return;
    const lines = [
      ["Loại", "Mã", "Tên", "Số đơn", "Số item", "Tổng Cost (USD)", "Thiếu Cost"].join(","),
      ...report.byStore.map((s) =>
        [
          "STORE",
          s.storeCode,
          s.storeCode,
          s.orders,
          s.items,
          s.totalCost.toFixed(2),
          s.missingCost,
        ].join(","),
      ),
      ...report.byFactory.map((f) =>
        [
          "FACTORY",
          f.factoryCode,
          `"${f.factoryLabel}"`,
          "",
          f.items,
          f.totalCost.toFixed(2),
          f.missingCost,
        ].join(","),
      ),
    ];
    const blob = new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ffm-cost-${report.orderMonth}${storeCode ? `-${storeCode}` : ""}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const monthOptions = Array.from(new Set([orderMonth, ...availableMonths]))
    .sort()
    .reverse();

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 flex flex-wrap items-center gap-2.5">
        <select
          value={orderMonth}
          onChange={(e) => setOrderMonth(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs font-medium"
        >
          {monthOptions.map((m) => (
            <option key={m} value={m}>
              Tháng {m}
            </option>
          ))}
        </select>
        <select
          value={storeCode}
          onChange={(e) => setStoreCode(e.target.value)}
          className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs"
        >
          <option value="">Tất cả 7 Store</option>
          {stores.map((s) => (
            <option key={s.code} value={s.code}>
              {s.code} — {s.label}
            </option>
          ))}
        </select>

        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <button
            type="button"
            disabled={Boolean(syncing)}
            onClick={() => void runSync("inkhub_live")}
            className="btn btn-primary text-xs flex items-center gap-1.5"
          >
            {syncing === "inkhub_live" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            Sync InkHub Live (Trạng thái + Cost)
          </button>
          <button
            type="button"
            disabled={Boolean(syncing)}
            onClick={() => void runSync("ckf_sheet")}
            className="btn btn-secondary text-xs flex items-center gap-1.5"
          >
            {syncing === "ckf_sheet" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <DollarSign size={13} />
            )}
            Sync Cost CKF (Cột Y)
          </button>
          <button
            type="button"
            disabled={Boolean(syncing)}
            onClick={() => void runSync("merchize_api")}
            className="btn btn-secondary text-xs flex items-center gap-1.5"
          >
            {syncing === "merchize_api" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <DollarSign size={13} />
            )}
            Sync Cost Merchize API
          </button>
          <button
            type="button"
            disabled={!report}
            onClick={handleExportCsv}
            className="btn btn-secondary text-xs flex items-center gap-1.5"
          >
            <Download size={13} /> Export CSV
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      {report && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4">
            <div className="text-xs text-[var(--text-secondary)]">
              Tổng Cost FF ({report.orderMonth})
            </div>
            <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 mt-1">
              {fmtUsd(report.summary.totalCost)}
            </div>
            <div className="text-[11px] text-[var(--text-secondary)] mt-1">
              Base: {fmtUsd(report.summary.totalBaseCost)} · Ship:{" "}
              {fmtUsd(report.summary.totalShippingCost)}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4">
            <div className="text-xs text-[var(--text-secondary)]">Đã có Cost / Tổng dòng</div>
            <div className="text-2xl font-bold mt-1">
              {report.summary.costedItems} / {report.summary.totalItems}
            </div>
            <div className="text-[11px] text-[var(--text-secondary)] mt-1">
              {report.summary.totalItems > 0
                ? `${Math.round((report.summary.costedItems / report.summary.totalItems) * 100)}% hoàn thiện dữ liệu cost`
                : "Chưa có dữ liệu"}
            </div>
          </div>

          <div className="rounded-xl border border-amber-500/40 bg-amber-500/[0.06] p-4">
            <div className="text-xs font-medium text-amber-700 dark:text-amber-300 flex items-center gap-1">
              <AlertTriangle size={13} /> Thiếu Cost cần check lại
            </div>
            <div className="text-2xl font-bold text-amber-600 dark:text-amber-400 mt-1">
              {report.summary.missingCostItems}
            </div>
            <div className="text-[11px] text-[var(--text-secondary)] mt-1">
              Đơn đã FF Done / Tracking / Chờ đẩy nhưng cost = 0
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4">
            <div className="text-xs text-[var(--text-secondary)]">Số Store / Xưởng phát sinh</div>
            <div className="text-2xl font-bold mt-1">
              {report.byStore.length} Store · {report.byFactory.length} Xưởng
            </div>
            <div className="text-[11px] text-[var(--text-secondary)] mt-1">
              {loading ? "Đang tải lại..." : "Dữ liệu realtime từ FFM Master"}
            </div>
          </div>
        </div>
      )}

      {/* Breakdown tables */}
      {report && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
            <h3 className="text-sm font-semibold">Tổng Cost theo Store ({report.orderMonth})</h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="py-2">Store</th>
                  <th className="py-2 text-right">Đơn</th>
                  <th className="py-2 text-right">Item</th>
                  <th className="py-2 text-right">Tổng Cost</th>
                  <th className="py-2 text-right">Thiếu Cost</th>
                </tr>
              </thead>
              <tbody>
                {report.byStore.map((s) => (
                  <tr key={s.storeCode} className="border-b border-[var(--border)]/40">
                    <td className="py-2 font-mono font-semibold">{s.storeCode}</td>
                    <td className="py-2 text-right">{s.orders}</td>
                    <td className="py-2 text-right">{s.items}</td>
                    <td className="py-2 text-right font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                      {fmtUsd(s.totalCost)}
                    </td>
                    <td className="py-2 text-right">
                      {s.missingCost > 0 ? (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                          {s.missingCost}
                        </span>
                      ) : (
                        <span className="text-emerald-600">0</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-4 space-y-3">
            <h3 className="text-sm font-semibold">Tổng Cost theo Xưởng FF ({report.orderMonth})</h3>
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="py-2">Xưởng</th>
                  <th className="py-2 text-right">Item</th>
                  <th className="py-2 text-right">Tổng Cost</th>
                  <th className="py-2 text-right">Thiếu Cost</th>
                </tr>
              </thead>
              <tbody>
                {report.byFactory.map((f) => (
                  <tr key={f.factoryCode} className="border-b border-[var(--border)]/40">
                    <td className="py-2">
                      <span
                        className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium text-white"
                        style={{ backgroundColor: f.colorHex }}
                      >
                        {f.factoryLabel}
                      </span>
                    </td>
                    <td className="py-2 text-right">{f.items}</td>
                    <td className="py-2 text-right font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                      {fmtUsd(f.totalCost)}
                    </td>
                    <td className="py-2 text-right">
                      {f.missingCost > 0 ? (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                          {f.missingCost}
                        </span>
                      ) : (
                        <span className="text-emerald-600">0</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}

      {/* Missing Cost Audit Table */}
      {report && report.missingCostRows.length > 0 && (
        <section className="rounded-xl border border-amber-500/40 bg-[var(--bg-card)] p-4 space-y-3">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
              <AlertTriangle size={15} /> Danh sách dòng thiếu Cost cần check lại (
              {report.summary.missingCostItems} dòng)
            </h3>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Nhập tiền Cost ($) rồi bấm Enter để lưu ngay — hoặc bấm các nút Sync phía trên để kéo
              tự động từ InkHub / CKF / Merchize.
            </p>
          </div>
          <div className="overflow-x-auto max-h-96">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                  <th className="py-2 pr-3">Store / Mã đơn</th>
                  <th className="py-2 pr-3">Xưởng</th>
                  <th className="py-2 pr-3">Khách hàng</th>
                  <th className="py-2 pr-3">Sản phẩm</th>
                  <th className="py-2 pr-3">SL</th>
                  <th className="py-2">Nhập Cost ($)</th>
                </tr>
              </thead>
              <tbody>
                {report.missingCostRows.map((row) => (
                  <tr key={row.id} className="border-b border-[var(--border)]/40">
                    <td className="py-2 pr-3 font-mono font-semibold whitespace-nowrap">
                      [{row.storeCode}] {row.orderCode}
                      <div className="text-[10px] font-normal text-[var(--text-secondary)]">
                        {row.orderDate.slice(0, 10)}
                      </div>
                    </td>
                    <td className="py-2 pr-3">{row.factoryLabel}</td>
                    <td className="py-2 pr-3">{row.customerName}</td>
                    <td className="py-2 pr-3 max-w-[260px] truncate">{row.parsedTitle}</td>
                    <td className="py-2 pr-3 font-semibold">{row.quantity}</td>
                    <td className="py-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="vd: 13.61 (Enter)"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void handleManualCostSave(row, e.currentTarget.value);
                          }
                        }}
                        className="w-32 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1 font-mono text-xs"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

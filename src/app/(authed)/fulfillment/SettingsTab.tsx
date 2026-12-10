"use client";

import { CheckCircle2, Loader2, Plus, RefreshCw, ShieldCheck, Trash2, XCircle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { FfmFactoryDto, FfmMerchizeSkuDto, FfmStoreConfigDto } from "./types";

interface GoogleConfigState {
  configured: boolean;
  serviceAccountEmail: string | null;
  hasT17ApiKey: boolean;
  ckfSheetId: string;
  customSheetId: string;
  merchizeSheetId: string;
  legacyFfmSheetId: string;
  lookupMode: "PASTE" | "17TRACK";
  notifyCustomer: boolean;
  notifyIfDelivered: boolean;
  stuckDays: number;
}

interface SheetTestResult {
  key: string;
  label: string;
  ok: boolean;
  title?: string;
  tabCount?: number;
  error?: string;
}

export function SettingsTab({
  factories,
  stores,
  canConfig,
  onReloadBase,
}: {
  factories: FfmFactoryDto[];
  stores: FfmStoreConfigDto[];
  canConfig: boolean;
  onReloadBase: () => Promise<void>;
}) {
  const [skus, setSkus] = useState<FfmMerchizeSkuDto[]>([]);
  const [gcfg, setGcfg] = useState<GoogleConfigState | null>(null);
  const [saJsonInput, setSaJsonInput] = useState("");
  const [t17Input, setT17Input] = useState("");
  const [savingGoogle, setSavingGoogle] = useState(false);
  const [testingGoogle, setTestingGoogle] = useState(false);
  const [sheetTests, setSheetTests] = useState<SheetTestResult[]>([]);
  const [testingStore, setTestingStore] = useState<string | null>(null);

  // New factory form
  const [newFac, setNewFac] = useState({
    code: "",
    label: "",
    sheetLabel: "",
    aliases: "",
    colorHex: "#6366f1",
  });

  // New Merchize SKU form
  const [newSku, setNewSku] = useState({
    storeCode: "TM",
    productKind: "Ornament" as "Ornament" | "Suncatcher",
    personalizedMode: "BOTH" as "YES" | "NO" | "BOTH",
    sizeKey: "4x4",
    merchizeSku: "",
    merchizeType: "Printed & Cut-out Acrylic Ornaments",
  });

  const loadSettings = useCallback(async () => {
    const [skuRes, gRes] = await Promise.all([
      fetch("/api/fulfillment/merchize-skus"),
      fetch("/api/fulfillment/google-config"),
    ]);
    if (skuRes.ok) {
      const d = await skuRes.json();
      setSkus(d.rules ?? []);
    }
    if (gRes.ok) {
      setGcfg(await gRes.json());
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleSaveGoogle = async () => {
    if (!gcfg) return;
    setSavingGoogle(true);
    try {
      const res = await fetch("/api/fulfillment/google-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(saJsonInput.trim() ? { serviceAccountJson: saJsonInput.trim() } : {}),
          ...(t17Input.trim() ? { t17ApiKey: t17Input.trim() } : {}),
          ckfSheetId: gcfg.ckfSheetId,
          customSheetId: gcfg.customSheetId,
          merchizeSheetId: gcfg.merchizeSheetId,
          legacyFfmSheetId: gcfg.legacyFfmSheetId,
          lookupMode: gcfg.lookupMode,
          notifyCustomer: gcfg.notifyCustomer,
          notifyIfDelivered: gcfg.notifyIfDelivered,
          stuckDays: gcfg.stuckDays,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Lưu thất bại");
      toast.success("Đã lưu cấu hình Google Sheets & Tracking.");
      setSaJsonInput("");
      setT17Input("");
      await loadSettings();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi lưu cấu hình");
    } finally {
      setSavingGoogle(false);
    }
  };

  const handleTestGoogle = async () => {
    setTestingGoogle(true);
    try {
      const res = await fetch("/api/fulfillment/google-config", { method: "POST" });
      const data = await res.json();
      if (data.results) {
        setSheetTests(data.results);
      }
      if (!res.ok) throw new Error(data.error || "Kiểm tra kết nối thất bại");
      toast.success(
        data.ok ? "Kết nối thành công toàn bộ 4 Sheet!" : "Một số Sheet chưa có quyền truy cập.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Lỗi test kết nối");
    } finally {
      setTestingGoogle(false);
    }
  };

  const handleAddFactory = async () => {
    if (!newFac.code.trim() || !newFac.label.trim() || !newFac.sheetLabel.trim()) {
      toast.error("Vui lòng nhập Mã xưởng, Tên hiển thị và Nhãn Sheet.");
      return;
    }
    const res = await fetch("/api/fulfillment/factories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: newFac.code,
        label: newFac.label,
        sheetLabel: newFac.sheetLabel,
        aliases: newFac.aliases
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        colorHex: newFac.colorHex,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Không thể thêm xưởng");
      return;
    }
    toast.success(`Đã thêm xưởng chuẩn ${data.factory.label}`);
    setNewFac({ code: "", label: "", sheetLabel: "", aliases: "", colorHex: "#6366f1" });
    await onReloadBase();
  };

  const handleAddSku = async () => {
    if (!newSku.merchizeSku.trim()) {
      toast.error("Vui lòng nhập Merchize SKU.");
      return;
    }
    const res = await fetch("/api/fulfillment/merchize-skus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newSku),
    });
    const data = await res.json();
    if (!res.ok) {
      toast.error(data.error || "Không thể lưu SKU");
      return;
    }
    toast.success("Đã lưu quy tắc Merchize SKU.");
    setNewSku((prev) => ({ ...prev, merchizeSku: "" }));
    await loadSettings();
  };

  const handleDeleteSku = async (id: string) => {
    const res = await fetch(`/api/fulfillment/merchize-skus?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      toast.success("Đã xóa rule SKU.");
      await loadSettings();
    }
  };

  const handleTestStore = async (storeCode: string) => {
    setTestingStore(storeCode);
    try {
      const res = await fetch("/api/fulfillment/stores", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storeCode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Kết nối thất bại");
      toast.success(`${storeCode}: kết nối thành công (${data.shopName})`);
    } catch (err) {
      toast.error(`${storeCode}: ${err instanceof Error ? err.message : "Lỗi kết nối"}`);
    } finally {
      setTestingStore(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Google Service Account & Sheet IDs */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold flex items-center gap-2">
              <ShieldCheck size={18} /> Kết nối Google Sheets Bridge (Service Account) & 17TRACK
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              Cấu hình 1 lần để toàn bộ nhân viên dùng Web đồng thời không phải tự cấp quyền Google.
              {gcfg?.serviceAccountEmail && (
                <span className="ml-2 font-mono text-emerald-500">
                  Đang dùng: {gcfg.serviceAccountEmail}
                </span>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleTestGoogle}
              disabled={testingGoogle || !canConfig}
              className="btn btn-secondary text-xs flex items-center gap-1.5"
            >
              {testingGoogle ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )}
              Test kết nối 4 Sheet
            </button>
            <button
              type="button"
              onClick={handleSaveGoogle}
              disabled={savingGoogle || !canConfig}
              className="btn btn-primary text-xs"
            >
              {savingGoogle ? "Đang lưu..." : "Lưu cấu hình"}
            </button>
          </div>
        </div>

        {gcfg && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
            <label className="space-y-1">
              <span className="text-xs text-[var(--text-secondary)]">
                Google Service Account JSON{" "}
                {gcfg.configured ? "(đã lưu — dán mới nếu muốn thay)" : "(chưa cấu hình)"}
              </span>
              <textarea
                rows={3}
                disabled={!canConfig}
                value={saJsonInput}
                onChange={(e) => setSaJsonInput(e.target.value)}
                placeholder='{"type":"service_account","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}'
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-xs"
              />
            </label>
            <div className="space-y-2">
              <label className="block space-y-1">
                <span className="text-xs text-[var(--text-secondary)]">
                  17TRACK API Key {gcfg.hasT17ApiKey ? "(đã lưu)" : "(tuỳ chọn — chế độ trả phí)"}
                </span>
                <input
                  type="password"
                  disabled={!canConfig}
                  value={t17Input}
                  onChange={(e) => setT17Input(e.target.value)}
                  placeholder="Nhập nếu dùng chế độ 17TRACK"
                  className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 text-xs"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-xs text-[var(--text-secondary)]">
                    Chế độ tra cứu Yanwen
                  </span>
                  <select
                    disabled={!canConfig}
                    value={gcfg.lookupMode}
                    onChange={(e) =>
                      setGcfg({ ...gcfg, lookupMode: e.target.value as "PASTE" | "17TRACK" })
                    }
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
                  >
                    <option value="PASTE">PASTE (Miễn phí)</option>
                    <option value="17TRACK">17TRACK API</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-xs text-[var(--text-secondary)]">
                    Cảnh báo đơn trễ (ngày)
                  </span>
                  <input
                    type="number"
                    disabled={!canConfig}
                    value={gcfg.stuckDays}
                    onChange={(e) => setGcfg({ ...gcfg, stuckDays: Number(e.target.value) || 14 })}
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
                  />
                </label>
              </div>
            </div>

            <label className="space-y-1">
              <span className="text-xs text-[var(--text-secondary)]">
                Sheet ID — CKF (Cat Kiss Fish)
              </span>
              <input
                disabled={!canConfig}
                value={gcfg.ckfSheetId}
                onChange={(e) => setGcfg({ ...gcfg, ckfSheetId: e.target.value })}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-[var(--text-secondary)]">
                Sheet ID — Custom (Designer)
              </span>
              <input
                disabled={!canConfig}
                value={gcfg.customSheetId}
                onChange={(e) => setGcfg({ ...gcfg, customSheetId: e.target.value })}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-[var(--text-secondary)]">Sheet ID — FF Merchize</span>
              <input
                disabled={!canConfig}
                value={gcfg.merchizeSheetId}
                onChange={(e) => setGcfg({ ...gcfg, merchizeSheetId: e.target.value })}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-[var(--text-secondary)]">
                Sheet ID — VMG SHOPIFY FFM 2026 (Legacy)
              </span>
              <input
                disabled={!canConfig}
                value={gcfg.legacyFfmSheetId}
                onChange={(e) => setGcfg({ ...gcfg, legacyFfmSheetId: e.target.value })}
                className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-1.5 font-mono text-xs"
              />
            </label>
          </div>
        )}

        {sheetTests.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 pt-2">
            {sheetTests.map((t) => (
              <div
                key={t.key}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-2.5 text-xs"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  {t.ok ? (
                    <CheckCircle2 size={14} className="text-emerald-500" />
                  ) : (
                    <XCircle size={14} className="text-rose-500" />
                  )}
                  {t.label}
                </div>
                <div className="text-[var(--text-secondary)] mt-1 truncate">
                  {t.ok ? `${t.title} (${t.tabCount} tabs)` : t.error}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. Standardized Factory Directory */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold">
            Danh mục Xưởng FF Chuẩn Hóa (áp dụng chung mọi Store)
          </h2>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5">
            Chuẩn hóa tên xưởng (tránh lệch kiểu FF beeful / Beeful US / dreamship / Mechanize).
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="py-2 pr-3">Mã chuẩn</th>
                <th className="py-2 pr-3">Tên hiển thị</th>
                <th className="py-2 pr-3">Nhãn Sheet</th>
                <th className="py-2 pr-3">Aliases tự nhận diện (InkHub / Sheet cũ)</th>
                <th className="py-2">Trạng thái</th>
              </tr>
            </thead>
            <tbody>
              {factories.map((f) => (
                <tr key={f.id} className="border-b border-[var(--border)]/50">
                  <td className="py-2 pr-3 font-mono font-semibold">{f.code}</td>
                  <td className="py-2 pr-3">
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium text-white"
                      style={{ backgroundColor: f.colorHex }}
                    >
                      {f.label}
                    </span>
                  </td>
                  <td className="py-2 pr-3 font-mono">{f.sheetLabel}</td>
                  <td className="py-2 pr-3 text-[var(--text-secondary)]">{f.aliases.join(", ")}</td>
                  <td className="py-2">{f.isActive ? "Đang dùng" : "Tắt"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {canConfig && (
          <div className="grid grid-cols-1 md:grid-cols-5 gap-2 pt-2 border-t border-[var(--border)]">
            <input
              placeholder="Mã (vd: NEWFACTORY)"
              value={newFac.code}
              onChange={(e) => setNewFac({ ...newFac, code: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs"
            />
            <input
              placeholder="Tên hiển thị (vd: NewFactory)"
              value={newFac.label}
              onChange={(e) => setNewFac({ ...newFac, label: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs"
            />
            <input
              placeholder="Nhãn Sheet (vd: FF NewFactory)"
              value={newFac.sheetLabel}
              onChange={(e) => setNewFac({ ...newFac, sheetLabel: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs"
            />
            <input
              placeholder="Aliases (cách nhau dấu phẩy)"
              value={newFac.aliases}
              onChange={(e) => setNewFac({ ...newFac, aliases: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={handleAddFactory}
              className="btn btn-primary text-xs flex items-center justify-center gap-1"
            >
              <Plus size={14} /> Thêm xưởng
            </button>
          </div>
        )}
      </section>

      {/* 3. Stores mapping */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-5 space-y-3">
        <h2 className="text-base font-semibold">
          Cấu hình 7 Store (Shopify / CKF / Custom / Merchize)
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="py-2 pr-3">Code</th>
                <th className="py-2 pr-3">Store</th>
                <th className="py-2 pr-3">Shopify Domain</th>
                <th className="py-2 pr-3">Tab CKF</th>
                <th className="py-2 pr-3">Tab Custom</th>
                <th className="py-2 pr-3">Tab Merchize</th>
                <th className="py-2">Kiểm tra</th>
              </tr>
            </thead>
            <tbody>
              {stores.map((s) => (
                <tr key={s.id} className="border-b border-[var(--border)]/50">
                  <td className="py-2 pr-3 font-mono font-semibold">{s.code}</td>
                  <td className="py-2 pr-3">{s.label}</td>
                  <td className="py-2 pr-3 font-mono text-[var(--text-secondary)]">
                    {s.shopifyDomain || "—"}
                  </td>
                  <td className="py-2 pr-3">{s.ckfTabName || "—"}</td>
                  <td className="py-2 pr-3">{s.customTabName || "—"}</td>
                  <td className="py-2 pr-3">
                    {s.merchizeBatchTab ? `${s.merchizeBatchTab} / ${s.merchizeWholeTab}` : "—"}
                  </td>
                  <td className="py-2">
                    <button
                      type="button"
                      disabled={!s.shopifyDomain || testingStore === s.code}
                      onClick={() => handleTestStore(s.code)}
                      className="btn btn-secondary text-[11px] px-2 py-1"
                    >
                      {testingStore === s.code ? "Đang test..." : "Test Shopify"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 4. Merchize SKU Rules */}
      <section className="rounded-xl border border-[var(--border)] bg-[var(--bg-card)] p-5 space-y-4">
        <h2 className="text-base font-semibold">
          Bảng Mapping Merchize SKU ({skus.length} quy tắc)
        </h2>
        {canConfig && (
          <div className="grid grid-cols-2 md:grid-cols-7 gap-2">
            <select
              value={newSku.storeCode}
              onChange={(e) => setNewSku({ ...newSku, storeCode: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
            >
              {stores.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.code}
                </option>
              ))}
            </select>
            <select
              value={newSku.productKind}
              onChange={(e) =>
                setNewSku({
                  ...newSku,
                  productKind: e.target.value as "Ornament" | "Suncatcher",
                  merchizeType:
                    e.target.value === "Suncatcher"
                      ? "Custom Shape Water Ripple Acrylic Suncatcher"
                      : "Printed & Cut-out Acrylic Ornaments",
                })
              }
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
            >
              <option value="Ornament">Ornament</option>
              <option value="Suncatcher">Suncatcher</option>
            </select>
            <select
              value={newSku.personalizedMode}
              onChange={(e) =>
                setNewSku({ ...newSku, personalizedMode: e.target.value as "YES" | "NO" | "BOTH" })
              }
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
            >
              <option value="YES">Có</option>
              <option value="NO">Không</option>
              <option value="BOTH">Cả hai</option>
            </select>
            <input
              placeholder="Size (vd 4x4)"
              value={newSku.sizeKey}
              onChange={(e) => setNewSku({ ...newSku, sizeKey: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
            />
            <input
              placeholder="merchizeSku"
              value={newSku.merchizeSku}
              onChange={(e) => setNewSku({ ...newSku, merchizeSku: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs font-mono"
            />
            <input
              placeholder="Loại SP Merchize"
              value={newSku.merchizeType}
              onChange={(e) => setNewSku({ ...newSku, merchizeType: e.target.value })}
              className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-xs"
            />
            <button type="button" onClick={handleAddSku} className="btn btn-primary text-xs">
              + Lưu SKU
            </button>
          </div>
        )}
        <div className="max-h-72 overflow-y-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-[var(--text-secondary)]">
                <th className="py-1.5 pr-2">Store</th>
                <th className="py-1.5 pr-2">Loại SP</th>
                <th className="py-1.5 pr-2">Personalized</th>
                <th className="py-1.5 pr-2">Size</th>
                <th className="py-1.5 pr-2">merchizeSku</th>
                <th className="py-1.5 pr-2">Type</th>
                <th className="py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {skus.map((r) => (
                <tr key={r.id} className="border-b border-[var(--border)]/40">
                  <td className="py-1.5 pr-2 font-mono">{r.storeCode}</td>
                  <td className="py-1.5 pr-2">{r.productKind}</td>
                  <td className="py-1.5 pr-2">{r.personalizedMode}</td>
                  <td className="py-1.5 pr-2 font-mono">{r.sizeKey}</td>
                  <td className="py-1.5 pr-2 font-mono font-medium">{r.merchizeSku}</td>
                  <td className="py-1.5 pr-2 text-[var(--text-secondary)]">{r.merchizeType}</td>
                  <td className="py-1.5 text-right">
                    {canConfig && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSku(r.id)}
                        className="text-rose-500 hover:underline p-1"
                        title="Xóa"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

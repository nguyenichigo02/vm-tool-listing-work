"use client";

import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Wand2,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  formatQuotaTime,
  VARIANT_QUOTA_SCHEDULED_REASON,
} from "@/lib/publish/shopify-variant-quota";
import { getWizardAccessState } from "@/lib/wizard/publish-lock";
import { hasActivePublishRetry, isRunnablePublishJob } from "@/lib/wizard/publish-retry-state";

interface Draft {
  id: string;
  designId: string | null;
  storeId: string | null;
  store?: {
    name?: string | null;
    shopifyDomain?: string | null;
    printifyShopTitle?: string | null;
  } | null;
  productType: string | null;
  currentStep: number;
  status: string;
  updatedAt: string;
  mockupJobs: { id: string; status: string }[];
  listings?: Array<{
    id: string;
    status: string;
    activePublishAttemptId?: string | null;
    publishJobs?: Array<{
      stage: string;
      status: string;
      publishAttemptId?: string | null;
      reasonCode?: string | null;
      nextRetryAt?: string | null;
    }>;
  }>;
}

const STEP_LABELS = ["Store", "Design", "Preview", "Content", "Review"];
const STATUS_LABELS: Record<string, { label: string; color: string; bg: string }> = {
  DRAFT: { label: "Bản nháp", color: "#6b7280", bg: "rgba(107,114,128,0.12)" },
  GENERATING: { label: "Đang tạo mockup", color: "#f59e0b", bg: "rgba(245,158,11,0.12)" },
  READY: { label: "Sẵn sàng", color: "#22c55e", bg: "rgba(34,197,94,0.12)" },
  PUBLISHED: { label: "Hoàn tất", color: "#16a34a", bg: "rgba(34,197,94,0.12)" },
  PUBLISHING: { label: "Đang publish Printify", color: "#f59e0b", bg: "rgba(245,158,11,0.14)" },
  SYNCING_SHOPIFY: { label: "Đang đồng bộ", color: "#3b82f6", bg: "rgba(59,130,246,0.12)" },
  QUEUED_SHOPIFY: { label: "Đã xếp lịch", color: "#3b82f6", bg: "rgba(59,130,246,0.12)" },
  SCHEDULED_PUBLISH: { label: "Hẹn publish", color: "#2563eb", bg: "rgba(37,99,235,0.12)" },
  PUBLISH_FAILED: { label: "Cần xử lý", color: "#dc2626", bg: "rgba(220,38,38,0.12)" },
};

interface Props {
  initialDrafts: Draft[];
}

function getCurrentPublishJobs(listing: NonNullable<Draft["listings"]>[number]) {
  const jobs = listing.publishJobs ?? [];
  if (listing.status === "ACTIVE") return [];
  if (listing.activePublishAttemptId) {
    return jobs.filter((job) => job.publishAttemptId === listing.activePublishAttemptId);
  }

  const latestAttemptId = [...jobs].reverse().find((job) => job.publishAttemptId)?.publishAttemptId;
  if (latestAttemptId) {
    return jobs.filter((job) => job.publishAttemptId === latestAttemptId);
  }

  return jobs.length > 0 ? [jobs[jobs.length - 1]] : [];
}

function getDraftPublishDisplayStatus(draft: Draft): {
  key: string;
  subLabel: string;
  complete: boolean;
  running: boolean;
  failed: boolean;
} {
  const listings = draft.listings ?? [];
  if (listings.length === 0) {
    return {
      key: draft.status,
      subLabel:
        draft.status === "PUBLISHED"
          ? "Hoàn thành"
          : `Step ${draft.currentStep}/${STEP_LABELS.length}: ${STEP_LABELS[draft.currentStep - 1]}`,
      complete: draft.status === "PUBLISHED",
      running: false,
      failed: false,
    };
  }

  const allActive = listings.every((listing) => listing.status === "ACTIVE");
  if (allActive) {
    return {
      key: "PUBLISHED",
      subLabel: "Hoàn thành",
      complete: true,
      running: false,
      failed: false,
    };
  }

  const jobs = listings.flatMap(getCurrentPublishJobs);
  const hasRunningJob = jobs.some(isRunnablePublishJob);
  const hasFailed = listings.some((listing) => {
    const currentJobs = getCurrentPublishJobs(listing);
    if (listing.status === "ACTIVE" || hasActivePublishRetry(listing, currentJobs)) return false;
    return ["FAILED", "PARTIAL_FAILURE"].includes(listing.status) ||
      currentJobs.some((job) => job.status === "FAILED");
  });
  const printifyDone = listings.every(
    (listing) =>
      listing.status === "ACTIVE" ||
      getCurrentPublishJobs(listing).some(
        (job) => job.stage === "PRINTIFY" && job.status === "SUCCEEDED",
      ),
  );
  const shopifyJobs = jobs.filter((job) => job.stage === "SHOPIFY");
  const shopifyRunning = shopifyJobs.some((job) =>
    ["PENDING", "RUNNING", "WAITING_EXTERNAL", "RETRY_SCHEDULED"].includes(job.status),
  );
  const shopifyActivelyRunning = shopifyJobs.some((job) => job.status === "RUNNING");
  const scheduledJob = listings
    .flatMap((listing) => getCurrentPublishJobs(listing))
    .find(
      (job) =>
        job.status === "PENDING" &&
        job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON &&
        Boolean(job.nextRetryAt),
    );

  if (hasFailed) {
    return {
      key: "PUBLISH_FAILED",
      subLabel: "Cần kiểm tra",
      complete: false,
      running: false,
      failed: true,
    };
  }

  if (scheduledJob?.nextRetryAt) {
    return {
      key: "SCHEDULED_PUBLISH",
      subLabel: `Lúc ${formatQuotaTime(String(scheduledJob.nextRetryAt))}`,
      complete: false,
      running: true,
      failed: false,
    };
  }

  if (printifyDone && shopifyRunning) {
    return {
      key: shopifyActivelyRunning ? "SYNCING_SHOPIFY" : "QUEUED_SHOPIFY",
      subLabel: `Printify ✓ · Shopify ${listings.filter((listing) => listing.status === "ACTIVE").length}/${listings.length}`,
      complete: false,
      running: true,
      failed: false,
    };
  }

  if (hasRunningJob || listings.some((listing) => listing.status === "PUBLISHING")) {
    return {
      key: "PUBLISHING",
      subLabel: "Đang xử lý",
      complete: false,
      running: true,
      failed: false,
    };
  }

  return {
    key: draft.status,
    subLabel: `Step ${draft.currentStep}/${STEP_LABELS.length}: ${STEP_LABELS[draft.currentStep - 1]}`,
    complete: draft.status === "PUBLISHED",
    running: false,
    failed: false,
  };
}

function getDraftStoreLabel(draft: Draft): string | null {
  const store = draft.store;
  if (!store) return null;

  return store.name || store.printifyShopTitle || store.shopifyDomain || null;
}

const DRAFTS_PAGE_SIZE = 20;

export default function WizardListClient({ initialDrafts }: Props) {
  const router = useRouter();
  const [drafts, setDrafts] = useState<Draft[]>(initialDrafts);
  const [creating, setCreating] = useState(false);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);

  const totalPages = Math.max(1, Math.ceil(drafts.length / DRAFTS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleDrafts = drafts.slice(
    (safePage - 1) * DRAFTS_PAGE_SIZE,
    safePage * DRAFTS_PAGE_SIZE,
  );

  async function fetchDrafts() {
    try {
      const res = await fetch("/api/wizard/drafts", { cache: "no-store" });
      const data = await res.json();
      if (res.ok) setDrafts(data.drafts);
    } catch {
      // ignore
    }
  }

  async function handleCreate() {
    setCreating(true);
    try {
      const res = await fetch("/api/wizard/drafts", { method: "POST" });
      const draft = await res.json();
      if (res.ok) {
        router.push(`/wizard/${draft.id}/step-1`);
      }
    } catch {
      // ignore
    } finally {
      setCreating(false);
    }
  }

  async function handleDelete(draft: Draft) {
    if (deletingIds.has(draft.id)) return;
    const access = getWizardAccessState({ draftStatus: draft.status, listings: draft.listings });
    if (!access.canHardDelete && !access.canArchive) return;
    const message = access.canArchive
      ? "Ẩn wizard đã publish? Listing và lịch sử tracking vẫn được giữ lại."
      : "Xóa draft này? Mockup và dữ liệu draft sẽ bị xóa.";
    if (!confirm(message)) return;
    setDeletingIds((prev) => new Set(prev).add(draft.id));
    try {
      const res = await fetch(`/api/wizard/drafts/${draft.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        window.alert(data.error ?? "Không thể xóa wizard");
        return;
      }
      // Remove immediately from UI without requiring F5 or waiting for full refetch
      setDrafts((prev) => prev.filter((item) => item.id !== draft.id));
      void fetchDrafts();
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(draft.id);
        return next;
      });
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between" style={{ marginBottom: 24 }}>
        <div>
          <h1 className="page-title">Wizard</h1>
          <p className="page-subtitle">Tạo listing sản phẩm POD</p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleCreate}
          disabled={creating}
        >
          {creating ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
          Tạo mới
        </button>
      </div>

      {drafts.length === 0 && (
        <div className="card" style={{ padding: 64, textAlign: "center" }}>
          <div
            style={{
              width: 72, height: 72, borderRadius: "50%",
              backgroundColor: "var(--bg-tertiary)",
              display: "flex", alignItems: "center", justifyContent: "center",
              margin: "0 auto 16px",
            }}
          >
            <Wand2 size={32} style={{ opacity: 0.3 }} />
          </div>
          <h3 style={{ fontWeight: 700, margin: "0 0 8px" }}>Chưa có draft nào</h3>
          <p style={{ opacity: 0.5, fontSize: "0.875rem", margin: "0 0 24px" }}>
            Tạo draft đầu tiên để bắt đầu quy trình Wizard
          </p>
          <button type="button" className="btn btn-primary" onClick={handleCreate} disabled={creating}>
            <Plus size={16} /> Tạo mới
          </button>
        </div>
      )}

      {drafts.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {visibleDrafts.map((d) => {
            const displayStatus = getDraftPublishDisplayStatus(d);
            const access = getWizardAccessState({ draftStatus: d.status, listings: d.listings });
            const statusInfo = STATUS_LABELS[displayStatus.key] || STATUS_LABELS.DRAFT;
            const isPublished = displayStatus.complete;
            const isRunning = displayStatus.running;
            const isFailed = displayStatus.failed;
            const storeLabel = getDraftStoreLabel(d);
            return (
              <div
                key={d.id}
                className="card"
                style={{
                  padding: "16px 20px",
                  display: "flex", alignItems: "center", justifyContent: "space-between",
                  cursor: "pointer",
                  transition: "transform 0.15s, box-shadow 0.15s",
                  borderLeft: isPublished
                    ? `3px solid ${statusInfo.color}`
                    : isFailed
                      ? "3px solid #dc2626"
                      : isRunning
                        ? `3px solid ${statusInfo.color}`
                        : "3px solid transparent",
                }}
                onClick={() => router.push(`/wizard/${d.id}/step-${access.onlyStep5 ? 5 : d.currentStep}`)}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLElement).style.transform = "translateX(2px)";
                  (e.currentTarget as HTMLElement).style.boxShadow = "0 2px 12px rgba(0,0,0,0.1)";
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLElement).style.transform = "";
                  (e.currentTarget as HTMLElement).style.boxShadow = "";
                }}
              >
                <div className="flex items-center gap-4">
                  <div
                    style={{
                      width: 40, height: 40, borderRadius: "var(--radius-sm)",
                      backgroundColor: isPublished
                        ? statusInfo.bg
                        : isFailed
                          ? "rgba(220,38,38,0.1)"
                          : isRunning
                            ? statusInfo.bg
                            : "var(--bg-tertiary)",
                      display: "flex", alignItems: "center", justifyContent: "center",
                    }}
                  >
                    {isPublished ? (
                      <CheckCircle2 size={18} style={{ color: statusInfo.color }} />
                    ) : isFailed ? (
                      <AlertCircle size={18} style={{ color: "#dc2626" }} />
                    ) : isRunning ? (
                      <Clock3 size={18} style={{ color: statusInfo.color }} />
                    ) : (
                      <Wand2 size={18} style={{ opacity: 0.4 }} />
                    )}
                  </div>
                  <div>
                    <p style={{ fontWeight: 600, fontSize: "0.9rem", margin: 0 }}>
                      Draft #{d.id.slice(-6)}
                    </p>
                    <div
                      className="flex items-center gap-2"
                      style={{
                        fontSize: "0.75rem",
                        marginTop: 4,
                        flexWrap: "wrap",
                        rowGap: 4,
                      }}
                    >
                      <span style={{ opacity: 0.5, whiteSpace: "nowrap" }}>
                        {displayStatus.subLabel}
                      </span>
                      <span
                        title={displayStatus.key === "QUEUED_SHOPIFY"
                          ? "Printify đã publish. Hệ thống sẽ tự động đồng bộ Shopify."
                          : undefined}
                        style={{
                          color: statusInfo.color,
                          backgroundColor: statusInfo.bg,
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 99,
                          fontSize: "0.7rem",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {statusInfo.label}
                      </span>
                      <span
                        suppressHydrationWarning
                        style={{
                          opacity: 0.4,
                          whiteSpace: "nowrap",
                          paddingLeft: 8,
                          borderLeft: "1px solid var(--border-default)",
                        }}
                      >
                        {new Date(d.updatedAt).toLocaleDateString("vi-VN", {
                          timeZone: "Asia/Ho_Chi_Minh",
                        })}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  {storeLabel && (
                    <span
                      title={storeLabel}
                      style={{
                        color: "var(--text-secondary)",
                        backgroundColor: "var(--bg-secondary)",
                        border: "1px solid var(--border-default)",
                        fontWeight: 700,
                        padding: "4px 10px",
                        borderRadius: 999,
                        fontSize: "0.76rem",
                        maxWidth: 220,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {storeLabel}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); handleDelete(d); }}
                    disabled={deletingIds.has(d.id) || (!access.canHardDelete && !access.canArchive)}
                    style={{
                      background: "none", border: "none",
                      cursor: !deletingIds.has(d.id) && (access.canHardDelete || access.canArchive) ? "pointer" : "not-allowed",
                      padding: 6, color: "var(--color-danger)",
                      opacity: !deletingIds.has(d.id) && (access.canHardDelete || access.canArchive) ? 0.5 : 0.2,
                    }}
                    title={access.canArchive ? "Ẩn wizard, giữ tracking" : access.canHardDelete ? "Xóa draft" : "Đang publish; chưa thể xóa"}
                  >
                    {deletingIds.has(d.id) ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                  </button>
                  {isPublished
                    ? <Pencil size={14} style={{ opacity: 0.45, color: "#3b82f6" }} />
                    : <ChevronRight size={16} style={{ opacity: 0.3 }} />
                  }
                </div>
              </div>
            );
          })}
          {totalPages > 1 && (
            <div
              className="flex items-center justify-between"
              style={{ marginTop: 8, fontSize: "0.85rem" }}
            >
              <span style={{ opacity: 0.6 }}>
                Hiển thị {(safePage - 1) * DRAFTS_PAGE_SIZE + 1}–
                {Math.min(safePage * DRAFTS_PAGE_SIZE, drafts.length)} / {drafts.length} bản nháp
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "6px 12px", fontSize: "0.8rem" }}
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  ← Trang trước
                </button>
                <span style={{ fontWeight: 600 }}>
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "6px 12px", fontSize: "0.8rem" }}
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Trang sau →
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

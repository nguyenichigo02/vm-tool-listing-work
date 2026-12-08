"use client";

import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  ExternalLink,
  ImageOff,
  Loader2,
  Play,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { getActiveDraftDesignId, getLatestJobByDraftDesignId } from "@/lib/mockup/multi-design";
import { isRealPrintifyMockupMedia } from "@/lib/mockup/real-printify-media";
import { viewLabel } from "@/lib/placement/views";
import {
  mergeDraftAndTemplatePriceMaps,
  normalizePriceBySizeDefault,
  resolveBaseTemplatePrice,
  resolvePriceForSize,
} from "@/lib/pricing/template-pricing";
import { needsShopifySyncAttention, progressObject } from "@/lib/publish/manual-republish-policy";
import { getPublishPhaseLabel } from "@/lib/publish/phases";
import {
  formatQuotaTime,
  VARIANT_QUOTA_SCHEDULED_REASON,
  type VariantQuotaView,
} from "@/lib/publish/shopify-variant-quota";
import { publishJobErrorMessage } from "@/lib/wizard/publish-job-error";
import { hasActivePublishRetry, isRunnablePublishJob } from "@/lib/wizard/publish-retry-state";
import {
  formatContentChecklistLabel,
  formatListingSummaryLabel,
  getIndependentDraftDesigns,
  getPairedDraftDesignIds,
} from "@/lib/wizard/publish-units";
import { useWizardStore } from "@/lib/wizard/use-wizard-store";
import { ArchivedWizardSummary } from "./archived-wizard-summary";
import { VariantQuotaNotice } from "./variant-quota-notice";

interface AiContent {
  title: string;
  description: string;
  tags: string[];
  altText: string;
}

interface SizeOption {
  size: string;
  costCents: number;
  costDeltaCents: number;
}

interface Checklist {
  mockupsMatchColors: boolean;
  contentComplete: boolean;
  placementValid: boolean;
  mockupsNotStale: boolean;
  colorGroupsBalanced?: boolean;
  variantCount: number | null;
  variantLimit: number;
  variantExcessCount: number;
  variantLimitValid: boolean;
  variantLimitCheckAvailable: boolean;
  variantLimitCacheFresh?: boolean;
  readyToPublish: boolean;
}

interface MockupImage {
  id: string;
  printifyMockupId?: string;
  colorName: string;
  viewPosition: string;
  sourceUrl: string;
  compositeUrl: string | null;
  thumbnailPath?: string | null;
  compositeStatus: string;
  included: boolean;
  isDefault?: boolean;
  cameraLabel?: string | null;
  mockupType?: string | null;
  sortOrder?: number;
}

interface MockupJob {
  id: string;
  draftDesignId?: string | null;
  designId?: string | null;
  status: string;
  totalImages?: number;
  completedImages?: number;
  failedImages?: number;
  images?: MockupImage[];
}

interface DraftDesignEntry {
  id: string;
  designId: string;
  sortOrder: number;
  enabledColorIds?: string[];
  aiContent?: unknown | null;
  design?: {
    id: string;
    name?: string | null;
    previewPath?: string | null;
    assetRetentionState?: string;
  } | null;
  jobs?: MockupJob[];
}

interface StoreColor {
  id: string;
  name: string;
  hex: string;
}

interface PublishLog {
  stage: string;
  message: string;
  status: "pending" | "success" | "error";
}

interface PublishDesignState {
  listingId: string | null;
  status: "IDLE" | "PUBLISHING" | "SUCCESS" | "ERROR";
  logs: PublishLog[];
  alreadyPublished?: boolean;
  retrying?: boolean;
  waitingExternal?: boolean;
  syncNeedsAttention?: boolean;
  scheduledFor?: string | null;
}

function hasPublishedPrintify(state: PublishDesignState): boolean {
  return (
    state.status === "SUCCESS" ||
    compactPublishLogs(state).some((log) => log.stage === "PRINTIFY" && log.status === "success")
  );
}

function publishDisplayLabel(state: PublishDesignState): string {
  if (state.status === "SUCCESS") return "Hoàn tất";
  if (state.status === "ERROR" || state.syncNeedsAttention) return "Cần xử lý";
  if (state.status === "PUBLISHING") {
    return hasPublishedPrintify(state) ? "Chờ đồng bộ Shopify" : "Đang publish Printify";
  }
  return "Chưa publish";
}

interface PublishResponseEntry {
  listingId: string;
  designPairId?: string | null;
  draftDesignId: string | null;
  designId: string;
  designName: string;
  status: string;
  alreadyPublished: boolean;
}

interface PersistedPublishJob {
  stage: string;
  status: string;
  publishAttemptId?: string | null;
  phase?: string | null;
  progressMessage?: string | null;
  progressData?: unknown;
  nextRetryAt?: string | null;
  reasonCode?: string | null;
  lastErrorCode?: string | null;
  lastError?: string | null;
}

interface PersistedPublishListing {
  id: string;
  status: string;
  activePublishAttemptId?: string | null;
  wizardDraftDesignId?: string | null;
  wizardDraftDesignPairId?: string | null;
  designId?: string | null;
  publishJobs?: PersistedPublishJob[];
}

interface PublishDisplayEntry {
  id: string;
  publishKey: string;
  title: string;
  publish: PublishDesignState;
}

function formatPriceDisplay(raw: string): string {
  const n = parseFloat(raw);
  if (Number.isNaN(n)) return raw;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      style={{
        color: "var(--color-wise-green)",
        fontSize: "0.78rem",
        marginLeft: 6,
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        textDecoration: "none",
        opacity: 0.85,
      }}
    >
      {children} <ExternalLink size={10} />
    </a>
  );
}

function renderDescriptionPreview(description: string): ReactNode {
  const normalized = description
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*---+\s*$/gm, "")
    .trim();

  return normalized.split(/\n{2,}/).map((block, blockIndex) => (
    <p
      key={`description-block-${blockIndex}`}
      style={{ margin: blockIndex === 0 ? 0 : "0.75em 0 0" }}
    >
      {block.split("\n").map((line, lineIndex, lines) => (
        <span key={`description-line-${blockIndex}-${lineIndex}`}>
          {line
            .replace(/^\s*\*\s+/, "• ")
            .split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g)
            .map((part) => {
              if (part.startsWith("**") && part.endsWith("**")) {
                return <strong key={`description-bold-${part}`}>{part.slice(2, -2)}</strong>;
              }
              if (part.startsWith("*") && part.endsWith("*")) {
                return <em key={`description-italic-${part}`}>{part.slice(1, -1)}</em>;
              }
              return part;
            })}
          {lineIndex < lines.length - 1 ? <br /> : null}
        </span>
      ))}
    </p>
  ));
}

function toPublicUrl(storagePathOrUrl: string | null | undefined): string | null {
  if (!storagePathOrUrl || storagePathOrUrl.startsWith("mockup://")) {
    return null;
  }

  if (
    storagePathOrUrl.startsWith("/") ||
    storagePathOrUrl.startsWith("http://") ||
    storagePathOrUrl.startsWith("https://") ||
    storagePathOrUrl.startsWith("data:")
  ) {
    return storagePathOrUrl;
  }

  return `/api/files/${storagePathOrUrl.split("/").map(encodeURIComponent).join("/")}`;
}

function normalizeColorName(value: string): string {
  return value.trim().toLowerCase();
}

function isUsableMockupImage(image: MockupImage): boolean {
  const isCustomSource =
    image.sourceUrl?.startsWith("mockup://custom/") ||
    image.sourceUrl?.startsWith("mockup://custom-") ||
    image.sourceUrl?.startsWith("mockup://library/");
  const isPrintifySource = isRealPrintifyMockupMedia(image);
  return image.included && (isCustomSource || isPrintifySource);
}

function defaultPublishState(): PublishDesignState {
  return { listingId: null, status: "IDLE", logs: [] };
}

function compactPublishLogs(state: PublishDesignState): PublishLog[] {
  const latestByStage = new Map<string, PublishLog>();

  for (const log of state.logs) {
    latestByStage.set(log.stage, log);
  }

  const logs = Array.from(latestByStage.values());

  if (state.status === "SUCCESS") {
    const successLogs = logs.filter((log) => log.status === "success");
    return successLogs.length > 0 ? successLogs : logs;
  }

  return logs;
}

function jobToPublishLog(job: PersistedPublishJob): PublishLog | null {
  const stage = job.stage.toUpperCase();
  const status = job.status.toUpperCase();
  const nextRetrySuffix = job.nextRetryAt
    ? ` Hệ thống sẽ thử lại lúc ${new Date(job.nextRetryAt).toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
      })}.`
    : "";

  if (
    status === "PENDING" &&
    job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON &&
    job.nextRetryAt
  ) {
    return {
      stage: "SCHEDULED",
      message: `Đã hẹn publish lúc ${formatQuotaTime(job.nextRetryAt)} (chờ quota Shopify).`,
      status: "pending",
    };
  }

  if (status === "RETRY_SCHEDULED") {
    return {
      stage,
      message:
        stage === "SHOPIFY" && job.phase === "WAITING_EXTERNAL"
          ? `Chờ đồng bộ Shopify.${nextRetrySuffix}`
          : `Đang thử lại.${nextRetrySuffix}`,
      status: "pending",
    };
  }

  if (stage === "PRINTIFY") {
    if (status === "SUCCEEDED") {
      const manual = progressObject(progressObject(job.progressData).manualRepublish);
      const message =
        manual.state === "accepted"
          ? "Đã gửi lại publish trên sản phẩm Printify hiện có"
          : manual.state === "skipped_locked"
            ? "Printify còn đang xử lý sản phẩm. Tiếp tục chờ Shopify."
            : manual.state === "skipped_existing"
              ? "Đã thấy sản phẩm Shopify. Tiếp tục hoàn tất đồng bộ."
              : "Đã publish lên Printify";
      return { stage: "PRINTIFY", message, status: "success" };
    }
    if (status === "FAILED") {
      return {
        stage: "PRINTIFY",
        message: publishJobErrorMessage(job, "Publish lên Printify bị lỗi"),
        status: "error",
      };
    }
    return { stage: "PRINTIFY", message: "Đang publish lên Printify...", status: "pending" };
  }

  if (stage === "SHOPIFY") {
    if (status === "SUCCEEDED") {
      return { stage: "SHOPIFY", message: "Đã publish lên Shopify", status: "success" };
    }
    if (status === "FAILED") {
      return {
        stage: "SHOPIFY",
        message: job.lastError || "Publish lên Shopify bị lỗi",
        status: "error",
      };
    }
    if (status === "WAITING_EXTERNAL" || job.phase === "WAITING_EXTERNAL") {
      return {
        stage: "WAITING_EXTERNAL",
        message: needsShopifySyncAttention(job)
          ? `Đồng bộ Shopify đã chờ hơn 30 phút. Bạn có thể bấm Retry; hệ thống vẫn tiếp tục kiểm tra sản phẩm.`
          : `Chờ đồng bộ Shopify.${nextRetrySuffix} Bạn có thể rời trang, hệ thống sẽ tiếp tục đồng bộ tự động.`,
        status: "pending",
      };
    }
    if (job.progressMessage) {
      const phaseMessage = getPublishPhaseLabel(job.phase) ?? job.progressMessage;
      return {
        stage: job.phase || "SHOPIFY",
        message: phaseMessage,
        status: "pending",
      };
    }
    return { stage: "SHOPIFY", message: "Đang publish lên Shopify...", status: "pending" };
  }

  return null;
}

function isTerminalPublishListingStatus(status: string): boolean {
  return ["ACTIVE", "FAILED", "PARTIAL_FAILURE"].includes(status);
}

function attemptKeyForJob(job: PersistedPublishJob, index: number): string {
  return job.publishAttemptId ?? `legacy-${index}`;
}

function getLatestAttemptJobs(jobs: PersistedPublishJob[]): PersistedPublishJob[] {
  if (jobs.length === 0) return [];

  const latestAttemptKey = attemptKeyForJob(jobs[jobs.length - 1], jobs.length - 1);
  return jobs.filter((job, index) => attemptKeyForJob(job, index) === latestAttemptKey);
}

function getLatestSucceededAttemptJobs(jobs: PersistedPublishJob[]): PersistedPublishJob[] | null {
  const jobsByAttempt = new Map<string, PersistedPublishJob[]>();

  jobs.forEach((job, index) => {
    const key = attemptKeyForJob(job, index);
    jobsByAttempt.set(key, [...(jobsByAttempt.get(key) ?? []), job]);
  });

  const latestAttemptKeys = [...jobsByAttempt.keys()].reverse();
  for (const attemptKey of latestAttemptKeys) {
    const attemptJobs = jobsByAttempt.get(attemptKey) ?? [];
    const statusByStage = new Map(
      attemptJobs.map((job) => [job.stage.toUpperCase(), job.status.toUpperCase()]),
    );

    if (
      statusByStage.get("SHOPIFY") === "SUCCEEDED" &&
      statusByStage.get("PRINTIFY") === "SUCCEEDED"
    ) {
      return attemptJobs;
    }
  }

  return null;
}

function selectPublishJobsForDisplay(listing: PersistedPublishListing): PersistedPublishJob[] {
  const allJobs = listing.publishJobs ?? [];
  if (allJobs.length === 0) return [];

  if (listing.status === "ACTIVE") {
    return getLatestSucceededAttemptJobs(allJobs) ?? [];
  }

  const activeAttemptJobs = listing.activePublishAttemptId
    ? allJobs.filter((job) => job.publishAttemptId === listing.activePublishAttemptId)
    : [];

  if (activeAttemptJobs.length > 0) {
    return activeAttemptJobs;
  }

  return getLatestAttemptJobs(allJobs);
}

function publishStateFromPersistedListing(listing: PersistedPublishListing): PublishDesignState {
  const jobs = selectPublishJobsForDisplay(listing);
  const isTerminalListing = isTerminalPublishListingStatus(listing.status);
  const hasRunningJob = jobs.some(isRunnablePublishJob);
  const isWaitingExternal = jobs.some(
    (job) =>
      job.stage.toUpperCase() === "SHOPIFY" &&
      (job.status.toUpperCase() === "WAITING_EXTERNAL" || job.phase === "WAITING_EXTERNAL"),
  );
  const syncNeedsAttention = jobs.some((job) => needsShopifySyncAttention(job));
  const hasFailedJob = jobs.some((job) => job.status === "FAILED");
  const scheduledJob = jobs.find(
    (job) =>
      job.status === "PENDING" &&
      job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON &&
      Boolean(job.nextRetryAt),
  );
  const hasActiveRetry = hasActivePublishRetry(listing, jobs);
  const logs = jobs.map(jobToPublishLog).filter((log): log is PublishLog => Boolean(log));

  if (listing.status === "ACTIVE") {
    const successLogs = logs.filter((log) => log.status === "success");
    return {
      listingId: listing.id,
      status: "SUCCESS",
      alreadyPublished: true,
      waitingExternal: isWaitingExternal,
      logs:
        successLogs.length > 0
          ? successLogs
          : [{ stage: "DONE", message: "Publish hoàn tất!", status: "success" }],
    };
  }

  if (hasActiveRetry) {
    const hasScheduledRetryLog = jobs.some((job) => job.status === "RETRY_SCHEDULED");
    return {
      listingId: listing.id,
      status: "PUBLISHING",
      syncNeedsAttention,
      alreadyPublished: true,
      retrying: true,
      scheduledFor: scheduledJob?.nextRetryAt ?? null,
      logs: hasScheduledRetryLog
        ? logs
        : [
            ...logs,
            {
              stage: "RETRY",
              message: "Hệ thống đang tự thử lại...",
              status: "pending",
            },
          ],
    };
  }

  if (!isTerminalListing && (hasRunningJob || listing.status === "PUBLISHING")) {
    return {
      listingId: listing.id,
      status: "PUBLISHING",
      syncNeedsAttention,
      alreadyPublished: true,
      scheduledFor: scheduledJob?.nextRetryAt ?? null,
      logs:
        logs.length > 0 ? logs : [{ stage: "INIT", message: "Đang publish...", status: "pending" }],
    };
  }

  if (hasFailedJob || listing.status === "FAILED" || listing.status === "PARTIAL_FAILURE") {
    const failedJob = jobs.find((job) => job.status === "FAILED");
    return {
      listingId: listing.id,
      status: "ERROR",
      alreadyPublished: true,
      logs:
        logs.length > 0
          ? logs
          : [
              {
                stage: "ERROR",
                message: failedJob?.lastError || "Publish trước đó bị lỗi.",
                status: "error",
              },
            ],
    };
  }

  return {
    listingId: listing.id,
    status: "IDLE",
    alreadyPublished: true,
    logs: [],
  };
}

function initialLogsFromPublishResponse(listing: PublishResponseEntry): PublishLog[] {
  if (listing.status === "ACTIVE") {
    return [{ stage: "DONE", message: "Publish hoàn tất!", status: "success" }];
  }

  if (listing.status === "PARTIAL_FAILURE" || listing.status === "FAILED") {
    return [{ stage: "ERROR", message: "Publish trước đó bị lỗi.", status: "error" }];
  }

  if (listing.status === "PUBLISHING") {
    return [{ stage: "INIT", message: "Đang publish...", status: "pending" }];
  }

  if (listing.alreadyPublished) {
    return [{ stage: "DONE", message: "Listing đã tồn tại.", status: "success" }];
  }

  return [{ stage: "INIT", message: "Đang publish...", status: "pending" }];
}

export default function Step5ReviewPage() {
  const { draftId } = useParams<{ draftId: string }>();
  const draft = useWizardStore((state) => state.draft);
  if (!draft || draft.id !== draftId) return <p>Đang tải wizard…</p>;
  if (draft.assetRetentionState === "PURGING")
    return <p>Đang lưu lịch sử và dọn ảnh cũ của wizard. Vui lòng tải lại sau.</p>;
  if (draft.assetRetentionState === "PURGED") {
    return draft.retentionSnapshot ? (
      <ArchivedWizardSummary snapshot={draft.retentionSnapshot} />
    ) : (
      <p>Lịch sử wizard chưa có thumbnail.</p>
    );
  }
  return <ActiveStep5ReviewPage />;
}

function ActiveStep5ReviewPage() {
  const { draftId } = useParams<{ draftId: string }>();
  const router = useRouter();
  const { draft, checklist: storeChecklist, loadDraft } = useWizardStore();

  // Derive loading from zustand — layout already loads the draft
  const loading = !draft || draft.id !== draftId;
  const [price, setPrice] = useState("24.99");
  const basePriceInputId = useId();
  const [sizes, setSizes] = useState<SizeOption[]>([]);
  // Use checklist from zustand store (loaded by layout's loadDraft)
  const localChecklist = (storeChecklist as Checklist | null) ?? null;
  const [activeDesignId, setActiveDesignId] = useState<string | null>(null);
  const [carouselIdx, setCarouselIdx] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [retryingBatch, setRetryingBatch] = useState(false);
  const retryingBatchRef = useRef(false);
  const [publishStateByDesignId, setPublishStateByDesignId] = useState<
    Record<string, PublishDesignState>
  >({});
  const publishStateByDesignIdRef = useRef(publishStateByDesignId);
  const [variantQuota, setVariantQuota] = useState<VariantQuotaView | null>(null);

  // Per-size price override state
  const [priceBySizeOverride, setPriceBySizeOverride] = useState<Record<string, string>>({});
  const [savedPriceOverride, setSavedPriceOverride] = useState<Record<string, number> | null>(null);
  const [priceOverrideDirty, setPriceOverrideDirty] = useState(false);
  const [savingPriceOverride, setSavingPriceOverride] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const listingIdToDesignIdRef = useRef<Map<string, string>>(new Map());
  const autoTriggeredMockupsRef = useRef<string | null>(null);
  const [autoPublishArmed, setAutoPublishArmed] = useState(false);
  const autoPublishFiredRef = useRef(false);
  const autoPublishPausedByQuotaRef = useRef(false);
  const [nextAutoPublishDraftIds, setNextAutoPublishDraftIds] = useState<string[]>([]);
  const autoAdvanceFiredRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    autoPublishFiredRef.current = false;
    autoPublishPausedByQuotaRef.current = false;
    autoAdvanceFiredRef.current = false;
    if (sp.get("autoPublish") === "1") {
      setAutoPublishArmed(true);
      const rawNext = sp.get("nextDraftIds") ?? "";
      const parsedNext = rawNext
        .split(",")
        .map((s) => s.trim())
        .filter((id) => Boolean(id) && id !== draftId);
      setNextAutoPublishDraftIds(parsedNext);
    } else {
      setAutoPublishArmed(false);
      setNextAutoPublishDraftIds([]);
    }
  }, [draftId]);

  useEffect(() => {
    publishStateByDesignIdRef.current = publishStateByDesignId;
  }, [publishStateByDesignId]);

  useEffect(() => {
    setVariantQuota(draft?.variantQuota ?? null);
  }, [draft?.variantQuota]);

  const designPairs = useMemo(() => {
    return (draft?.designPairs ?? []) as Array<{
      id: string;
      baseName: string;
      lightDraftDesignId: string;
      darkDraftDesignId: string;
      enabledColorIds?: string[];
      lightDesign?: any;
      darkDesign?: any;
      aiContent?: any;
    }>;
  }, [draft?.designPairs]);

  const persistedPublishListings = useMemo(
    () => (draft as { listings?: PersistedPublishListing[] } | null)?.listings ?? [],
    [draft],
  );

  const hasPairs = designPairs.length > 0;
  const storeColors = (draft?.store?.colors ?? []) as StoreColor[];
  const selectedColorIds = new Set(draft?.enabledColorIds ?? []);
  const colors = storeColors.filter((color) => selectedColorIds.has(color.id));
  const colorHexLookup = useMemo(
    () => new Map(colors.map((color) => [color.name.toLowerCase(), color.hex])),
    [colors],
  );

  const selectedDraftDesigns = useMemo<DraftDesignEntry[]>(() => {
    const childRows = (draft?.draftDesigns ?? []) as DraftDesignEntry[];
    if (childRows.length > 0) {
      return [...childRows].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    }

    if (!draft?.designId) return [];

    return [
      {
        id: draft.designId,
        designId: draft.designId,
        sortOrder: 0,
        design: draft.design
          ? {
              id: draft.design.id ?? draft.designId,
              name: draft.design.name ?? "Design",
              previewPath:
                draft.design.assetRetentionState === "RETAINED"
                  ? (draft.design.previewPath ?? null)
                  : null,
            }
          : { id: draft.designId, name: "Design", previewPath: null },
        jobs: (draft.mockupJobs ?? []) as MockupJob[],
      },
    ];
  }, [draft?.design, draft?.designId, draft?.draftDesigns, draft?.mockupJobs]);

  const pairedDraftDesignIds = useMemo(() => getPairedDraftDesignIds(designPairs), [designPairs]);

  const independentDesigns = useMemo(
    () => getIndependentDraftDesigns(selectedDraftDesigns, designPairs),
    [selectedDraftDesigns, designPairs],
  );

  const independentCount = independentDesigns.length;

  const selectedDesignJobs = useMemo(() => {
    return selectedDraftDesigns.flatMap((entry) =>
      (entry.jobs ?? []).map((job) => ({
        ...job,
        draftDesignId: job.draftDesignId ?? entry.id,
        designId: job.designId ?? entry.designId,
      })),
    );
  }, [selectedDraftDesigns]);

  const latestMockupJobByDesign = useMemo(
    () => getLatestJobByDraftDesignId(selectedDesignJobs),
    [selectedDesignJobs],
  );

  const selectedDraftDesignIds = useMemo(
    () => selectedDraftDesigns.map((entry) => entry.id),
    [selectedDraftDesigns],
  );

  // Draft + checklist are loaded by layout's loadDraft → no re-fetch needed here.
  // Sync checklist to zustand if present.
  // (Removed: independent fetch(drafts/${id}) that caused 3× duplicate calls)

  // Checklist is already in zustand store from layout loadDraft — no sync needed.

  useEffect(() => {
    setActiveDesignId((current) => getActiveDraftDesignId(selectedDraftDesignIds, current));
  }, [selectedDraftDesignIds]);

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  const hasPendingMockupJobs = useMemo(
    () =>
      selectedDesignJobs.some((job) => {
        const status = String(job.status).toUpperCase();
        return status === "PENDING" || status === "RUNNING" || status === "PROCESSING";
      }),
    [selectedDesignJobs],
  );

  // Auto-trigger batch mockup generation directly from Step 5 if draft has 0 mockup jobs yet
  useEffect(() => {
    if (
      !draftId ||
      loading ||
      !draft ||
      draft.assetRetentionState !== "RETAINED" ||
      selectedDraftDesigns.length === 0 ||
      selectedDesignJobs.length > 0 ||
      autoTriggeredMockupsRef.current === draftId
    ) {
      return;
    }

    autoTriggeredMockupsRef.current = draftId;
    let cancelled = false;
    void fetch("/api/mockup-jobs/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draftId, mode: "auto" }),
    })
      .then((res) => {
        if (!cancelled && res.ok) {
          void loadDraft(draftId, "sizes,quota");
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [
    draftId,
    loading,
    draft,
    selectedDraftDesigns.length,
    selectedDesignJobs.length,
    loadDraft,
  ]);

  // Poll draft while mockup jobs are rendering so Step 5 updates live without bouncing back to Step 3
  useEffect(() => {
    if (!draftId || loading || !hasPendingMockupJobs) return;

    const timer = setInterval(() => {
      void loadDraft(draftId, "sizes,quota");
    }, 2000);

    return () => {
      clearInterval(timer);
    };
  }, [draftId, loading, hasPendingMockupJobs, loadDraft]);

  // Stable scalar deps to avoid cascade re-fetches when draft object reference changes.
  const stableStoreId = draft?.storeId ?? null;
  const stableTemplateId = draft?.templateId ?? null;
  const templatePricingSource =
    draft?.template ??
    draft?.store?.template ??
    draft?.store?.templates?.find((template) => template.isDefault) ??
    null;
  const templateBasePriceUsd = templatePricingSource?.basePriceUsd ?? null;
  const templatePriceBySizeDefault = templatePricingSource?.priceBySizeDefault ?? null;
  const storeDefaultPriceUsd = draft?.store?.defaultPriceUsd ?? null;

  // Try to use bundled data from ?expand=sizes (set by layout for step-5)
  const { expandedSizes } = useWizardStore();

  useEffect(() => {
    if (!stableStoreId || !draftId || loading) return;

    setPrice(
      resolveBaseTemplatePrice({
        templateBasePriceUsd,
        storeDefaultPriceUsd,
      }).toFixed(2),
    );
  }, [draftId, stableStoreId, templateBasePriceUsd, storeDefaultPriceUsd, loading]);

  useEffect(() => {
    if (!stableStoreId || !draftId || loading) return;

    // If sizes were bundled by layout, use them directly — no API call needed
    if (expandedSizes && expandedSizes.length > 0) {
      setSizes(expandedSizes as SizeOption[]);
      return;
    }

    // Fallback: fetch sizes separately
    const controller = new AbortController();
    fetch(`/api/stores/${stableStoreId}/sizes`, { signal: controller.signal })
      .then((r) => r.json())
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.sizes) setSizes(data.sizes);
      })
      .catch(() => {});

    return () => controller.abort();
  }, [draftId, stableStoreId, stableTemplateId, expandedSizes, loading]);

  // Initialize per-size price override from draft (only when draft is loaded)
  const stablePriceBySizeOverride = draft?.priceBySizeOverride as Record<string, number> | null;
  const effectivePriceBySizeDefault = useMemo(
    () =>
      mergeDraftAndTemplatePriceMaps({
        draftPriceBySizeOverride: stablePriceBySizeOverride,
        templatePriceBySizeDefault,
      }),
    [stablePriceBySizeOverride, templatePriceBySizeDefault],
  );
  useEffect(() => {
    if (!stablePriceBySizeOverride || Object.keys(stablePriceBySizeOverride).length === 0) {
      setPriceBySizeOverride({});
      setSavedPriceOverride(null);
      setPriceOverrideDirty(false);
      return;
    }
    const asStrings: Record<string, string> = {};
    for (const [k, v] of Object.entries(stablePriceBySizeOverride)) {
      asStrings[k] = v.toFixed(2);
    }
    setPriceBySizeOverride(asStrings);
    setSavedPriceOverride(stablePriceBySizeOverride);
  }, [stablePriceBySizeOverride]);

  const activeDesign = useMemo(() => {
    return (
      (activeDesignId ? selectedDraftDesigns.find((entry) => entry.id === activeDesignId) : null) ??
      selectedDraftDesigns[0] ??
      null
    );
  }, [activeDesignId, selectedDraftDesigns]);

  const activePair = useMemo(() => {
    if (!activeDesign) return null;
    return (
      designPairs.find(
        (pair) =>
          pair.lightDraftDesignId === activeDesign.id || pair.darkDraftDesignId === activeDesign.id,
      ) ?? null
    );
  }, [activeDesign, designPairs]);

  const activeIndependentDesign = useMemo(() => {
    if (!activeDesign || pairedDraftDesignIds.has(activeDesign.id)) return null;
    return independentDesigns.find((draftDesign) => draftDesign.id === activeDesign.id) ?? null;
  }, [activeDesign, independentDesigns, pairedDraftDesignIds]);
  const activeColorIds = new Set(
    activePair?.enabledColorIds ??
      activeIndependentDesign?.enabledColorIds ??
      draft?.enabledColorIds ??
      [],
  );
  const activeColors = storeColors.filter((color) => activeColorIds.has(color.id));

  const aiContent = useMemo(() => {
    if (activePair) return (activePair.aiContent as AiContent | null) || null;
    if (activeIndependentDesign) {
      return (activeIndependentDesign?.aiContent as AiContent | null) || null;
    }
    return null;
  }, [activePair, activeIndependentDesign]);

  const activeMockupJob = useMemo(() => {
    if (!activeDesign) return null;
    return latestMockupJobByDesign.get(activeDesign.id) ?? null;
  }, [activeDesign, latestMockupJobByDesign]);

  const activeMockups = useMemo(() => {
    return (activeMockupJob?.images ?? []).filter((image) => {
      if (!isUsableMockupImage(image)) return false;
      return colorHexLookup.has(normalizeColorName(image.colorName));
    });
  }, [activeMockupJob, colorHexLookup]);

  useEffect(() => {
    if (carouselIdx >= activeMockups.length) {
      setCarouselIdx(0);
    }
  }, [activeMockups.length, carouselIdx]);

  const activeMockup = activeMockups[carouselIdx] ?? null;
  const activeMockupUrl = activeMockup
    ? toPublicUrl(activeMockup.thumbnailPath || activeMockup.compositeUrl)
    : null;
  const activeMockupColorHex = activeMockup
    ? (colorHexLookup.get(normalizeColorName(activeMockup.colorName)) ?? "var(--bg-tertiary)")
    : "var(--bg-tertiary)";

  const designPublishEntries = useMemo(() => {
    const pairEntries = designPairs.map((pair) => ({
      id: pair.id,
      publishKey: pair.id,
      title: pair.baseName,
      publish: publishStateByDesignId[pair.id] ?? defaultPublishState(),
    }));

    const independentEntries = independentDesigns.map((entry) => ({
      id: entry.id,
      publishKey: entry.id,
      title: entry.design?.name ?? `Design ${entry.sortOrder + 1}`,
      publish: publishStateByDesignId[entry.id] ?? defaultPublishState(),
    }));

    return [...pairEntries, ...independentEntries] satisfies PublishDisplayEntry[];
  }, [publishStateByDesignId, selectedDraftDesigns, designPairs]);

  function hydratePublishStateFromListings(listings: PersistedPublishListing[]): boolean {
    if (listings.length === 0) return false;
    const nextMapping = new Map<string, string>();
    const nextState: Record<string, PublishDesignState> = {};

    for (const listing of listings) {
      const designKey =
        listing.wizardDraftDesignPairId ?? listing.wizardDraftDesignId ?? listing.designId;
      if (!designKey) continue;

      nextMapping.set(listing.id, designKey);
      nextState[designKey] = publishStateFromPersistedListing(listing);
    }

    if (Object.keys(nextState).length === 0) return false;

    listingIdToDesignIdRef.current = nextMapping;
    setPublishStateByDesignId(nextState);
    const hasPublishing = Object.values(nextState).some((state) => state.status === "PUBLISHING");
    setPublishing(hasPublishing);
    return hasPublishing;
  }

  useEffect(() => {
    hydratePublishStateFromListings(persistedPublishListings);
  }, [persistedPublishListings]);

  const overallPublishStatus = useMemo(() => {
    const states = designPublishEntries.map((entry) => entry.publish.status);
    if (states.some((status) => status === "ERROR")) return "ERROR";
    if (states.some((status) => status === "PUBLISHING")) return "PUBLISHING";
    if (states.length > 0 && states.every((status) => status === "SUCCESS")) return "SUCCESS";
    return "IDLE";
  }, [designPublishEntries]);

  useEffect(() => {
    if (!publishing) return;
    const states = designPublishEntries.map((entry) => entry.publish.status);
    if (states.length === 0) return;
    if (states.every((status) => status !== "PUBLISHING" && status !== "IDLE")) {
      setPublishing(false);
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    }
  }, [designPublishEntries, publishing]);

  const selectedTemplateBlueprint =
    draft?.template?.blueprintTitle ?? draft?.store?.template?.blueprintTitle ?? draft?.productType;
  const selectedSizesCount = draft?.enabledSizes?.length ?? 0;
  const summaryListingsCount = designPairs.length + independentCount;
  const selectedMockupColorCount = useMemo(() => {
    const allMockupImages: MockupImage[] = [];
    const activeDesignIds = new Set(
      activePair
        ? [activePair.lightDraftDesignId, activePair.darkDraftDesignId]
        : activeIndependentDesign
          ? [activeIndependentDesign.id]
          : [],
    );
    for (const entry of selectedDraftDesigns) {
      if (!activeDesignIds.has(entry.id)) continue;
      const job = latestMockupJobByDesign.get(entry.id);
      if (job && job.status.toLowerCase() === "completed") {
        for (const img of job.images ?? []) {
          if (isUsableMockupImage(img)) {
            allMockupImages.push(img);
          }
        }
      }
    }
    return activeColors.filter((color) =>
      allMockupImages.some(
        (image) => normalizeColorName(image.colorName) === normalizeColorName(color.name),
      ),
    ).length;
  }, [
    activeColors,
    activePair,
    activeIndependentDesign,
    selectedDraftDesigns,
    latestMockupJobByDesign,
  ]);

  const isLoadingPage = loading || !draft;
  const allListingsPublished = overallPublishStatus === "SUCCESS";
  const hasPublishingListings = publishing || overallPublishStatus === "PUBLISHING";
  const hasRetryingListings = designPublishEntries.some((entry) => entry.publish.retrying);
  const allPrintifyPublished =
    designPublishEntries.length > 0 &&
    designPublishEntries.every((entry) => hasPublishedPrintify(entry.publish));
  const hasPublishErrors = designPublishEntries.some((entry) => entry.publish.status === "ERROR");
  const waitingForShopify = allPrintifyPublished && hasPublishingListings && !hasPublishErrors;
  const scheduledSlot =
    Object.values(publishStateByDesignId).find((state) => state.scheduledFor)?.scheduledFor ?? null;
  const schedulePublishAt =
    variantQuota?.decision === "SCHEDULE" && !hasPublishingListings
      ? variantQuota.scheduledFor
      : null;
  const quotaBlocksPublish = variantQuota?.decision === "TOO_LARGE";
  const completedListingsCount = designPublishEntries.filter(
    (entry) => entry.publish.status === "SUCCESS",
  ).length;
  const overallDisplayLabel =
    hasPublishErrors || designPublishEntries.some((entry) => entry.publish.syncNeedsAttention)
      ? "Cần xử lý"
      : allListingsPublished
        ? "Hoàn tất"
        : waitingForShopify
          ? "Chờ đồng bộ Shopify"
          : hasPublishingListings
            ? "Đang publish Printify"
            : "Chưa publish";
  const canPublish = Boolean(
    localChecklist?.readyToPublish &&
      selectedDraftDesigns.length > 0 &&
      !hasPublishingListings &&
      !allListingsPublished &&
      !quotaBlocksPublish,
  );
  const retryListingIds = Array.from(
    new Set(
      designPublishEntries
        .filter((entry) => entry.publish.status === "ERROR" || entry.publish.syncNeedsAttention)
        .map((entry) => entry.publish.listingId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const canRetryAll = retryListingIds.length > 0;
  const canSubmitPublish = !retryingBatch && (canRetryAll || canPublish);
  const publishButtonLabel = scheduledSlot
    ? `Đã hẹn publish lúc ${formatQuotaTime(scheduledSlot)}`
    : schedulePublishAt
      ? `Hẹn publish lúc ${formatQuotaTime(schedulePublishAt)}`
      : hasPublishingListings
        ? waitingForShopify
          ? "Chờ đồng bộ Shopify"
          : hasRetryingListings
            ? "Đang publish lại..."
            : "Đang publish..."
        : allListingsPublished
          ? `Đã publish ${summaryListingsCount} listings`
          : `Publish ${summaryListingsCount} listings`;

  useEffect(() => {
    if (!draftId || !hasPublishingListings) return;

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const pollPersistedPublishState = async () => {
      try {
        const response = await fetch(`/api/wizard/drafts/${draftId}`, {
          cache: "no-store",
        });
        if (!response.ok || cancelled) return;
        const data = await response.json();
        const stillPublishing = hydratePublishStateFromListings(
          (data as { listings?: PersistedPublishListing[] }).listings ?? [],
        );
        if (!stillPublishing) return;
      } catch {
        // SSE is best-effort; polling retries on the next interval.
      }

      if (!cancelled) {
        const onlyScheduled = Object.values(publishStateByDesignIdRef.current).every(
          (state) => state.status !== "PUBLISHING" || Boolean(state.scheduledFor),
        );
        timeoutId = setTimeout(pollPersistedPublishState, onlyScheduled ? 60_000 : 3000);
      }
    };

    timeoutId = setTimeout(pollPersistedPublishState, 2500);

    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [draftId, hasPublishingListings]);

  function updatePublishStateByListingId(
    listingId: string | null | undefined,
    fallbackDesignKey: string | null,
    updater: (current: PublishDesignState) => PublishDesignState,
  ) {
    const designKey =
      (listingId ? listingIdToDesignIdRef.current.get(listingId) : null) ?? fallbackDesignKey;
    if (!designKey) return;

    setPublishStateByDesignId((current) => {
      const next = { ...current };
      const currentState = current[designKey] ?? defaultPublishState();
      next[designKey] = updater(currentState);
      return next;
    });
  }

  function appendPublishLog(current: PublishDesignState, log: PublishLog): PublishDesignState {
    const nextLogs = [...current.logs];
    const existingIndex = nextLogs.findIndex((item) => item.stage === log.stage);
    if (existingIndex >= 0) {
      nextLogs[existingIndex] = log;
    } else {
      nextLogs.push(log);
    }

    return {
      ...current,
      logs: nextLogs,
    };
  }

  async function handleRetryAll() {
    if (retryingBatchRef.current || retryListingIds.length === 0) return;
    retryingBatchRef.current = true;
    setRetryingBatch(true);
    const failed: string[] = [];
    let accepted = 0;
    try {
      for (const listingId of retryListingIds) {
        try {
          const response = await fetch(`/api/listings/${listingId}/retry-printify`, {
            method: "POST",
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Không thể retry listing");
          accepted += 1;
          updatePublishStateByListingId(listingId, null, (current) => ({
            ...current,
            status: "PUBLISHING",
            retrying: true,
            syncNeedsAttention: false,
            logs: [
              {
                stage: "RETRY",
                message: "Đang kiểm tra Shopify trước khi thử lại...",
                status: "pending",
              },
            ],
          }));
        } catch (error) {
          failed.push(error instanceof Error ? error.message : "Không thể retry listing");
        }
      }
      if (accepted) toast.success(`Đã gửi retry cho ${accepted} listing.`);
      if (failed.length) toast.error(`${failed.length} listing chưa retry được: ${failed[0]}`);
      const refresh = await fetch(`/api/wizard/drafts/${draftId}`, { cache: "no-store" });
      if (refresh.ok) hydratePublishStateFromListings((await refresh.json()).listings ?? []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Không thể tải lại trạng thái retry");
    } finally {
      retryingBatchRef.current = false;
      setRetryingBatch(false);
    }
  }

  // Auto-publish once when ?autoPublish=1 is armed and all mockups/checklist are green
  useEffect(() => {
    if (!autoPublishArmed || autoPublishFiredRef.current) return;
    if (loading || publishing) return;
    if (persistedPublishListings.length > 0) {
      autoPublishFiredRef.current = true;
      setAutoPublishArmed(false);
      return;
    }
    if (!localChecklist?.readyToPublish || selectedDraftDesigns.length === 0) return;

    if (variantQuota?.applies && variantQuota.remaining < variantQuota.needed) {
      autoPublishFiredRef.current = true;
      autoPublishPausedByQuotaRef.current = true;
      setAutoPublishArmed(false);
      toast.warning(
        `Tạm dừng Tự động Publish vì vượt Quota Store (${variantQuota.needed} var cần / còn ${variantQuota.remaining} var). Bạn có thể gỡ bớt mẫu hoặc hẹn giờ refill.`,
        { duration: 10_000 },
      );
      return;
    }

    autoPublishFiredRef.current = true;
    setAutoPublishArmed(false);
    toast.success("⚡ Đã ghép xong toàn bộ mockup — đang tự động đẩy lên Printify & Shopify!");
    void handlePublish();
  }, [
    autoPublishArmed,
    loading,
    publishing,
    persistedPublishListings.length,
    localChecklist?.readyToPublish,
    selectedDraftDesigns.length,
    variantQuota,
  ]);

  // Chain auto-publish to remaining catalog drafts once this draft finishes publishing
  useEffect(() => {
    if (nextAutoPublishDraftIds.length === 0 || autoAdvanceFiredRef.current) return;
    if (autoPublishPausedByQuotaRef.current) return;
    if (loading || publishing) return;
    if (!autoPublishFiredRef.current) return;

    const states = designPublishEntries.map((entry) => entry.publish.status);
    const allDone =
      (states.length > 0 &&
        states.every((status) => status !== "PUBLISHING" && status !== "IDLE")) ||
      persistedPublishListings.length > 0;
    if (!allDone) return;

    autoAdvanceFiredRef.current = true;
    const [nextId, ...restIds] = nextAutoPublishDraftIds;
    const restParam =
      restIds.length > 0 ? `&nextDraftIds=${encodeURIComponent(restIds.join(","))}` : "";
    toast.info(
      `⚡ Đã xong bản nháp hiện tại — đang chuyển sang catalog tiếp theo (còn ${nextAutoPublishDraftIds.length} bản nháp)...`,
    );
    const timer = window.setTimeout(() => {
      window.location.href = `/wizard/${nextId}/step-5?autoPublish=1${restParam}`;
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [
    nextAutoPublishDraftIds,
    loading,
    publishing,
    designPublishEntries,
    persistedPublishListings.length,
  ]);

  async function handlePublish() {
    if (!localChecklist?.readyToPublish || selectedDraftDesigns.length === 0) return;

    const trimmedPrice = price.trim();
    const priceValue = trimmedPrice ? Number(trimmedPrice) : Number.NaN;
    const requestPrice = Number.isFinite(priceValue) ? priceValue : null;
    const previousPublishState = publishStateByDesignId;

    setPublishing(true);
    setPublishStateByDesignId(
      Object.fromEntries(
        designPublishEntries.map((entry) => [
          entry.publishKey,
          {
            listingId: null,
            status: "PUBLISHING" as const,
            logs: [
              { stage: "INIT", message: "Đang khởi tạo publish...", status: "pending" as const },
            ],
            alreadyPublished: false,
          },
        ]),
      ),
    );

    listingIdToDesignIdRef.current = new Map();
    eventSourceRef.current?.close();

    const eventSource = new EventSource(`/api/wizard/drafts/${draftId}/events`);
    eventSourceRef.current = eventSource;

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          type?: string;
          data?: {
            listingId?: string;
            draftDesignId?: string;
            designId?: string;
            status?: string;
            reason?: string;
            error?: string;
            phase?: string;
            message?: string;
          };
        };
        const listingId = data.data?.listingId;
        const designKeyFallback = data.data?.draftDesignId ?? data.data?.designId ?? null;
        if (!listingId && !designKeyFallback) return;

        updatePublishStateByListingId(listingId, designKeyFallback, (current) => {
          const next = { ...current };
          const eventType = data.type ?? "";

          if (eventType === "publish.shopify.start") {
            return appendPublishLog(next, {
              stage: "SHOPIFY",
              message: "Đang publish lên Shopify...",
              status: "pending",
            });
          }

          if (eventType === "publish.shopify.waiting") {
            return {
              ...appendPublishLog(next, {
                stage: "WAITING_EXTERNAL",
                message:
                  "Đã publish lên Printify. Chờ đồng bộ Shopify. Bạn có thể rời trang, hệ thống sẽ tiếp tục đồng bộ tự động.",
                status: "pending",
              }),
              status: "PUBLISHING",
              waitingExternal: true,
            };
          }

          if (eventType === "publish.progress") {
            const phase = data.data?.phase ?? null;
            const message =
              getPublishPhaseLabel(phase) ?? data.data?.message ?? "Đang xử lý publish...";
            return appendPublishLog(next, {
              stage: phase || "SHOPIFY",
              message,
              status: "pending",
            });
          }

          if (eventType === "publish.shopify.done") {
            return appendPublishLog(next, {
              stage: "SHOPIFY",
              message: "Đã publish lên Shopify",
              status: "success",
            });
          }

          if (eventType === "publish.printify.start") {
            return appendPublishLog(next, {
              stage: "PRINTIFY",
              message: "Đang publish lên Printify...",
              status: "pending",
            });
          }

          if (eventType === "publish.printify.done") {
            return appendPublishLog(next, {
              stage: "PRINTIFY",
              message: "Đã publish lên Printify",
              status: "success",
            });
          }

          if (eventType === "publish.complete") {
            if (data.data?.status === "ACTIVE") {
              return {
                ...appendPublishLog(next, {
                  stage: "DONE",
                  message: "Publish hoàn tất!",
                  status: "success",
                }),
                status: "SUCCESS",
              };
            }

            return {
              ...appendPublishLog(next, {
                stage: "RETRY",
                message: "Đang xác nhận kết quả publish. Hệ thống đang thử lại...",
                status: "pending",
              }),
              status: "PUBLISHING",
              retrying: true,
            };
          }

          if (eventType === "publish.failed") {
            return {
              ...appendPublishLog(next, {
                stage: "ERROR",
                message: data.data?.error || "Có lỗi xảy ra khi publish",
                status: "error",
              }),
              status: "ERROR",
            };
          }

          return next;
        });
      } catch {
        // ignore malformed event payloads
      }
    };

    eventSource.onerror = () => {
      eventSource.close();
      if (eventSourceRef.current === eventSource) {
        eventSourceRef.current = null;
      }
    };

    try {
      const res = await fetch(`/api/wizard/drafts/${draftId}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          priceUsd: requestPrice,
          acceptSchedule: variantQuota?.decision === "SCHEDULE",
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        if (
          data.code === "SHOPIFY_VARIANT_QUOTA_EXCEEDED" ||
          data.code === "SHOPIFY_VARIANT_QUOTA_TOO_LARGE"
        ) {
          setVariantQuota(data.variantQuota ?? null);
        }
        throw new Error(data.error || "Không thể khởi tạo tiến trình publish");
      }

      setVariantQuota(data.variantQuota ?? null);

      const nextMapping = new Map<string, string>();
      const nextState: Record<string, PublishDesignState> = {};
      for (const listing of (data.listings ?? []) as PublishResponseEntry[]) {
        const designKey = listing.designPairId ?? listing.draftDesignId ?? listing.designId;
        nextMapping.set(listing.listingId, designKey);

        const listingScheduledFor =
          !listing.alreadyPublished && listing.status === "PUBLISHING"
            ? (data.scheduledFor ?? null)
            : null;
        const baseLogs = listingScheduledFor
          ? [
              {
                stage: "SCHEDULED",
                message: `Đã hẹn publish lúc ${formatQuotaTime(listingScheduledFor)} (chờ quota Shopify).`,
                status: "pending" as const,
              },
            ]
          : initialLogsFromPublishResponse(listing);

        nextState[designKey] = {
          listingId: listing.listingId,
          status:
            listing.status === "ACTIVE"
              ? "SUCCESS"
              : listing.status === "PARTIAL_FAILURE" || listing.status === "FAILED"
                ? "ERROR"
                : "PUBLISHING",
          alreadyPublished: listing.alreadyPublished,
          logs: baseLogs,
          scheduledFor: listingScheduledFor,
        };
      }

      listingIdToDesignIdRef.current = nextMapping;
      setPublishStateByDesignId(nextState);

      if (Object.values(nextState).every((state) => state.status !== "PUBLISHING")) {
        setPublishing(false);
        eventSource.close();
        eventSourceRef.current = null;
      }
    } catch (error: any) {
      eventSource.close();
      if (eventSourceRef.current === eventSource) {
        eventSourceRef.current = null;
      }
      setPublishing(false);
      setPublishStateByDesignId(previousPublishState);
      toast.error(error.message || "Không thể khởi tạo tiến trình publish");
    }
  }

  if (isLoadingPage) {
    return (
      <div className="wizard-content">
        <div
          style={{
            height: 20,
            width: 180,
            borderRadius: "var(--radius-sm)",
            backgroundColor: "var(--bg-tertiary)",
            marginBottom: 8,
          }}
          className="animate-pulse"
        />
        <div
          style={{
            height: 14,
            width: 320,
            borderRadius: "var(--radius-sm)",
            backgroundColor: "var(--bg-tertiary)",
            marginBottom: 20,
          }}
          className="animate-pulse"
        />
        <div className="wizard-content__layout grid grid-cols-1 lg:grid-cols-[minmax(0,1.1fr)_minmax(320px,0.9fr)] gap-6 items-start">
          <div
            className="wizard-content__column"
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div className="card animate-pulse" style={{ height: 360, padding: 16 }} />
            <div className="card animate-pulse" style={{ height: 220, padding: 16 }} />
          </div>
          <div
            className="wizard-content__column"
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
            <div className="card animate-pulse" style={{ height: 260, padding: 16 }} />
            <div className="card animate-pulse" style={{ height: 280, padding: 16 }} />
          </div>
        </div>
      </div>
    );
  }

  const activeDesignMockupColorHex = activeMockup
    ? (colorHexLookup.get(normalizeColorName(activeMockup.colorName)) ?? "var(--bg-tertiary)")
    : "var(--bg-tertiary)";
  const activeDesignStatus = activeMockupJob?.status ?? "pending";
  const activeDesignName =
    activeDesign?.design?.name ??
    `Design ${selectedDraftDesigns.findIndex((entry) => entry.id === activeDesign?.id) + 1}`;
  const previewPlacementLabel = activeMockup
    ? `${activeMockup.colorName} · ${viewLabel(activeMockup.viewPosition)}`
    : activeDesignStatus === "running" || activeDesignStatus === "pending"
      ? "Đang render mockup..."
      : "Chưa có mockup";
  const listingsCount = designPairs.length + independentCount;
  const overallSummaryLabel = formatListingSummaryLabel(designPairs.length, independentCount);
  const contentChecklistLabel = formatContentChecklistLabel(designPairs.length, independentCount);

  return (
    <div className="wizard-content">
      <h2 className="wizard-shell__page-title">Review</h2>
      <p className="wizard-shell__page-subtitle">
        {overallSummaryLabel}. Các listing dùng chung template và placement, nhưng có bộ màu riêng.
      </p>

      {nextAutoPublishDraftIds.length > 0 && (
        <div
          className="card"
          style={{
            padding: "10px 14px",
            marginBottom: 14,
            fontSize: "0.82rem",
            borderColor: "rgba(16, 185, 129, 0.45)",
            backgroundColor: "rgba(16, 185, 129, 0.08)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <span>
            <strong>⚡ Đang Auto Publish nhiều catalog:</strong> sau khi hoàn tất bản nháp này sẽ tự
            động publish tiếp <strong>{nextAutoPublishDraftIds.length} bản nháp còn lại</strong>.
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: "0.75rem", padding: "4px 10px" }}
            onClick={() => setNextAutoPublishDraftIds([])}
          >
            Dừng chuỗi
          </button>
        </div>
      )}

      {selectedDraftDesigns.length === 0 && (
        <div
          className="wizard-shell__alert wizard-shell__notice"
          style={{
            marginBottom: 16,
          }}
        >
          <AlertTriangle size={16} style={{ color: "var(--color-warning)" }} />
          <div className="flex-1">
            <p style={{ margin: 0, fontWeight: 500 }}>Chưa có Design</p>
            <p style={{ margin: 0, fontSize: "0.85rem", opacity: 0.6 }}>
              Bạn cần chọn ít nhất 1 design ở bước trước để tạo listing.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: "0.8rem", padding: "6px 12px" }}
            onClick={() => router.push(`/wizard/${draftId}/step-2`)}
          >
            ← Quay lại Design
          </button>
        </div>
      )}

      {selectedDraftDesigns.length > 0 && localChecklist && (
        <div
          className="card"
          style={{ padding: "12px 16px", fontSize: "0.82rem", marginBottom: 16 }}
        >
          <div className="flex items-center gap-2" style={{ marginBottom: 10 }}>
            <ClipboardCheck size={14} style={{ opacity: 0.5 }} />
            <span style={{ fontWeight: 600 }}>Kiểm tra trước khi Publish</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            {hasPairs && localChecklist.colorGroupsBalanced !== undefined && (
              <ChecklistItem
                ok={localChecklist.colorGroupsBalanced}
                label="Có ít nhất 1 màu sáng và 1 màu tối"
                linkLabel="Fix ở Mockups"
                linkHref={`/wizard/${draftId}/step-3`}
              />
            )}
            <ChecklistItem
              ok={localChecklist.mockupsMatchColors}
              label={`Mockup khớp số màu của listing đang chọn (${selectedMockupColorCount}/${activeColors.length})`}
              linkLabel="Fix ở Mockups"
              linkHref={`/wizard/${draftId}/step-3`}
            />
            <ChecklistItem
              ok={localChecklist.contentComplete}
              label={contentChecklistLabel}
              linkLabel="Fix ở Content"
              linkHref={`/wizard/${draftId}/step-4`}
            />
            <ChecklistItem
              ok={localChecklist.placementValid}
              label="Placement hợp lệ"
              linkLabel="Fix ở Placement"
              linkHref={`/wizard/${draftId}/step-3`}
            />
            <ChecklistItem
              ok={localChecklist.mockupsNotStale}
              label="Mockup cập nhật (không bị outdated)"
              linkLabel="Tạo lại"
              linkHref={`/wizard/${draftId}/step-3`}
            />
            <ChecklistItem
              ok={localChecklist.variantLimitCheckAvailable && localChecklist.variantLimitValid}
              label={
                localChecklist.variantLimitCheckAvailable
                  ? `Biến thể Printify: ${localChecklist.variantCount}/${localChecklist.variantLimit}${
                      localChecklist.variantLimitValid
                        ? ""
                        : ` — vượt quá ${localChecklist.variantExcessCount}`
                    }${localChecklist.variantLimitCacheFresh === false ? " (đang cập nhật availability)" : ""}`
                  : "Chưa kiểm tra được số lượng biến thể Printify"
              }
              linkLabel="Quay lại chọn màu/size"
              linkHref={`/wizard/${draftId}/step-3#variant-limit-warning`}
            />
          </div>
        </div>
      )}

      <div className="wizard-content__layout grid grid-cols-1 lg:grid-cols-[minmax(0,1.1fr)_minmax(320px,0.9fr)] gap-6 items-start">
        <div
          className="wizard-content__column"
          style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
          <div className="card" style={{ padding: 16 }}>
            <div className="flex items-center justify-between gap-3" style={{ marginBottom: 12 }}>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ fontWeight: 600, fontSize: "0.95rem", margin: 0 }}>Mockup preview</h3>
                <p
                  style={{
                    margin: "2px 0 0",
                    fontSize: "0.72rem",
                    opacity: 0.55,
                    lineHeight: 1.35,
                  }}
                >
                  Chọn design để xem mockup đã render cho design đó
                </p>
              </div>
              <span className="badge badge-success" style={{ flexShrink: 0, fontSize: "0.65rem" }}>
                {selectedDraftDesigns.length} designs
              </span>
            </div>

            <div
              className="wizard-content__scroll-rail"
              style={{
                display: "flex",
                gap: 8,
                overflowX: "auto",
                paddingBottom: 8,
                marginBottom: 12,
              }}
            >
              {selectedDraftDesigns.map((design) => {
                const active = design.id === activeDesign?.id;
                const job = latestMockupJobByDesign.get(design.id) ?? null;
                const statusLabel = job?.status ?? "pending";
                return (
                  <button
                    key={design.id}
                    type="button"
                    onClick={() => {
                      setActiveDesignId(design.id);
                      setCarouselIdx(0);
                    }}
                    aria-pressed={active}
                    style={{
                      minWidth: 160,
                      padding: "10px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: active
                        ? "1px solid var(--color-wise-green)"
                        : "1px solid var(--border-default)",
                      backgroundColor: active ? "var(--nav-hover)" : "transparent",
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        style={{ fontWeight: 800, fontSize: "0.82rem", overflowWrap: "anywhere" }}
                      >
                        {design.design?.name ?? `Design ${design.sortOrder + 1}`}
                      </span>
                      {active ? <Check size={14} color="var(--color-wise-green)" /> : null}
                    </div>
                    <p
                      style={{
                        margin: "4px 0 0",
                        fontSize: "0.7rem",
                        opacity: 0.65,
                        lineHeight: 1.3,
                      }}
                    >
                      {statusLabel === "completed"
                        ? "Ready"
                        : statusLabel === "running"
                          ? "Rendering"
                          : "Pending"}
                    </p>
                  </button>
                );
              })}
            </div>

            <div
              className="card"
              style={{
                aspectRatio: "1/1",
                backgroundColor: activeDesignMockupColorHex,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                position: "relative",
                overflow: "hidden",
                maxHeight: 420,
              }}
            >
              {activeMockup && activeMockupUrl ? (
                <img
                  src={activeMockupUrl}
                  alt={`${activeMockup.colorName} - ${viewLabel(activeMockup.viewPosition)}`}
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                  loading="lazy"
                />
              ) : activeDesignStatus === "running" || activeDesignStatus === "pending" ? (
                <div style={{ textAlign: "center", padding: "0 24px" }}>
                  <Loader2
                    size={36}
                    className="animate-spin"
                    style={{ opacity: 0.45, marginBottom: 12 }}
                  />
                  <p style={{ fontSize: "0.82rem", opacity: 0.55, margin: 0 }}>
                    Đang render mockup cho {activeDesignName}
                    <br />
                    Quay lại bước Mockups để theo dõi tiến trình nếu cần.
                  </p>
                </div>
              ) : (
                <div style={{ textAlign: "center", padding: "0 24px" }}>
                  <ImageOff size={36} style={{ opacity: 0.3, marginBottom: 12 }} />
                  <p style={{ fontSize: "0.82rem", opacity: 0.55, margin: 0 }}>
                    Chưa có mockup cho {activeDesignName}
                    <br />
                    Trở lại bước Mockups để tạo lại.
                  </p>
                </div>
              )}

              {activeMockup && (
                <div
                  style={{
                    position: "absolute",
                    bottom: 8,
                    left: "50%",
                    transform: "translateX(-50%)",
                    background: "rgba(0,0,0,0.55)",
                    color: "white",
                    fontSize: "0.72rem",
                    padding: "4px 10px",
                    borderRadius: "var(--radius-pill)",
                  }}
                >
                  {activeDesignName} · {previewPlacementLabel}
                </div>
              )}

              {activeMockups.length > 1 && (
                <>
                  <button
                    type="button"
                    aria-label="Mockup trước"
                    onClick={() =>
                      setCarouselIdx((i) => (i === 0 ? activeMockups.length - 1 : i - 1))
                    }
                    style={{
                      position: "absolute",
                      left: 8,
                      top: "50%",
                      transform: "translateY(-50%)",
                      background: "rgba(0,0,0,0.5)",
                      border: "none",
                      borderRadius: "50%",
                      width: 32,
                      height: 32,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      color: "white",
                    }}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label="Mockup tiếp theo"
                    onClick={() =>
                      setCarouselIdx((i) => (i === activeMockups.length - 1 ? 0 : i + 1))
                    }
                    style={{
                      position: "absolute",
                      right: 8,
                      top: "50%",
                      transform: "translateY(-50%)",
                      background: "rgba(0,0,0,0.5)",
                      border: "none",
                      borderRadius: "50%",
                      width: 32,
                      height: 32,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      color: "white",
                    }}
                  >
                    <ChevronRight size={16} />
                  </button>
                  <div
                    style={{
                      position: "absolute",
                      top: 8,
                      right: 8,
                      background: "rgba(0,0,0,0.5)",
                      color: "white",
                      fontSize: "0.7rem",
                      padding: "3px 10px",
                      borderRadius: "var(--radius-sm)",
                    }}
                  >
                    {carouselIdx + 1} / {activeMockups.length}
                  </div>
                </>
              )}
            </div>

            {activeMockups.length > 1 && (
              <div
                className="wizard-content__scroll-rail flex gap-2"
                style={{ marginTop: 8, overflowX: "auto" }}
              >
                {activeMockups.map((mockup, idx) => {
                  const thumbnailUrl = toPublicUrl(mockup.thumbnailPath || mockup.compositeUrl);
                  const thumbnailColorHex =
                    colorHexLookup.get(normalizeColorName(mockup.colorName)) ??
                    "var(--bg-tertiary)";
                  return (
                    <button
                      key={mockup.id}
                      type="button"
                      onClick={() => setCarouselIdx(idx)}
                      aria-label={`${mockup.colorName} · ${viewLabel(mockup.viewPosition)}`}
                      aria-current={idx === carouselIdx ? "true" : undefined}
                      className="wizard-content__thumbnail"
                      title={`${mockup.colorName} · ${viewLabel(mockup.viewPosition)}`}
                      style={{
                        width: 48,
                        height: 48,
                        borderRadius: "var(--radius-sm)",
                        backgroundColor: thumbnailColorHex,
                        border:
                          idx === carouselIdx
                            ? "2px solid var(--color-wise-green)"
                            : "1px solid var(--border-default)",
                        cursor: "pointer",
                        overflow: "hidden",
                        flexShrink: 0,
                      }}
                    >
                      {thumbnailUrl && (
                        <img
                          src={thumbnailUrl}
                          alt=""
                          style={{ width: "100%", height: "100%", objectFit: "cover" }}
                          loading="lazy"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="card" style={{ padding: 16 }}>
            <div className="flex items-center justify-between" style={{ marginBottom: 12 }}>
              <h3 style={{ fontWeight: 600, fontSize: "0.95rem", margin: 0 }}>Mockup groups</h3>
              <span style={{ fontSize: "0.8rem", opacity: 0.6 }}>
                {selectedDraftDesigns.length} tabs
              </span>
            </div>
            <div className="wizard-content__groups">
              {selectedDraftDesigns.map((design) => {
                const job = latestMockupJobByDesign.get(design.id) ?? null;
                const progressText = job
                  ? `${job.completedImages ?? 0}/${job.totalImages ?? job.images?.length ?? 0} ảnh`
                  : "Chưa có job";
                const statusClass =
                  job?.status === "completed"
                    ? "badge-success"
                    : job?.status === "failed"
                      ? "badge-danger"
                      : "badge-warning";
                return (
                  <div
                    key={design.id}
                    className="flex items-center justify-between gap-3"
                    style={{
                      padding: "10px 12px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-default)",
                      backgroundColor: "var(--bg-tertiary)",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{ fontWeight: 700, fontSize: "0.84rem", overflowWrap: "anywhere" }}
                      >
                        {design.design?.name ?? `Design ${design.sortOrder + 1}`}
                      </div>
                      <p style={{ margin: "4px 0 0", fontSize: "0.72rem", opacity: 0.65 }}>
                        {progressText}
                      </p>
                    </div>
                    <span
                      className={`badge ${statusClass}`}
                      style={{ flexShrink: 0, fontSize: "0.65rem" }}
                    >
                      {job?.status ?? "pending"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div
          className="wizard-content__column"
          style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
          <div className="card" style={{ padding: 16 }}>
            <div className="flex items-center justify-between gap-3" style={{ marginBottom: 12 }}>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ fontWeight: 600, fontSize: "0.95rem", margin: 0 }}>
                  Content & pricing
                </h3>
                <p
                  style={{
                    margin: "2px 0 0",
                    fontSize: "0.72rem",
                    opacity: 0.55,
                    lineHeight: 1.35,
                  }}
                >
                  Shared across all listings in this wizard run
                </p>
              </div>
              <span className="badge badge-success" style={{ flexShrink: 0, fontSize: "0.65rem" }}>
                {selectedTemplateBlueprint || "T-Shirt"}
              </span>
            </div>

            <div style={{ display: "grid", gap: 14 }}>
              <div>
                <span
                  style={{
                    fontWeight: 600,
                    fontSize: "0.8rem",
                    opacity: 0.5,
                    display: "block",
                    marginBottom: 4,
                  }}
                >
                  Tiêu đề
                </span>
                {aiContent?.title ? (
                  <p style={{ fontWeight: 700, fontSize: "1rem", margin: 0 }}>{aiContent.title}</p>
                ) : (
                  <p style={{ opacity: 0.35, fontSize: "0.85rem", margin: 0 }}>
                    Chưa tạo nội dung
                    <InlineLink href={`/wizard/${draftId}/step-4`}>Sửa ở AI Content</InlineLink>
                  </p>
                )}
              </div>

              <div>
                <span
                  style={{
                    fontWeight: 600,
                    fontSize: "0.8rem",
                    opacity: 0.5,
                    display: "block",
                    marginBottom: 4,
                  }}
                >
                  Mô tả
                </span>
                {aiContent?.description ? (
                  <div
                    className="wizard-content__description-preview"
                    style={{
                      fontSize: "0.85rem",
                      lineHeight: 1.5,
                      maxHeight: 120,
                      overflow: "auto",
                      padding: "8px 12px",
                      backgroundColor: "var(--bg-tertiary)",
                      borderRadius: "var(--radius-sm)",
                    }}
                  >
                    {renderDescriptionPreview(aiContent.description)}
                  </div>
                ) : (
                  <p style={{ opacity: 0.35, fontSize: "0.85rem", margin: 0 }}>
                    Chưa có description
                    <InlineLink href={`/wizard/${draftId}/step-4`}>Sửa</InlineLink>
                  </p>
                )}
              </div>

              <div>
                <span
                  style={{
                    fontWeight: 600,
                    fontSize: "0.8rem",
                    opacity: 0.5,
                    display: "block",
                    marginBottom: 4,
                  }}
                >
                  Tags
                </span>
                {aiContent?.tags && aiContent.tags.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {aiContent.tags.map((tag) => (
                      <span
                        key={tag}
                        style={{
                          padding: "3px 8px",
                          borderRadius: "var(--radius-sm)",
                          backgroundColor: "var(--bg-tertiary)",
                          fontSize: "0.75rem",
                        }}
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p style={{ opacity: 0.35, fontSize: "0.85rem", margin: 0 }}>
                    Chưa có tags
                    <InlineLink href={`/wizard/${draftId}/step-4`}>Thêm tags</InlineLink>
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center gap-4 mb-3">
                  <div>
                    <label
                      htmlFor={basePriceInputId}
                      style={{
                        fontWeight: 600,
                        fontSize: "0.8rem",
                        opacity: 0.5,
                        display: "block",
                        marginBottom: 4,
                      }}
                    >
                      Base Price (USD)
                    </label>
                    <div className="flex items-center gap-2">
                      <span style={{ fontSize: "0.85rem", opacity: 0.6 }}>$</span>
                      <input
                        id={basePriceInputId}
                        type="text"
                        className="input"
                        value={price}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (/^\d*\.?\d{0,2}$/.test(next)) setPrice(next);
                        }}
                        placeholder="24.99"
                        style={{ maxWidth: 100 }}
                      />
                    </div>
                  </div>
                </div>

                {sizes.length > 0 &&
                  draft?.enabledSizes &&
                  draft.enabledSizes.length > 0 &&
                  (() => {
                    const enabledSizeList = sizes.filter((s) =>
                      draft.enabledSizes?.includes(s.size),
                    );
                    const hasOverrides = Object.keys(priceBySizeOverride).length > 0;

                    const handleSavePriceOverride = async () => {
                      if (!draftId) return;
                      setSavingPriceOverride(true);
                      try {
                        const override: Record<string, number> = {};
                        for (const [k, v] of Object.entries(priceBySizeOverride)) {
                          const parsed = parseFloat(v);
                          if (Number.isFinite(parsed) && parsed >= 1) override[k] = parsed;
                        }
                        const res = await fetch(`/api/wizard/drafts/${draftId}/price-override`, {
                          method: "PUT",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            priceBySizeOverride: Object.keys(override).length > 0 ? override : null,
                          }),
                        });
                        if (res.ok) {
                          setSavedPriceOverride(Object.keys(override).length > 0 ? override : null);
                          setPriceOverrideDirty(false);
                        }
                      } catch {
                        /* ignore */
                      }
                      setSavingPriceOverride(false);
                    };

                    const handleResetPriceOverride = async () => {
                      if (!draftId) return;
                      setPriceBySizeOverride({});
                      setSavingPriceOverride(true);
                      try {
                        const res = await fetch(`/api/wizard/drafts/${draftId}/price-override`, {
                          method: "PUT",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ priceBySizeOverride: null }),
                        });
                        if (res.ok) {
                          setSavedPriceOverride(null);
                          setPriceOverrideDirty(false);
                        }
                      } catch {
                        /* ignore */
                      }
                      setSavingPriceOverride(false);
                    };

                    return (
                      <div
                        style={{
                          backgroundColor: "var(--bg-tertiary)",
                          borderRadius: "var(--radius-sm)",
                          overflow: "hidden",
                          border: "1px solid var(--border-default)",
                        }}
                      >
                        <table
                          style={{
                            width: "100%",
                            fontSize: "0.8rem",
                            textAlign: "left",
                            borderCollapse: "collapse",
                          }}
                        >
                          <thead
                            style={{
                              backgroundColor: "var(--bg-secondary)",
                              borderBottom: "1px solid var(--border-default)",
                            }}
                          >
                            <tr>
                              <th style={{ padding: "8px 12px", fontWeight: 600, opacity: 0.6 }}>
                                Size
                              </th>
                              <th style={{ padding: "8px 12px", fontWeight: 600, opacity: 0.6 }}>
                                Cost
                              </th>
                              <th style={{ padding: "8px 12px", fontWeight: 600, opacity: 0.6 }}>
                                Retail Price
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {enabledSizeList.map((size, index) => {
                              const baseVal = parseFloat(price) || 0;
                              const overrideVal = priceBySizeOverride[size.size];
                              const templateDefaultVal =
                                effectivePriceBySizeDefault?.[size.size] ?? null;
                              const effectiveRetail = resolvePriceForSize({
                                size: size.size,
                                draftPriceBySizeOverride: normalizePriceBySizeDefault(
                                  Object.fromEntries(
                                    Object.entries(priceBySizeOverride)
                                      .filter(([, value]) => value.trim() !== "")
                                      .map(([key, value]) => [key, Number(value)]),
                                  ),
                                ),
                                templatePriceBySizeDefault,
                                templateBasePriceUsd: baseVal,
                                storeDefaultPriceUsd,
                              });
                              const displayVal =
                                overrideVal ??
                                templateDefaultVal?.toFixed(2) ??
                                effectiveRetail.toFixed(2);
                              const isOverridden = overrideVal != null;
                              const isTemplateDefault = !isOverridden && templateDefaultVal != null;
                              return (
                                <tr
                                  key={size.size}
                                  style={{
                                    borderBottom:
                                      index === enabledSizeList.length - 1
                                        ? "none"
                                        : "1px solid var(--border-default)",
                                  }}
                                >
                                  <td style={{ padding: "8px 12px", fontWeight: 500 }}>
                                    {size.size}
                                  </td>
                                  <td style={{ padding: "8px 12px", opacity: 0.7 }}>
                                    ${(size.costCents / 100).toFixed(2)}
                                  </td>
                                  <td style={{ padding: "4px 8px" }}>
                                    <div className="flex items-center gap-1">
                                      <span style={{ opacity: 0.5, fontSize: "0.75rem" }}>$</span>
                                      <input
                                        type="text"
                                        className="input"
                                        value={displayVal}
                                        onChange={(e) => {
                                          const next = e.target.value;
                                          if (/^\d*\.?\d{0,2}$/.test(next)) {
                                            setPriceBySizeOverride((prev) => ({
                                              ...prev,
                                              [size.size]: next,
                                            }));
                                            setPriceOverrideDirty(true);
                                          }
                                        }}
                                        style={{
                                          maxWidth: 80,
                                          padding: "4px 6px",
                                          fontSize: "0.8rem",
                                          fontWeight: isOverridden || isTemplateDefault ? 700 : 400,
                                          borderColor: isOverridden
                                            ? "var(--color-accent)"
                                            : undefined,
                                        }}
                                      />
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        <div
                          className="flex items-center gap-2"
                          style={{
                            padding: "8px 12px",
                            borderTop: "1px solid var(--border-default)",
                            justifyContent: "flex-end",
                          }}
                        >
                          {hasOverrides && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={handleResetPriceOverride}
                              disabled={savingPriceOverride}
                              style={{ fontSize: "0.75rem" }}
                            >
                              ↺ Reset
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={handleSavePriceOverride}
                            disabled={!priceOverrideDirty || savingPriceOverride}
                            style={{ fontSize: "0.75rem" }}
                          >
                            {savingPriceOverride ? "Đang lưu..." : "Lưu giá"}
                          </button>
                        </div>
                      </div>
                    );
                  })()}
              </div>
            </div>
          </div>

          <div
            className="card"
            style={{
              padding: "12px 16px",
              backgroundColor: "var(--bg-tertiary)",
              fontSize: "0.8rem",
            }}
          >
            <div className="flex items-center gap-2" style={{ marginBottom: 8 }}>
              <ClipboardCheck size={16} style={{ color: "var(--color-wise-green)" }} />
              <strong>Tổng hợp</strong>
            </div>
            <div style={{ lineHeight: 1.8 }}>
              • Product: {selectedTemplateBlueprint || "—"}
              <br />• Colors (listing đang chọn): {activeColors.length} màu
              <br />• Sizes: {selectedSizesCount} size
              <br />• Mockups: {activeMockups.length} ảnh cho design đang chọn
              <br />• Base Price: ${formatPriceDisplay(price)}
              {savedPriceOverride &&
                Object.keys(savedPriceOverride).length > 0 &&
                (() => {
                  const vals = Object.values(savedPriceOverride);
                  const minP = Math.min(...vals);
                  const maxP = Math.max(...vals);
                  return minP !== maxP ? (
                    <>
                      <br />• Price range: ${minP.toFixed(2)} – ${maxP.toFixed(2)}
                    </>
                  ) : null;
                })()}
            </div>
          </div>

          <div className="card" style={{ padding: 16 }}>
            <div className="flex items-center justify-between gap-3" style={{ marginBottom: 10 }}>
              <div>
                <h3 style={{ fontWeight: 600, fontSize: "0.95rem", margin: 0 }}>
                  Publish progress
                </h3>
                <p
                  style={{
                    margin: "2px 0 0",
                    fontSize: "0.72rem",
                    opacity: 0.55,
                    lineHeight: 1.35,
                  }}
                >
                  {waitingForShopify
                    ? `Đã publish toàn bộ lên Printify ✓ · Shopify hoàn tất ${completedListingsCount}/${designPublishEntries.length}. Bạn có thể rời trang. Hệ thống sẽ tiếp tục đồng bộ tự động.`
                    : "Theo dõi từng listing theo design"}
                </p>
              </div>
              <span
                className={`badge ${hasPublishErrors ? "badge-danger" : allListingsPublished ? "badge-success" : waitingForShopify ? "badge-info" : hasPublishingListings ? "badge-warning" : "badge-info"}`}
                style={{ flexShrink: 0, fontSize: "0.65rem" }}
              >
                {overallDisplayLabel}
              </span>
            </div>

            <div style={{ display: "grid", gap: 10 }}>
              {designPublishEntries.map((entry) => {
                const displayLogs = compactPublishLogs(entry.publish);
                const statusClass =
                  entry.publish.status === "SUCCESS"
                    ? "badge-success"
                    : entry.publish.status === "ERROR"
                      ? "badge-danger"
                      : entry.publish.status === "PUBLISHING"
                        ? hasPublishedPrintify(entry.publish)
                          ? "badge-info"
                          : "badge-warning"
                        : "badge-info";

                return (
                  <div
                    key={entry.id}
                    style={{
                      border: "1px solid var(--border-default)",
                      borderRadius: "var(--radius-sm)",
                      padding: 12,
                      backgroundColor: "var(--bg-tertiary)",
                    }}
                  >
                    <div
                      className="flex items-start justify-between gap-3"
                      style={{ marginBottom: 8 }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{ fontWeight: 700, fontSize: "0.85rem", overflowWrap: "anywhere" }}
                        >
                          {entry.title}
                        </div>
                        <p style={{ margin: "3px 0 0", fontSize: "0.72rem", opacity: 0.65 }}>
                          {entry.publish.listingId
                            ? `Listing ${entry.publish.listingId.slice(-6)}`
                            : "Chưa tạo listing"}
                        </p>
                      </div>
                      <span
                        className={`badge ${statusClass}`}
                        style={{ flexShrink: 0, fontSize: "0.65rem" }}
                      >
                        {publishDisplayLabel(entry.publish)}
                      </span>
                    </div>

                    <div style={{ display: "grid", gap: 6 }}>
                      {displayLogs.map((log, index) => (
                        <div
                          key={`${entry.publishKey}-${index}`}
                          className="flex items-center gap-2"
                          style={{ fontSize: "0.82rem" }}
                        >
                          {log.status === "pending" ? (
                            <Loader2 size={14} className="animate-spin text-amber-500" />
                          ) : log.status === "error" ? (
                            <XCircle size={14} style={{ color: "var(--color-error)" }} />
                          ) : (
                            <CheckCircle2 size={14} style={{ color: "var(--color-wise-green)" }} />
                          )}
                          <span
                            style={{
                              opacity: log.status === "pending" ? 0.8 : 1,
                              overflowWrap: "anywhere",
                            }}
                          >
                            {log.message}
                          </span>
                        </div>
                      ))}
                    </div>

                    {entry.publish.status === "SUCCESS" && entry.publish.listingId && (
                      <div style={{ marginTop: 10 }}>
                        <Link
                          href={`/listings/${entry.publish.listingId}`}
                          className="btn btn-secondary"
                          style={{
                            textDecoration: "none",
                            width: "100%",
                            justifyContent: "center",
                          }}
                        >
                          Xem listing
                        </Link>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <VariantQuotaNotice quota={variantQuota} />
            <button
              type="button"
              className="btn btn-primary"
              onClick={canRetryAll ? handleRetryAll : handlePublish}
              disabled={!canSubmitPublish}
              title={
                !canRetryAll && localChecklist && !localChecklist.readyToPublish
                  ? "Hoàn tất checklist để Publish"
                  : undefined
              }
              style={{
                fontSize: "0.9rem",
                padding: "12px 24px",
                width: "100%",
                marginTop: 14,
                opacity: !canSubmitPublish ? 0.65 : 1,
                cursor: !canSubmitPublish ? "not-allowed" : "pointer",
              }}
            >
              {retryingBatch ? (
                <Loader2 size={16} className="animate-spin" />
              ) : canRetryAll ? (
                <Play size={16} />
              ) : scheduledSlot || schedulePublishAt ? (
                <Clock size={16} />
              ) : hasPublishingListings ? (
                <Loader2 size={16} className="animate-spin" />
              ) : allListingsPublished ? (
                <Check size={16} />
              ) : (
                <Play size={16} />
              )}
              {retryingBatch
                ? "Đang gửi retry..."
                : canRetryAll
                  ? `Retry tất cả (${retryListingIds.length} listing)`
                  : publishButtonLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ChecklistItem({
  ok,
  label,
  linkLabel,
  linkHref,
}: {
  ok: boolean;
  label: string;
  linkLabel: string;
  linkHref: string;
}) {
  return (
    <div className="flex items-center gap-2">
      {ok ? (
        <CheckCircle2 size={14} style={{ color: "var(--color-wise-green)", flexShrink: 0 }} />
      ) : (
        <AlertTriangle size={14} style={{ color: "var(--color-error)", flexShrink: 0 }} />
      )}
      <span style={{ flex: 1, opacity: ok ? 0.8 : 1 }}>{label}</span>
      {!ok && (
        <a
          href={linkHref}
          style={{
            fontSize: "0.75rem",
            color: "var(--color-wise-green)",
            textDecoration: "none",
            whiteSpace: "nowrap",
          }}
        >
          {linkLabel} →
        </a>
      )}
    </div>
  );
}

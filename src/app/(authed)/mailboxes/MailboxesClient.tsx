"use client";

import {
  Archive,
  ArrowLeft,
  BarChart3,
  CalendarDays,
  Check,
  ChevronDown,
  Clock3,
  Inbox,
  Layers,
  LoaderCircle,
  Mail,
  MailCheck,
  MailOpen,
  MoreHorizontal,
  OctagonAlert,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  Star,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { EmailBodyRenderer } from "@/components/mailboxes/EmailBodyRenderer";
import { NewMessageComposer } from "@/components/mailboxes/NewMessageComposer";
import { ReplyRichTextEditor } from "@/components/mailboxes/ReplyRichTextEditor";
import {
  decodeHtmlEntities,
  htmlToReadableText,
  isHtmlEmail,
} from "@/lib/mailboxes/email-body-renderer";
import { displayMailboxIdentity, parseEmailIdentity } from "@/lib/mailboxes/identity";
import { GMAIL_LABEL_COLOR_PALETTE, resolveLabelColors } from "@/lib/mailboxes/label-colors";
import {
  mergeOptimisticReplies,
  type OptimisticReplyConfirmationStatus,
  type OptimisticReplyStatus,
  type PendingReplySnapshot,
  parsePendingReplySnapshot,
  removePersistedOptimisticReplies,
  resolveReplyTrackingLoss,
  serializePendingReplySnapshot,
  updateOptimisticReplyStatus,
  updatePendingReplySnapshotStatus,
} from "@/lib/mailboxes/optimistic-reply";
import { formatRelativeTime } from "@/lib/mailboxes/relative-time";
import type { ReplyComposerValue } from "@/lib/mailboxes/reply-content";
import {
  GMAIL_CONFIRMATION_WARNING,
  type MailboxReplyDeliveryStatus,
} from "@/lib/mailboxes/reply-status";
import {
  getLatestVisibleThreadId,
  preserveExpandedThreadIds,
} from "@/lib/mailboxes/thread-expansion";
import { formatThreadParticipants } from "@/lib/mailboxes/thread-participants";

interface StoreOption {
  id: string;
  name: string;
  domain: string;
}

interface Mailbox {
  id: string;
  name: string;
  email: string;
  active: boolean;
  syncStatus?: string;
  unreadCount?: number | null;
}

interface MailboxLabel {
  id: string;
  name: string;
  type: "USER" | "INBOX" | "SENT" | "IMPORTANT" | "STARRED";
  mutable: boolean;
  state: string;
  backgroundColor?: string | null;
  textColor?: string | null;
  conversationCount?: number;
}

interface Conversation {
  id: string;
  mailboxId: string;
  number: string;
  subject: string;
  status: "active" | "pending" | "closed";
  customerId?: number | null;
  assigneeId?: number;
  updatedAt: string;
  createdAt: string;
  articleCount: number;
  fromName?: string;
  fromEmail?: string;
  latestMessagePreview?: string | null;
  labels?: MailboxLabel[];
  internalNotes?: InternalNotePreview[];
  responseMetric?: {
    customerMessageAt: string | null;
    responseStartedAt: string;
    state: "PENDING" | "COMPLETED";
    currentCycleId: string | null;
    startDeferred: boolean;
    latestAdminReplyAt: string | null;
    latestAdminReplyActorUserId: string | null;
    responseDurationMs: string | number | null;
  } | null;
  replyState?: {
    kind: "REPLIED";
    repliedAt: string;
  } | null;
  attachmentState?: "READY" | "REPAIRING";
  unread?: boolean;
}

interface InternalNotePreview {
  id: string;
  body: string;
  createdAt: string;
}

interface Thread {
  id: number | string;
  conversationId: string;
  subject?: string;
  body: string;
  contentType: string;
  from?: string;
  to?: string;
  cc?: string;
  type: string;
  sender?: string;
  internal: boolean;
  hidden?: boolean;
  displayType?: "email" | "app_reply" | "internal" | "system";
  attachments: EmailAttachment[];
  createdAt: string;
  optimistic?: boolean;
  optimisticStatus?: ReplyJobStatus;
  optimisticError?: string;
  confirmationStatus?: OptimisticReplyConfirmationStatus;
  gmailMessageId?: string;
}

interface ComposerAttachment {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
  url?: string;
}

type ReplyJobStatus = OptimisticReplyStatus;

interface ActiveReplyJob {
  jobId: string;
  conversationId: string;
  storeId: string;
  mailboxId: string;
  startedAt: number;
  optimisticThreadId: string;
  smtpAccepted?: boolean;
}

interface EmailAttachment {
  id: number | string;
  filename: string;
  contentType?: string;
  size?: string;
  url?: string;
  preferences?: Record<string, string>;
}

type ConversationDetailResponse = {
  conversation: Conversation;
  threads: Thread[];
  attachmentState?: "READY" | "REPAIRING";
};

const ATTACHMENT_REPAIR_POLL_ATTEMPTS = 6;
const ATTACHMENT_REPAIR_POLL_DELAY_MS = 1_000;

interface PageInfo {
  size: number;
  totalElements: number;
  totalPages: number;
  number: number;
}

interface ResponseSummaryRow {
  totalCycles: number;
  completedCycles: number;
  pendingConversations: number;
  overdueCycles: number;
  totalConversations: number;
  repliedConversations: number;
  unrepliedConversations: number;
  overdueConversations: number;
  averageResponseDurationMs: number | null;
  oldestPendingAgeMs: number | null;
}

interface Props {
  stores: StoreOption[];
  initialSelectedStoreId?: string | null;
}

const POLL_INTERVAL = 45_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_REPLY_CONTENT: ReplyComposerValue = { html: "", text: "" };
const PENDING_REPLY_STORAGE_KEY = "mockupai:mailbox:pending-reply:v1";
const ALL_MAIL_VIEW_ID = "__all_mail__";

function replyStatusLabel(status?: ReplyJobStatus): string | null {
  return status === "QUEUED"
    ? "Queued…"
    : status === "SENDING"
      ? "Sending…"
      : status === "VERIFYING"
        ? "Verifying…"
        : status === "SENT"
          ? "Sent"
          : status === "FAILED"
            ? "Failed"
            : status === "UNKNOWN"
              ? "Check Sent"
              : null;
}

const NETWORK_ERROR_TOAST_ID = "mailbox-network-error";

function isNetworkFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "TypeError" ||
    /failed to fetch|networkerror|load failed|fetch failed/i.test(error.message)
  );
}

function showMailboxErrorToast(error: unknown, fallback: string) {
  if (isNetworkFetchError(error)) {
    toast.error("Mất kết nối tạm thời tới máy chủ, vui lòng thử lại", {
      id: NETWORK_ERROR_TOAST_ID,
    });
    return;
  }
  toast.error(error instanceof Error ? error.message : fallback);
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init });
  if (res.status === 401 && typeof window !== "undefined") {
    window.location.href = "/login";
    throw new Error("Phiên đăng nhập đã hết hạn");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: "Unknown error" }));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function isoDateTime(date: Date) {
  return date.toISOString();
}

function parseDateValue(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return new Date();
  return new Date(year, month - 1, day);
}

function dateToValue(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatDateLabel(value: string) {
  const date = parseDateValue(value);
  return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
}

function buildCalendarDays(monthDate: Date) {
  const first = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
  const start = new Date(first);
  start.setDate(first.getDate() - first.getDay());
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() + index);
    return date;
  });
}

export default function MailboxesClient({ stores, initialSelectedStoreId = null }: Props) {
  const router = useRouter();
  const [selectedStoreId, setSelectedStoreId] = useState<string | null>(initialSelectedStoreId);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [selectedMailbox, setSelectedMailbox] = useState<Mailbox | null>(null);
  const [labels, setLabels] = useState<MailboxLabel[]>([]);
  const [labelsReady, setLabelsReady] = useState(false);
  const [selectedLabelId, setSelectedLabelId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [labelComposerOpen, setLabelComposerOpen] = useState(false);
  const [newLabelName, setNewLabelName] = useState("");
  const [labelSaving, setLabelSaving] = useState(false);
  const [conversationLabelIds, setConversationLabelIds] = useState<string[]>([]);
  const [conversationLabelsSaving, setConversationLabelsSaving] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [pageInfo, setPageInfo] = useState<PageInfo | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedConv, setSelectedConv] = useState<Conversation | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [optimisticReplies, setOptimisticReplies] = useState<Thread[]>([]);
  const [restoredReplyConversationId, setRestoredReplyConversationId] = useState<string | null>(
    null,
  );
  const [loadingMailboxes, setLoadingMailboxes] = useState(false);
  const [convLoading, setConvLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [replyContent, setReplyContent] = useState<ReplyComposerValue>(EMPTY_REPLY_CONTENT);
  const [sending, setSending] = useState(false);
  const [activeReplyJobs, setActiveReplyJobs] = useState<ActiveReplyJob[]>([]);
  const [replyDeliveryJobId, setReplyDeliveryJobId] = useState<string | null>(null);
  const [pendingConversationActionId, setPendingConversationActionId] = useState<string | null>(
    null,
  );
  const [composerAttachments, setComposerAttachments] = useState<ComposerAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [metricsOpen, setMetricsOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [metricsFrom, setMetricsFrom] = useState(() => isoDate(new Date(Date.now() - 29 * DAY_MS)));
  const [metricsTo, setMetricsTo] = useState(() => isoDate(new Date()));
  const [metricsSummary, setMetricsSummary] = useState<ResponseSummaryRow | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const replyJobTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const replyDeliveryNotifiedRef = useRef(new Set<string>());
  const restoredPendingReplyRef = useRef(false);
  const selectedConversationIdRef = useRef<string | null>(null);
  const conversationListRequestVersionRef = useRef(0);
  const conversationPageCacheRef = useRef(
    new Map<string, { conversations: Conversation[]; page: PageInfo }>(),
  );
  const conversationDetailCacheRef = useRef(new Map<string, ConversationDetailResponse>());

  const selectedStore = useMemo(
    () => stores.find((store) => store.id === selectedStoreId) ?? null,
    [stores, selectedStoreId],
  );
  const inboxLabel = useMemo(
    () => labels.find((label) => label.type === "INBOX" && label.state === "ACTIVE") ?? null,
    [labels],
  );
  const isAllMailView = selectedLabelId === ALL_MAIL_VIEW_ID;
  const effectiveSelectedLabelId = isAllMailView
    ? ALL_MAIL_VIEW_ID
    : (selectedLabelId ?? inboxLabel?.id ?? null);
  const searchActive = debouncedQuery.trim().length > 0;
  const selectedLabel = useMemo(
    () =>
      isAllMailView
        ? null
        : (labels.find((label) => label.id === effectiveSelectedLabelId) ?? null),
    [effectiveSelectedLabelId, isAllMailView, labels],
  );
  const totalConversations = pageInfo?.totalElements ?? conversations.length;
  const mailboxUnreadCount = selectedMailbox?.unreadCount ?? null;
  const isInboxView = selectedLabel?.type === "INBOX";
  const conversationListTitle = isAllMailView
    ? "All Mail"
    : selectedLabel?.type === "INBOX"
      ? "Inbox"
      : selectedLabel?.type === "SENT"
        ? "Sent"
        : selectedLabel?.type === "STARRED"
          ? "Starred"
          : (selectedLabel?.name ?? "All conversations");
  const readingConversation = Boolean(selectedConv);
  const inboxGridStyle = readingConversation
    ? railCollapsed
      ? inboxCollapsedReaderLayout
      : inboxReaderLayout
    : railCollapsed
      ? inboxCollapsedEmptyLayout
      : inboxEmptyLayout;
  const conversationPageCacheKey = useCallback(
    (page: number, pageSize: number) =>
      [
        selectedStoreId ?? "",
        selectedMailbox?.id ?? "",
        searchActive ? `q:${debouncedQuery.trim()}` : (effectiveSelectedLabelId ?? ""),
        page,
        pageSize,
      ].join(":"),
    [selectedStoreId, selectedMailbox?.id, effectiveSelectedLabelId, searchActive, debouncedQuery],
  );
  const clearConversationPageCache = useCallback(() => {
    conversationPageCacheRef.current.clear();
  }, []);

  useEffect(() => {
    selectedConversationIdRef.current = selectedConv?.id ?? null;
  }, [selectedConv?.id]);

  useEffect(() => {
    const handle = setTimeout(() => setDebouncedQuery(searchQuery), 350);
    return () => clearTimeout(handle);
  }, [searchQuery]);

  useEffect(() => {
    setCurrentPage(1);
  }, [debouncedQuery]);

  const chooseStore = (storeId: string | null) => {
    clearConversationPageCache();
    conversationDetailCacheRef.current.clear();
    setSelectedStoreId(storeId);
    setSelectedMailbox(null);
    setSearchQuery("");
    setDebouncedQuery("");
    setLabels([]);
    setLabelsReady(false);
    setSelectedLabelId(null);
    setLabelComposerOpen(false);
    setSelectedConv(null);
    setConversationLabelIds([]);
    selectedConversationIdRef.current = null;
    setThreads([]);
    setOptimisticReplies([]);
    setActiveReplyJobs([]);
    setReplyDeliveryJobId(null);
    setRestoredReplyConversationId(null);
    setConversations([]);
    setPageInfo(null);
    setComposerAttachments([]);
    setMetricsOpen(false);
    setComposeOpen(false);
    setMetricsSummary(null);
    setCurrentPage(1);
    router.replace(storeId ? `/mailboxes?storeId=${storeId}` : "/mailboxes");
  };

  const loadMailboxes = useCallback(
    async (showLoading = true, silent = false) => {
      if (!selectedStoreId) {
        setMailboxes([]);
        setSelectedMailbox(null);
        return;
      }
      if (showLoading) setLoadingMailboxes(true);
      try {
        const data = await apiFetch<{ mailboxes: Mailbox[] }>(
          `/api/mailbox-proxy/mailboxes?storeId=${encodeURIComponent(selectedStoreId)}`,
        );
        const activeMailboxes = data.mailboxes.filter((mailbox) => mailbox.active);
        setMailboxes(activeMailboxes);
        setSelectedMailbox((current) => {
          if (activeMailboxes.length === 0) return null;
          if (!current) return activeMailboxes[0];
          return activeMailboxes.find((mailbox) => mailbox.id === current.id) ?? activeMailboxes[0];
        });
      } catch (e) {
        if (!silent) showMailboxErrorToast(e, "Không thể tải mailboxes");
      } finally {
        if (showLoading) setLoadingMailboxes(false);
      }
    },
    [selectedStoreId],
  );

  useEffect(() => {
    void loadMailboxes();
  }, [loadMailboxes]);

  const openConversation = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const detailCacheKey = `${selectedStoreId}:${selectedMailbox.id}:${conv.id}`;
      const cachedDetail = conversationDetailCacheRef.current.get(detailCacheKey);
      setConvLoading(false);
      conversationListRequestVersionRef.current += 1;
      selectedConversationIdRef.current = conv.id;
      setSelectedConv(conv);
      setReplyContent(EMPTY_REPLY_CONTENT);
      setComposerAttachments([]);
      const detailUrl = `/api/mailbox-proxy/conversations/${conv.id}?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`;
      const applyDetail = (data: ConversationDetailResponse) => {
        if (selectedConversationIdRef.current !== conv.id) return;
        const resolvedConversation = {
          ...(data.conversation ?? conv),
          attachmentState: data.attachmentState ?? data.conversation?.attachmentState,
        };
        selectedConversationIdRef.current = resolvedConversation.id ?? conv.id;
        setSelectedConv((current) =>
          current?.id === resolvedConversation.id
            ? {
                ...resolvedConversation,
                unread: current.unread ?? resolvedConversation.unread,
              }
            : resolvedConversation,
        );
        setConversationLabelIds((resolvedConversation.labels ?? []).map((label) => label.id));
        setThreads(data.threads);
        setOptimisticReplies((current) => removePersistedOptimisticReplies(current, data.threads));
      };
      const storeCachedDetail = (data: ConversationDetailResponse) => {
        const cache = conversationDetailCacheRef.current;
        if (cache.has(detailCacheKey)) cache.delete(detailCacheKey);
        cache.set(detailCacheKey, data);
        if (cache.size > 40) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey) cache.delete(oldestKey);
        }
      };
      if (cachedDetail) {
        setDetailLoading(false);
        applyDetail(cachedDetail);
      } else {
        setDetailLoading(true);
        setThreads([]);
      }
      try {
        const data = await apiFetch<ConversationDetailResponse>(detailUrl);
        storeCachedDetail(data);
        applyDetail(data);
        if (data.attachmentState === "REPAIRING") {
          void (async () => {
            for (let attempt = 0; attempt < ATTACHMENT_REPAIR_POLL_ATTEMPTS; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, ATTACHMENT_REPAIR_POLL_DELAY_MS));
              if (selectedConversationIdRef.current !== conv.id) return;
              try {
                const refreshed = await apiFetch<ConversationDetailResponse>(detailUrl);
                storeCachedDetail(refreshed);
                applyDetail(refreshed);
                if (refreshed.attachmentState !== "REPAIRING") return;
              } catch {
                return;
              }
            }
          })();
        }
      } catch (e) {
        if (!cachedDetail) {
          toast.error(e instanceof Error ? e.message : "Khong the mo conversation");
        }
      } finally {
        setDetailLoading(false);
      }
    },
    [selectedMailbox, selectedStoreId],
  );

  const syncConversationUnreadState = useCallback(
    (convId: string, unread: boolean) => {
      let delta = 0;
      setConversations((items) =>
        items.map((item) => {
          if (item.id !== convId) return item;
          const currentUnread = item.unread ?? false;
          if (currentUnread === unread) return item;
          delta = unread ? 1 : -1;
          return { ...item, unread };
        }),
      );
      setSelectedConv((current) => (current?.id === convId ? { ...current, unread } : current));
      if (delta === 0) return;
      setSelectedMailbox((current) =>
        current
          ? {
              ...current,
              unreadCount:
                typeof current.unreadCount === "number"
                  ? Math.max(0, current.unreadCount + delta)
                  : current.unreadCount,
            }
          : current,
      );
      setMailboxes((items) =>
        items.map((item) =>
          item.id === selectedMailbox?.id
            ? {
                ...item,
                unreadCount:
                  typeof item.unreadCount === "number"
                    ? Math.max(0, item.unreadCount + delta)
                    : item.unreadCount,
              }
            : item,
        ),
      );
    },
    [selectedMailbox?.id],
  );

  const markConversationRead = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox || !conv.unread) return;
      const actionId = `read:${conv.id}`;
      if (pendingConversationActionId) return;
      setPendingConversationActionId(actionId);
      syncConversationUnreadState(conv.id, false);
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/read?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
      } catch (e) {
        syncConversationUnreadState(conv.id, true);
        toast.error(e instanceof Error ? e.message : "Khong the mark email as read");
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      pendingConversationActionId,
      selectedMailbox,
      selectedStoreId,
      syncConversationUnreadState,
    ],
  );

  const markConversationUnread = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox || conv.unread) return;
      const actionId = `unread:${conv.id}`;
      if (pendingConversationActionId) return;
      setPendingConversationActionId(actionId);
      syncConversationUnreadState(conv.id, true);
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/unread?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        toast.success("Đã chuyển email sang unread");
      } catch (e) {
        syncConversationUnreadState(conv.id, false);
        toast.error(e instanceof Error ? e.message : "Khong the mark email as unread");
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      pendingConversationActionId,
      selectedMailbox,
      selectedStoreId,
      syncConversationUnreadState,
    ],
  );

  const unarchiveConversation = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const toastId = toast.loading("Restoring to Inbox...");
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/unarchive?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        if (isInboxView) {
          setConversations((items) =>
            items.some((item) => item.id === conv.id) ? items : [conv, ...items],
          );
          setPageInfo((current) =>
            current ? { ...current, totalElements: current.totalElements + 1 } : current,
          );
        }
        toast.success("Moved back to Inbox", { id: toastId });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Khong the khoi phuc email", { id: toastId });
      }
    },
    [clearConversationPageCache, isInboxView, selectedMailbox, selectedStoreId],
  );

  const toggleStarConversation = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const currentlyStarred = (conv.labels ?? []).some(
        (label) => label.type === "STARRED" && label.state === "ACTIVE",
      );
      const nextStarred = !currentlyStarred;
      const starredLabel: MailboxLabel = labels.find((label) => label.type === "STARRED") ?? {
        id: "__starred_optimistic__",
        name: "STARRED",
        type: "STARRED",
        mutable: false,
        state: "ACTIVE",
      };
      const applyStarState = (item: Conversation, starred: boolean): Conversation => {
        const existing = (item.labels ?? []).filter((label) => label.type !== "STARRED");
        return {
          ...item,
          labels: starred ? [...existing, starredLabel] : existing,
        };
      };
      setConversations((items) =>
        items.map((item) => (item.id === conv.id ? applyStarState(item, nextStarred) : item)),
      );
      setSelectedConv((current) =>
        current?.id === conv.id ? applyStarState(current, nextStarred) : current,
      );
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/${nextStarred ? "star" : "unstar"}?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
      } catch (e) {
        setConversations((items) =>
          items.map((item) =>
            item.id === conv.id ? applyStarState(item, currentlyStarred) : item,
          ),
        );
        setSelectedConv((current) =>
          current?.id === conv.id ? applyStarState(current, currentlyStarred) : current,
        );
        toast.error(e instanceof Error ? e.message : "Khong the cap nhat star");
      }
    },
    [clearConversationPageCache, labels, selectedMailbox, selectedStoreId],
  );

  const updateLabelColor = useCallback(
    async (label: MailboxLabel, backgroundColor: string | null, textColor: string | null) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const prevBg = label.backgroundColor ?? null;
      const prevText = label.textColor ?? null;
      const patchColor = (target: MailboxLabel): MailboxLabel =>
        target.id === label.id ? { ...target, backgroundColor, textColor } : target;
      setLabels((items) => items.map(patchColor));
      setConversations((items) =>
        items.map((item) =>
          item.labels?.some((entry) => entry.id === label.id)
            ? { ...item, labels: item.labels.map(patchColor) }
            : item,
        ),
      );
      setSelectedConv((current) =>
        current?.labels?.some((entry) => entry.id === label.id)
          ? { ...current, labels: current.labels.map(patchColor) }
          : current,
      );
      try {
        await apiFetch(`/api/mailbox-proxy/labels/${encodeURIComponent(label.id)}/color`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            storeId: selectedStoreId,
            mailboxId: selectedMailbox.id,
            backgroundColor,
            textColor,
          }),
        });
        clearConversationPageCache();
      } catch (e) {
        const revertColor = (target: MailboxLabel): MailboxLabel =>
          target.id === label.id
            ? { ...target, backgroundColor: prevBg, textColor: prevText }
            : target;
        setLabels((items) => items.map(revertColor));
        setConversations((items) =>
          items.map((item) =>
            item.labels?.some((entry) => entry.id === label.id)
              ? { ...item, labels: item.labels.map(revertColor) }
              : item,
          ),
        );
        toast.error(e instanceof Error ? e.message : "Khong the doi mau label");
      }
    },
    [clearConversationPageCache, selectedMailbox, selectedStoreId],
  );

  const archiveConversation = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const actionId = `archive:${conv.id}`;
      if (pendingConversationActionId) return;
      const conversationInInbox = (conv.labels ?? []).some(
        (label) => label.type === "INBOX" && label.state === "ACTIVE",
      );
      setPendingConversationActionId(actionId);
      const toastId = toast.loading("Archiving...");
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/archive?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        if (isInboxView) {
          setConversations((items) => items.filter((item) => item.id !== conv.id));
          setSelectedConv((current) => (current?.id === conv.id ? null : current));
          if (selectedConv?.id === conv.id || selectedConversationIdRef.current === conv.id) {
            selectedConversationIdRef.current = null;
            setThreads([]);
            setReplyContent(EMPTY_REPLY_CONTENT);
            setComposerAttachments([]);
          }
          setPageInfo((current) =>
            current
              ? { ...current, totalElements: Math.max(0, current.totalElements - 1) }
              : current,
          );
        }
        if (conversationInInbox && conv.unread) {
          setSelectedMailbox((current) =>
            current
              ? {
                  ...current,
                  unreadCount:
                    typeof current.unreadCount === "number"
                      ? Math.max(0, current.unreadCount - 1)
                      : current.unreadCount,
                }
              : current,
          );
          setMailboxes((items) =>
            items.map((item) =>
              item.id === selectedMailbox.id
                ? {
                    ...item,
                    unreadCount:
                      typeof item.unreadCount === "number"
                        ? Math.max(0, item.unreadCount - 1)
                        : item.unreadCount,
                  }
                : item,
            ),
          );
        }
        toast.success("Conversation archived", {
          id: toastId,
          action: {
            label: "Undo",
            onClick: () => {
              void unarchiveConversation(conv);
            },
          },
        });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Khong the archive email", { id: toastId });
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      isInboxView,
      pendingConversationActionId,
      selectedMailbox,
      selectedConv?.id,
      selectedStoreId,
      unarchiveConversation,
    ],
  );

  const reportConversationSpam = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      if (!window.confirm("Report this email as spam?")) return;
      const actionId = `spam:${conv.id}`;
      if (pendingConversationActionId) return;
      setPendingConversationActionId(actionId);
      const toastId = toast.loading("Reporting spam...");
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/report-spam?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        setConversations((items) => items.filter((item) => item.id !== conv.id));
        setSelectedConv((current) => (current?.id === conv.id ? null : current));
        if (selectedConv?.id === conv.id || selectedConversationIdRef.current === conv.id) {
          selectedConversationIdRef.current = null;
          setThreads([]);
          setReplyContent(EMPTY_REPLY_CONTENT);
          setComposerAttachments([]);
        }
        setSelectedMailbox((current) =>
          current
            ? {
                ...current,
                unreadCount:
                  typeof current.unreadCount === "number" && conv.unread
                    ? Math.max(0, current.unreadCount - 1)
                    : current.unreadCount,
              }
            : current,
        );
        setMailboxes((items) =>
          items.map((item) =>
            item.id === selectedMailbox.id
              ? {
                  ...item,
                  unreadCount:
                    typeof item.unreadCount === "number" && conv.unread
                      ? Math.max(0, item.unreadCount - 1)
                      : item.unreadCount,
                }
              : item,
          ),
        );
        setPageInfo((current) =>
          current ? { ...current, totalElements: Math.max(0, current.totalElements - 1) } : current,
        );
        toast.success("Đã report spam", { id: toastId });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Khong the report spam", { id: toastId });
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      pendingConversationActionId,
      selectedMailbox,
      selectedConv?.id,
      selectedStoreId,
    ],
  );

  const deleteConversation = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      if (!window.confirm("Move this email to Trash?")) return;
      const actionId = `delete:${conv.id}`;
      if (pendingConversationActionId) return;
      setPendingConversationActionId(actionId);
      const toastId = toast.loading("Moving to Trash...");
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/delete?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        setConversations((items) => items.filter((item) => item.id !== conv.id));
        setSelectedConv((current) => (current?.id === conv.id ? null : current));
        if (selectedConv?.id === conv.id || selectedConversationIdRef.current === conv.id) {
          selectedConversationIdRef.current = null;
          setThreads([]);
          setReplyContent(EMPTY_REPLY_CONTENT);
          setComposerAttachments([]);
        }
        setSelectedMailbox((current) =>
          current
            ? {
                ...current,
                unreadCount:
                  typeof current.unreadCount === "number" && conv.unread
                    ? Math.max(0, current.unreadCount - 1)
                    : current.unreadCount,
              }
            : current,
        );
        setMailboxes((items) =>
          items.map((item) =>
            item.id === selectedMailbox.id
              ? {
                  ...item,
                  unreadCount:
                    typeof item.unreadCount === "number" && conv.unread
                      ? Math.max(0, item.unreadCount - 1)
                      : item.unreadCount,
                }
              : item,
          ),
        );
        setPageInfo((current) =>
          current ? { ...current, totalElements: Math.max(0, current.totalElements - 1) } : current,
        );
        toast.success("Moved to Trash", { id: toastId });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Khong the delete email", { id: toastId });
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      pendingConversationActionId,
      selectedMailbox,
      selectedConv?.id,
      selectedStoreId,
    ],
  );

  const skipConversationSender = useCallback(
    async (conv: Conversation) => {
      if (!selectedStoreId || !selectedMailbox) return;
      const senderEmail = conv.fromEmail || displayMailboxIdentity(conv);
      if (!window.confirm(`Future emails from ${senderEmail} will go to Spam.`)) return;
      const actionId = `skip:${conv.id}`;
      if (pendingConversationActionId) return;
      setPendingConversationActionId(actionId);
      const toastId = toast.loading("Skipping sender...");
      try {
        await apiFetch(
          `/api/mailbox-proxy/conversations/${conv.id}/skip-sender?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST" },
        );
        clearConversationPageCache();
        setConversations((items) => items.filter((item) => item.id !== conv.id));
        setSelectedConv((current) => (current?.id === conv.id ? null : current));
        if (selectedConv?.id === conv.id || selectedConversationIdRef.current === conv.id) {
          selectedConversationIdRef.current = null;
          setThreads([]);
          setReplyContent(EMPTY_REPLY_CONTENT);
          setComposerAttachments([]);
        }
        setSelectedMailbox((current) =>
          current
            ? {
                ...current,
                unreadCount:
                  typeof current.unreadCount === "number" && conv.unread
                    ? Math.max(0, current.unreadCount - 1)
                    : current.unreadCount,
              }
            : current,
        );
        setMailboxes((items) =>
          items.map((item) =>
            item.id === selectedMailbox.id
              ? {
                  ...item,
                  unreadCount:
                    typeof item.unreadCount === "number" && conv.unread
                      ? Math.max(0, item.unreadCount - 1)
                      : item.unreadCount,
                }
              : item,
          ),
        );
        setPageInfo((current) =>
          current ? { ...current, totalElements: Math.max(0, current.totalElements - 1) } : current,
        );
        toast.success("Sender skipped", { id: toastId });
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Khong the skip sender", { id: toastId });
      } finally {
        setPendingConversationActionId(null);
      }
    },
    [
      clearConversationPageCache,
      pendingConversationActionId,
      selectedMailbox,
      selectedConv?.id,
      selectedStoreId,
    ],
  );

  const loadConversations = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent ?? false;
    // Keep the list snapshot stable while reading a conversation. A reply changes
    // updatedAt and can reorder the current page before the user presses Back.
    if (selectedConversationIdRef.current) return;
    if (!selectedMailbox || !selectedStoreId) return;
    if (!labelsReady) return;
    if (!searchActive && labels.length > 0 && !effectiveSelectedLabelId) return;
    const pageSize = 25;
    const requestVersion = ++conversationListRequestVersionRef.current;
    const cacheKey = conversationPageCacheKey(currentPage, pageSize);
    const cached = conversationPageCacheRef.current.get(cacheKey);
    if (cached) {
      setConversations(cached.conversations);
      setPageInfo(cached.page);
    }
    if (!silent) setConvLoading(true);
    try {
      const qs = new URLSearchParams({
        storeId: selectedStoreId,
        mailboxId: String(selectedMailbox.id),
        page: String(currentPage),
        pageSize: String(pageSize),
      });
      if (searchActive) {
        qs.set("q", debouncedQuery.trim());
      } else if (effectiveSelectedLabelId && effectiveSelectedLabelId !== ALL_MAIL_VIEW_ID) {
        qs.set("labelId", effectiveSelectedLabelId);
      }
      const data = await apiFetch<{ conversations: Conversation[]; page: PageInfo }>(
        `/api/mailbox-proxy/conversations?${qs}`,
      );
      if (
        requestVersion !== conversationListRequestVersionRef.current ||
        selectedConversationIdRef.current
      ) {
        return;
      }
      conversationPageCacheRef.current.set(cacheKey, data);
      setConversations(data.conversations);
      setPageInfo(data.page);
      const visibleConversationIds = new Set(
        data.conversations.map((conversation) => conversation.id),
      );
      const refreshedSelected = selectedConversationIdRef.current
        ? (data.conversations.find(
            (conversation) => conversation.id === selectedConversationIdRef.current,
          ) ?? null)
        : null;
      selectedConversationIdRef.current = refreshedSelected?.id ?? null;
      setSelectedConv((current) => {
        if (!current) return current;
        if (!visibleConversationIds.has(current.id)) return null;
        return refreshedSelected && refreshedSelected.id === current.id
          ? { ...current, ...refreshedSelected }
          : current;
      });
      if (!refreshedSelected && selectedConversationIdRef.current === null) {
        setThreads((current) => (current.length > 0 ? [] : current));
        setConversationLabelIds((current) => (current.length > 0 ? [] : current));
        setReplyContent(EMPTY_REPLY_CONTENT);
      }
    } catch (e) {
      if (
        requestVersion !== conversationListRequestVersionRef.current ||
        selectedConversationIdRef.current
      ) {
        return;
      }
      if (!silent) showMailboxErrorToast(e, "Không thể tải conversations");
    } finally {
      if (requestVersion === conversationListRequestVersionRef.current) {
        setConvLoading(false);
      }
    }
  }, [
    selectedMailbox,
    selectedStoreId,
    effectiveSelectedLabelId,
    currentPage,
    labels.length,
    labelsReady,
    conversationPageCacheKey,
    searchActive,
    debouncedQuery,
  ]);

  useEffect(() => {
    clearConversationPageCache();
  }, [
    selectedStoreId,
    selectedMailbox?.id,
    effectiveSelectedLabelId,
    debouncedQuery,
    clearConversationPageCache,
  ]);

  useEffect(() => {
    if (!selectedStoreId || !selectedMailbox) {
      setLabels([]);
      setLabelsReady(false);
      setSelectedLabelId(null);
      return;
    }
    setLabelsReady(false);
    const qs = new URLSearchParams({ storeId: selectedStoreId, mailboxId: selectedMailbox.id });
    if (selectedLabelId && selectedLabelId !== ALL_MAIL_VIEW_ID) qs.set("labelId", selectedLabelId);
    apiFetch<{ labels: MailboxLabel[] }>(`/api/mailbox-proxy/labels?${qs}`)
      .then((data) => {
        setLabels(data.labels);
        const defaultInboxLabel = data.labels.find(
          (label) => label.type === "INBOX" && label.state === "ACTIVE",
        );
        setSelectedLabelId((current) => {
          if (current === ALL_MAIL_VIEW_ID) return current;
          if (current && data.labels.some((label) => label.id === current)) return current;
          return defaultInboxLabel?.id ?? null;
        });
        setLabelsReady(true);
      })
      .catch((e: Error) => {
        setLabelsReady(true);
        toast.error(e.message);
      });
  }, [selectedLabelId, selectedMailbox, selectedStoreId]);

  const chooseMailbox = (mailboxId: string) => {
    clearConversationPageCache();
    conversationDetailCacheRef.current.clear();
    setSearchQuery("");
    setDebouncedQuery("");
    const mailbox = mailboxes.find((candidate) => candidate.id === mailboxId) ?? null;
    setSelectedMailbox(mailbox);
    setLabelsReady(false);
    setSelectedLabelId(null);
    setSelectedConv(null);
    setConversationLabelIds([]);
    selectedConversationIdRef.current = null;
    setThreads([]);
    setConversations([]);
    setPageInfo(null);
    setMetricsSummary(null);
    setComposeOpen(false);
    setCurrentPage(1);
  };

  const loadResponseMetrics = useCallback(
    async (range?: { from: string; to: string }) => {
      if (!selectedStoreId || !selectedMailbox) return;
      setMetricsLoading(true);
      try {
        const fromValue = range?.from ?? metricsFrom;
        const toValue = range?.to ?? metricsTo;
        const qs = new URLSearchParams({
          storeId: selectedStoreId,
          mailboxId: selectedMailbox.id,
          from: fromValue,
          to: toValue,
        });
        const data = await apiFetch<{ summary: ResponseSummaryRow[] }>(
          `/api/mailbox-proxy/response-metrics/summary?${qs}`,
        );
        setMetricsSummary(data.summary[0] ?? null);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Không thể tải response metrics");
      } finally {
        setMetricsLoading(false);
      }
    },
    [metricsFrom, metricsTo, selectedMailbox, selectedStoreId],
  );

  useEffect(() => {
    if (metricsOpen) void loadResponseMetrics();
  }, [loadResponseMetrics, metricsOpen]);

  const createLabel = async () => {
    if (!selectedStoreId || !selectedMailbox || !newLabelName.trim()) return;
    setLabelSaving(true);
    try {
      await apiFetch("/api/mailbox-proxy/labels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: selectedStoreId,
          mailboxId: selectedMailbox.id,
          name: newLabelName.trim(),
        }),
      });
      clearConversationPageCache();
      toast.success("Đã tạo label, đang sync sang Gmail");
      setNewLabelName("");
      setLabelComposerOpen(false);
      const qs = new URLSearchParams({ storeId: selectedStoreId, mailboxId: selectedMailbox.id });
      const data = await apiFetch<{ labels: MailboxLabel[] }>(`/api/mailbox-proxy/labels?${qs}`);
      setLabels(data.labels);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Không thể tạo label");
    } finally {
      setLabelSaving(false);
    }
  };

  const refreshLabels = useCallback(async () => {
    if (!selectedStoreId || !selectedMailbox) return;
    const qs = new URLSearchParams({ storeId: selectedStoreId, mailboxId: selectedMailbox.id });
    if (selectedLabelId) qs.set("labelId", selectedLabelId);
    const data = await apiFetch<{ labels: MailboxLabel[] }>(`/api/mailbox-proxy/labels?${qs}`);
    setLabels(data.labels);
  }, [selectedLabelId, selectedMailbox, selectedStoreId]);

  useEffect(() => {
    if (!labels.some((label) => label.state.startsWith("PENDING"))) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      void refreshLabels().catch((e: Error) => {
        if (!isNetworkFetchError(e)) toast.error(e.message);
      });
    }, 2_000);
    return () => clearInterval(timer);
  }, [labels, refreshLabels]);

  const renameLabel = async (label: MailboxLabel) => {
    if (!selectedStoreId || !selectedMailbox || !label.mutable) return;
    const name = window.prompt("Rename Gmail label", label.name)?.trim();
    if (!name || name === label.name) return;
    setLabelSaving(true);
    try {
      await apiFetch(`/api/mailbox-proxy/labels/${label.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storeId: selectedStoreId, mailboxId: selectedMailbox.id, name }),
      });
      clearConversationPageCache();
      toast.success("Đang đổi tên label trên Gmail");
      await refreshLabels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Không thể đổi tên label");
    } finally {
      setLabelSaving(false);
    }
  };

  const deleteLabel = async (label: MailboxLabel) => {
    if (!selectedStoreId || !selectedMailbox || !label.mutable) return;
    const affected = label.conversationCount ?? 0;
    if (!window.confirm(`Delete "${label.name}"? Label này đang gắn với ${affected} conversation.`))
      return;
    setLabelSaving(true);
    try {
      const qs = new URLSearchParams({ storeId: selectedStoreId, mailboxId: selectedMailbox.id });
      await apiFetch(`/api/mailbox-proxy/labels/${label.id}?${qs}`, { method: "DELETE" });
      clearConversationPageCache();
      if (selectedLabelId === label.id) setSelectedLabelId(null);
      setConversationLabelIds((ids) => ids.filter((id) => id !== label.id));
      toast.success("Đang xóa label khỏi Gmail");
      await refreshLabels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Không thể xóa label");
    } finally {
      setLabelSaving(false);
    }
  };

  const saveConversationLabels = async (
    targetConversation: Conversation | null = selectedConv,
    targetLabelIds = conversationLabelIds,
  ) => {
    if (!targetConversation || !selectedStoreId || !selectedMailbox) return;
    const assignableLabelIds = new Set(
      labels
        .filter((label) => label.type === "USER" && label.mutable && label.state === "ACTIVE")
        .map((label) => label.id),
    );
    const safeLabelIds = targetLabelIds.filter((id) => assignableLabelIds.has(id));
    setConversationLabelsSaving(true);
    try {
      const data = await apiFetch<{ state: string }>(
        `/api/mailbox-proxy/conversations/${targetConversation.id}/labels`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            storeId: selectedStoreId,
            mailboxId: selectedMailbox.id,
            labelIds: safeLabelIds,
          }),
        },
      );
      clearConversationPageCache();
      toast.success(
        data.state === "PENDING" ? "Đang sync labels sang Gmail" : "Labels đã được lưu",
      );
      const nextLabels = labels.filter((label) => safeLabelIds.includes(label.id));
      setConversations((items) =>
        items.map((item) =>
          item.id === targetConversation.id ? { ...item, labels: nextLabels } : item,
        ),
      );
      setSelectedConv((current) =>
        current?.id === targetConversation.id ? { ...current, labels: nextLabels } : current,
      );
      if (selectedConv?.id === targetConversation.id) setConversationLabelIds(safeLabelIds);
      void loadConversations();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Không thể cập nhật labels");
    } finally {
      setConversationLabelsSaving(false);
    }
  };

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      void loadConversations({ silent: true });
      void loadMailboxes(false, true);
    }, POLL_INTERVAL);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [loadConversations, loadMailboxes]);

  useEffect(() => {
    return () => {
      for (const timer of replyJobTimersRef.current.values()) clearTimeout(timer);
      replyJobTimersRef.current.clear();
    };
  }, []);

  const updateReplyCard = useCallback(
    (
      job: ActiveReplyJob,
      status: ReplyJobStatus,
      error?: string,
      gmailMessageId?: string,
      confirmationStatus?: OptimisticReplyConfirmationStatus,
    ) => {
      setOptimisticReplies((current) => {
        const updated = updateOptimisticReplyStatus(
          current,
          job.optimisticThreadId,
          status,
          error,
          confirmationStatus,
        );
        return updated.map((reply) =>
          String(reply.id) === job.optimisticThreadId && gmailMessageId
            ? { ...reply, gmailMessageId }
            : reply,
        );
      });
    },
    [],
  );

  const persistPendingReplySnapshot = useCallback((snapshot: PendingReplySnapshot<Thread>) => {
    try {
      window.sessionStorage.setItem(
        PENDING_REPLY_STORAGE_KEY,
        serializePendingReplySnapshot(snapshot),
      );
    } catch {
      // Pending UI state is best-effort; the server-side job remains authoritative.
    }
  }, []);

  const clearPendingReplySnapshot = useCallback((jobId?: string) => {
    try {
      const raw = window.sessionStorage.getItem(PENDING_REPLY_STORAGE_KEY);
      const snapshot = raw ? parsePendingReplySnapshot<Thread>(raw) : null;
      if (!jobId || !snapshot || snapshot.job.jobId === jobId) {
        window.sessionStorage.removeItem(PENDING_REPLY_STORAGE_KEY);
      }
    } catch {
      window.sessionStorage.removeItem(PENDING_REPLY_STORAGE_KEY);
    }
  }, []);

  const updatePendingReplySnapshot = useCallback(
    (
      job: ActiveReplyJob,
      status: ReplyJobStatus,
      error?: string,
      confirmationStatus?: OptimisticReplyConfirmationStatus,
      gmailMessageId?: string,
    ) => {
      try {
        const raw = window.sessionStorage.getItem(PENDING_REPLY_STORAGE_KEY);
        const snapshot = raw ? parsePendingReplySnapshot<Thread>(raw) : null;
        if (!snapshot || snapshot.job.jobId !== job.jobId) return;
        persistPendingReplySnapshot(
          updatePendingReplySnapshotStatus(
            snapshot,
            status,
            error,
            confirmationStatus,
            gmailMessageId,
          ),
        );
      } catch {
        // The server-side jobs remain authoritative when browser storage is unavailable.
      }
    },
    [persistPendingReplySnapshot],
  );

  const pollReplyJob = useCallback(
    async (job: ActiveReplyJob) => {
      const schedulePoll = (delayMs: number, nextJob: ActiveReplyJob = job) => {
        const previousTimer = replyJobTimersRef.current.get(job.jobId);
        if (previousTimer) clearTimeout(previousTimer);
        const timer = setTimeout(() => {
          if (replyJobTimersRef.current.get(job.jobId) === timer) {
            replyJobTimersRef.current.delete(job.jobId);
          }
          void pollReplyJob(nextJob);
        }, delayMs);
        replyJobTimersRef.current.set(job.jobId, timer);
      };
      const removeActiveJob = () => {
        setActiveReplyJobs((current) => current.filter((item) => item.jobId !== job.jobId));
        const timer = replyJobTimersRef.current.get(job.jobId);
        if (timer) clearTimeout(timer);
        replyJobTimersRef.current.delete(job.jobId);
      };
      if (Date.now() - job.startedAt > 15 * 60_000) {
        const trackingLoss = resolveReplyTrackingLoss(Boolean(job.smtpAccepted));
        removeActiveJob();
        setReplyDeliveryJobId((current) => (current === job.jobId ? null : current));
        updateReplyCard(
          job,
          trackingLoss.status,
          trackingLoss.error,
          undefined,
          trackingLoss.confirmationStatus,
        );
        clearPendingReplySnapshot(job.jobId);
        if (trackingLoss.status === "SENT") toast.warning(trackingLoss.error);
        else toast.error(trackingLoss.error);
        return;
      }
      try {
        const data = await apiFetch<{
          status: MailboxReplyDeliveryStatus;
          confirmationStatus?: OptimisticReplyConfirmationStatus;
          errorCode?: string;
          errorMessage?: string;
          gmailMessageId?: string;
        }>(
          `/api/mailbox-proxy/conversations/${encodeURIComponent(job.conversationId)}/threads/${encodeURIComponent(job.jobId)}?storeId=${encodeURIComponent(job.storeId)}&mailboxId=${encodeURIComponent(job.mailboxId)}`,
        );
        if (data.status === "QUEUED" || data.status === "SENDING") {
          updateReplyCard(job, data.status);
          schedulePoll(1_500);
          return;
        }

        if (data.status === "SENT") {
          const acceptedJob: ActiveReplyJob = { ...job, smtpAccepted: true };
          const confirmationStatus = data.confirmationStatus ?? "CONFIRMED";
          const confirmationWarning =
            confirmationStatus === "UNKNOWN"
              ? (data.errorMessage ?? GMAIL_CONFIRMATION_WARNING)
              : undefined;
          updateReplyCard(
            job,
            "SENT",
            confirmationWarning,
            data.gmailMessageId,
            confirmationStatus,
          );
          updatePendingReplySnapshot(
            acceptedJob,
            "SENT",
            confirmationWarning,
            confirmationStatus,
            data.gmailMessageId,
          );
          setReplyDeliveryJobId((current) => (current === job.jobId ? null : current));
          if (!replyDeliveryNotifiedRef.current.has(job.jobId)) {
            replyDeliveryNotifiedRef.current.add(job.jobId);
            toast.success("Email sent");
          }
          if (confirmationStatus === "PENDING") {
            setActiveReplyJobs((current) =>
              current.map((item) => (item.jobId === job.jobId ? acceptedJob : item)),
            );
            schedulePoll(1_500, acceptedJob);
            return;
          }
          removeActiveJob();
          clearPendingReplySnapshot(job.jobId);
          if (confirmationStatus === "UNKNOWN") {
            toast.warning(confirmationWarning ?? GMAIL_CONFIRMATION_WARNING);
            return;
          }
          return;
        }
        if (data.status === "UNKNOWN") {
          removeActiveJob();
          setReplyDeliveryJobId((current) => (current === job.jobId ? null : current));
          updateReplyCard(job, "UNKNOWN", data.errorMessage);
          clearPendingReplySnapshot(job.jobId);
          toast.error(
            "Reply may have been accepted, but Gmail readback did not confirm it. Check Sent before retrying.",
          );
          return;
        }
        removeActiveJob();
        setReplyDeliveryJobId((current) => (current === job.jobId ? null : current));
        updateReplyCard(job, "FAILED", data.errorMessage);
        clearPendingReplySnapshot(job.jobId);
        toast.error(data.errorMessage || "Reply failed. Nothing was sent.");
      } catch (error) {
        // A transient status request failure should not turn a successful send
        // into a duplicate retry from the composer.
        if (error instanceof Error && error.message === "Reply job not found") {
          const trackingLoss = resolveReplyTrackingLoss(Boolean(job.smtpAccepted));
          removeActiveJob();
          setReplyDeliveryJobId((current) => (current === job.jobId ? null : current));
          updateReplyCard(
            job,
            trackingLoss.status,
            trackingLoss.error,
            undefined,
            trackingLoss.confirmationStatus,
          );
          clearPendingReplySnapshot(job.jobId);
          if (trackingLoss.status === "SENT") toast.warning(trackingLoss.error);
          else toast.error(trackingLoss.error);
          return;
        }
        schedulePoll(2_000);
      }
    },
    [
      clearPendingReplySnapshot,
      updatePendingReplySnapshot,
      updateReplyCard,
    ],
  );

  useEffect(() => {
    if (!selectedStoreId || restoredPendingReplyRef.current) return;
    restoredPendingReplyRef.current = true;
    try {
      const raw = window.sessionStorage.getItem(PENDING_REPLY_STORAGE_KEY);
      const snapshot = raw ? parsePendingReplySnapshot<Thread>(raw) : null;
      if (!snapshot) {
        if (raw) window.sessionStorage.removeItem(PENDING_REPLY_STORAGE_KEY);
        return;
      }
      if (snapshot.job.storeId !== selectedStoreId) {
        window.sessionStorage.removeItem(PENDING_REPLY_STORAGE_KEY);
        return;
      }
      setOptimisticReplies([snapshot.reply]);
      setActiveReplyJobs([snapshot.job]);
      setReplyDeliveryJobId(snapshot.reply.optimisticStatus === "SENT" ? null : snapshot.job.jobId);
      setRestoredReplyConversationId(snapshot.job.conversationId);
      void pollReplyJob(snapshot.job);
    } catch {
      window.sessionStorage.removeItem(PENDING_REPLY_STORAGE_KEY);
    }
  }, [pollReplyJob, selectedStoreId]);

  useEffect(() => {
    if (
      !restoredReplyConversationId ||
      selectedConv ||
      !selectedStoreId ||
      !selectedMailbox ||
      !pageInfo ||
      convLoading
    )
      return;
    const conversation = conversations.find((item) => item.id === restoredReplyConversationId);
    const optimisticReply = optimisticReplies.find(
      (reply) => reply.conversationId === restoredReplyConversationId,
    );
    const fallbackConversation: Conversation = {
      id: restoredReplyConversationId,
      mailboxId: selectedMailbox.id,
      number: "",
      subject: optimisticReply?.subject ?? "Reply in progress",
      status: "active",
      updatedAt: optimisticReply?.createdAt ?? new Date().toISOString(),
      createdAt: optimisticReply?.createdAt ?? new Date().toISOString(),
      articleCount: 0,
    };
    setRestoredReplyConversationId(null);
    void openConversation(conversation ?? fallbackConversation);
  }, [
    convLoading,
    conversations,
    openConversation,
    optimisticReplies,
    pageInfo,
    restoredReplyConversationId,
    selectedConv,
    selectedMailbox,
    selectedStoreId,
  ]);

  const sendReply = async () => {
    if (
      !selectedConv ||
      !replyContent.text.trim() ||
      !selectedStoreId ||
      !selectedMailbox ||
      replyDeliveryJobId
    )
      return;
    setSending(true);
    const toastId = toast.loading("Queuing reply...");
    const queuedReplyContent = replyContent;
    const queuedComposerAttachments = composerAttachments;
    const optimisticThreadId = `optimistic-reply-${crypto.randomUUID()}`;
    const optimisticReply: Thread = {
      id: optimisticThreadId,
      conversationId: selectedConv.id,
      subject: selectedConv.subject,
      body: replyContent.html || replyContent.text.trim(),
      contentType: replyContent.html ? "text/html" : "text/plain",
      from: selectedMailbox.email,
      to: "",
      cc: "",
      type: "app_reply",
      sender: selectedMailbox.email,
      internal: false,
      hidden: false,
      displayType: "app_reply",
      attachments: composerAttachments.map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        size: String(attachment.byteSize),
        url: attachment.url,
      })),
      createdAt: new Date().toISOString(),
      optimistic: true,
      optimisticStatus: "QUEUED",
    };
    setOptimisticReplies((current) => [...current, optimisticReply]);
    const jobContext = {
      conversationId: selectedConv.id,
      storeId: selectedStoreId,
      mailboxId: selectedMailbox.id,
      optimisticThreadId,
    };
    try {
      const data = await apiFetch<{ jobId: string; status: MailboxReplyDeliveryStatus }>(
        `/api/mailbox-proxy/conversations/${selectedConv.id}/threads?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            text: replyContent.text.trim(),
            html: replyContent.html || undefined,
            attachmentIds: composerAttachments.map((attachment) => attachment.id),
          }),
        },
      );
      if (!data.jobId) throw new Error("Reply queue did not return a job id");
      const job: ActiveReplyJob = { ...jobContext, jobId: data.jobId, startedAt: Date.now() };
      setActiveReplyJobs((current) => [...current, job]);
      setReplyDeliveryJobId(job.jobId);
      setReplyContent(EMPTY_REPLY_CONTENT);
      setComposerAttachments([]);
      updateReplyCard(job, data.status);
      persistPendingReplySnapshot({
        job,
        reply: { ...optimisticReply, optimisticStatus: data.status },
      });
      toast.success("Reply queued", { id: toastId });
      void pollReplyJob(job);
    } catch (e) {
      clearPendingReplySnapshot();
      setReplyContent(queuedReplyContent);
      setComposerAttachments(queuedComposerAttachments);
      setOptimisticReplies((current) =>
        updateOptimisticReplyStatus(
          current,
          optimisticThreadId,
          "FAILED",
          e instanceof Error ? e.message : "Unable to queue reply",
        ),
      );
      toast.error(e instanceof Error ? e.message : "Khong the queue reply", { id: toastId });
    } finally {
      setSending(false);
    }
  };

  const saveInternalNote = async (text: string) => {
    if (!selectedConv || !selectedStoreId || !selectedMailbox || !text.trim()) return;
    const data = await apiFetch<{ note: Thread }>(
      `/api/mailbox-proxy/conversations/${selectedConv.id}/internal-notes?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.trim() }),
      },
    );
    setThreads((items) => [...items, data.note]);
    const notePreview = {
      id: String(data.note.id),
      body: data.note.body,
      createdAt: data.note.createdAt,
    };
    setConversations((items) =>
      items.map((item) =>
        item.id === selectedConv.id
          ? { ...item, internalNotes: [notePreview, ...(item.internalNotes ?? [])] }
          : item,
      ),
    );
    setSelectedConv((current) =>
      current?.id === selectedConv.id
        ? { ...current, internalNotes: [notePreview, ...(current.internalNotes ?? [])] }
        : current,
    );
    toast.success("Internal note saved");
  };

  const uploadComposerAttachments = async (files: File[]) => {
    if (!selectedConv || !selectedStoreId || !selectedMailbox || files.length === 0) return;
    setUploadingAttachment(true);
    try {
      const uploaded: ComposerAttachment[] = [];
      for (const file of files) {
        const form = new FormData();
        form.set("file", file);
        const data = await apiFetch<{ attachment: ComposerAttachment }>(
          `/api/mailbox-proxy/conversations/${selectedConv.id}/attachments?storeId=${encodeURIComponent(selectedStoreId)}&mailboxId=${encodeURIComponent(selectedMailbox.id)}`,
          { method: "POST", body: form },
        );
        uploaded.push(data.attachment);
      }
      setComposerAttachments((items) => [...items, ...uploaded]);
      toast.success(
        uploaded.length === 1 ? "Attachment uploaded" : `${uploaded.length} attachments uploaded`,
      );
    } catch (e) {
      showMailboxErrorToast(e, "Không thể upload attachment");
    } finally {
      setUploadingAttachment(false);
    }
  };

  const uploadComposerAttachment = async (file: File) => {
    await uploadComposerAttachments([file]);
  };

  const displayedThreads = useMemo(
    () =>
      mergeOptimisticReplies(
        threads,
        optimisticReplies.filter((reply) => reply.conversationId === selectedConv?.id),
      ),
    [optimisticReplies, selectedConv?.id, threads],
  );

  return (
    <main className="mailbox-page-shell" style={pageShell}>
      <header style={topHeader}>
        <div style={headerTopRow}>
          {!readingConversation ? (
            <div style={headerBrand}>
              <h1 style={pageTitle}>Mailboxes</h1>
              <p style={pageSubtitle}>Manage support mailboxes and customer conversations</p>
            </div>
          ) : null}
          {selectedMailbox ? (
            <div style={searchBarRow}>
              <Search size={20} strokeWidth={2.2} style={searchBarIcon} />
              <input
                type="text"
                value={searchQuery}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  setSearchQuery(nextValue);
                  if (nextValue.trim() && selectedConversationIdRef.current) {
                    setSelectedConv(null);
                    selectedConversationIdRef.current = null;
                    setThreads([]);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    if (selectedConversationIdRef.current) {
                      setSelectedConv(null);
                      selectedConversationIdRef.current = null;
                      setThreads([]);
                    }
                    setDebouncedQuery(searchQuery);
                    setCurrentPage(1);
                  }
                }}
                placeholder="Search email, sender, subject or content..."
                aria-label="Search subject or content"
                style={searchBarInput}
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery("");
                    setDebouncedQuery("");
                  }}
                  style={searchBarClearButton}
                  aria-label="Clear search"
                >
                  <X size={14} />
                </button>
              ) : null}
            </div>
          ) : null}
          <div style={headerActions}>
            {selectedStoreId && selectedMailbox ? (
              <button type="button" style={manageButton} onClick={() => setMetricsOpen(true)}>
                <BarChart3 size={16} /> Response metrics
              </button>
            ) : null}
            <button
              type="button"
              style={manageButtonPrimary}
              onClick={() => router.push("/stores")}
            >
              <Settings size={16} /> Manage stores
            </button>
          </div>
        </div>
        <div style={storeSwitcherRow}>
          <StoreMenu
            stores={stores}
            mailboxes={mailboxes}
            selectedStore={selectedStore}
            selectedMailbox={selectedMailbox}
            unread={mailboxUnreadCount}
            compact={readingConversation}
            onChoose={chooseStore}
            onChooseMailbox={chooseMailbox}
          />
        </div>
      </header>

      {metricsOpen && selectedMailbox ? (
        <ResponseMetricsModal
          mailboxEmail={selectedMailbox.email}
          from={metricsFrom}
          to={metricsTo}
          summary={metricsSummary}
          loading={metricsLoading}
          onFrom={setMetricsFrom}
          onTo={setMetricsTo}
          onApply={() => loadResponseMetrics()}
          onClose={() => setMetricsOpen(false)}
        />
      ) : null}

      {selectedStoreId && selectedMailbox ? (
        <NewMessageComposer
          key={selectedMailbox.id}
          open={composeOpen}
          storeId={selectedStoreId}
          mailbox={selectedMailbox}
          onClose={() => setComposeOpen(false)}
        />
      ) : null}

      {!selectedStoreId ? (
        <EmptyWorkspace
          title="Choose a store to open its mailbox"
          text="Select a store from the switcher above to view active mailboxes and conversations."
        />
      ) : loadingMailboxes ? (
        <EmptyWorkspace loading title="Loading mailboxes" text="Checking store mailbox status." />
      ) : mailboxes.length === 0 ? (
        <EmptyWorkspace
          title={`Store "${selectedStore?.name ?? "selected"}" has no active mailbox`}
          text="Connect a mailbox in Mailbox Config to start receiving and replying to customer email."
          action={
            <button
              type="button"
              style={primaryButton}
              onClick={() => router.push("/admin/mailboxes")}
            >
              <Plus size={16} /> Add mailbox
            </button>
          }
        />
      ) : !selectedMailbox ? (
        <EmptyWorkspace
          loading
          title="Loading mailbox"
          text="Selecting the default mailbox for this store."
        />
      ) : (
        <>
          <section className="mailbox-layout" style={inboxGridStyle}>
            <FilterRail
              selectedMailbox={selectedMailbox}
              inboxUnreadCount={mailboxUnreadCount}
              labels={labels}
              selectedLabelId={searchActive ? null : effectiveSelectedLabelId}
              labelComposerOpen={labelComposerOpen}
              newLabelName={newLabelName}
              labelSaving={labelSaving}
              collapsed={railCollapsed}
              onCompose={() => setComposeOpen(true)}
              onToggleCollapsed={() => setRailCollapsed((value) => !value)}
              onLabel={(labelId) => {
                setSelectedLabelId(labelId);
                setSearchQuery("");
                setDebouncedQuery("");
                setCurrentPage(1);
                setSelectedConv(null);
                selectedConversationIdRef.current = null;
                setThreads([]);
              }}
              onOpenLabelComposer={() => setLabelComposerOpen(true)}
              onCloseLabelComposer={() => {
                setLabelComposerOpen(false);
                setNewLabelName("");
              }}
              onNewLabelName={setNewLabelName}
              onCreateLabel={() => void createLabel()}
              onRenameLabel={(label) => void renameLabel(label)}
              onDeleteLabel={(label) => void deleteLabel(label)}
              onUpdateLabelColor={(label, bg, text) => void updateLabelColor(label, bg, text)}
            />

            <ConversationList
              conversations={conversations}
              selectedId={selectedConv?.id ?? null}
              hidden={readingConversation}
              title={
                searchActive
                  ? `Search results for "${debouncedQuery.trim()}"`
                  : conversationListTitle
              }
              total={searchActive ? totalConversations : isInboxView ? null : totalConversations}
              loading={convLoading}
              currentPage={currentPage}
              pageInfo={pageInfo}
              labels={labels}
              labelsSaving={conversationLabelsSaving}
              pendingActionId={pendingConversationActionId}
              onOpen={(conversation) => {
                void (async () => {
                  await openConversation(
                    conversation.unread ? { ...conversation, unread: false } : conversation,
                  );
                  if (conversation.unread) await markConversationRead(conversation);
                })();
              }}
              onSaveLabels={(conversation, labelIds) =>
                void saveConversationLabels(conversation, labelIds)
              }
              onMarkRead={(conversation) => void markConversationRead(conversation)}
              onMarkUnread={(conversation) => void markConversationUnread(conversation)}
              onToggleStar={(conversation) => void toggleStarConversation(conversation)}
              onArchive={(conversation) => void archiveConversation(conversation)}
              onReportSpam={(conversation) => void reportConversationSpam(conversation)}
              onDelete={(conversation) => void deleteConversation(conversation)}
              onSkipSender={(conversation) => void skipConversationSender(conversation)}
              onRefresh={() => void loadConversations()}
              onPage={setCurrentPage}
            />

            {selectedConv ? (
              <ConversationDetail
                conversation={selectedConv}
                threads={displayedThreads}
                mailboxEmail={selectedMailbox.email}
                loading={detailLoading}
                labels={labels}
                replyContent={replyContent}
                sending={sending}
                replyPending={Boolean(replyDeliveryJobId)}
                replyStatus={
                  replyDeliveryJobId
                    ? optimisticReplies.find(
                        (reply) =>
                          String(reply.id) ===
                          activeReplyJobs.find((job) => job.jobId === replyDeliveryJobId)
                            ?.optimisticThreadId,
                      )?.optimisticStatus
                    : undefined
                }
                composerAttachments={composerAttachments}
                uploadingAttachment={uploadingAttachment}
                selectedLabelIds={conversationLabelIds}
                labelsSaving={conversationLabelsSaving}
                pendingActionId={pendingConversationActionId}
                onReplyContent={setReplyContent}
                onSend={() => void sendReply()}
                onSaveInternalNote={(text) => void saveInternalNote(text)}
                onUploadAttachment={(file) => void uploadComposerAttachment(file)}
                onPasteAttachments={(files) => void uploadComposerAttachments(files)}
                onRemoveAttachment={(attachmentId) => {
                  setComposerAttachments((items) =>
                    items.filter((attachment) => attachment.id !== attachmentId),
                  );
                }}
                onOpenSent={() => {
                  const sentLabel = labels.find(
                    (label) => label.type === "SENT" && label.state === "ACTIVE",
                  );
                  if (!sentLabel) {
                    toast.error("Sent label is unavailable");
                    return;
                  }
                  clearConversationPageCache();
                  setSelectedLabelId(sentLabel.id);
                  setSearchQuery("");
                  setDebouncedQuery("");
                  setCurrentPage(1);
                  setSelectedConv(null);
                  selectedConversationIdRef.current = null;
                  setThreads([]);
                }}
                onMarkUnread={() => {
                  if (!selectedConv) return;
                  const target = selectedConv;
                  conversationListRequestVersionRef.current += 1;
                  setConvLoading(false);
                  setSelectedConv(null);
                  selectedConversationIdRef.current = null;
                  setThreads([]);
                  void markConversationUnread(target);
                }}
                onToggleStar={() => {
                  if (selectedConv) void toggleStarConversation(selectedConv);
                }}
                onArchive={(conversation) => void archiveConversation(conversation)}
                onReportSpam={() => {
                  if (selectedConv) void reportConversationSpam(selectedConv);
                }}
                onDelete={() => {
                  if (selectedConv) void deleteConversation(selectedConv);
                }}
                onToggleLabel={(labelId) => {
                  setConversationLabelIds((ids) =>
                    ids.includes(labelId) ? ids.filter((id) => id !== labelId) : [...ids, labelId],
                  );
                }}
                onSaveLabels={() => void saveConversationLabels()}
                onBack={() => {
                  conversationListRequestVersionRef.current += 1;
                  setConvLoading(false);
                  setSelectedConv(null);
                  selectedConversationIdRef.current = null;
                  setThreads([]);
                }}
              />
            ) : null}
          </section>
        </>
      )}
    </main>
  );
}

function StoreMenu({
  stores,
  mailboxes,
  selectedStore,
  selectedMailbox,
  unread,
  compact,
  onChoose,
  onChooseMailbox,
}: {
  stores: StoreOption[];
  mailboxes: Mailbox[];
  selectedStore: StoreOption | null;
  selectedMailbox: Mailbox | null;
  unread: number | null;
  compact: boolean;
  onChoose: (storeId: string | null) => void;
  onChooseMailbox: (mailboxId: string) => void;
}) {
  const [storeOpen, setStoreOpen] = useState(false);
  const [mailboxOpen, setMailboxOpen] = useState(false);
  const [storeQuery, setStoreQuery] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!storeOpen && !mailboxOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setStoreOpen(false);
        setMailboxOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setStoreOpen(false);
        setMailboxOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [mailboxOpen, storeOpen]);

  const filteredStores = useMemo(() => {
    const q = storeQuery.trim().toLocaleLowerCase("en-US");
    if (!q) return stores;
    return stores.filter(
      (store) =>
        store.name.toLocaleLowerCase("en-US").includes(q) ||
        store.domain.toLocaleLowerCase("en-US").includes(q),
    );
  }, [storeQuery, stores]);

  return (
    <div
      ref={containerRef}
      style={{ ...storeMenu, ...(compact ? compactStoreMenu : {}), position: "relative" }}
    >
      <div style={storeDropdownWrap}>
        <button
          type="button"
          aria-label="Choose store"
          aria-expanded={storeOpen}
          style={storeTriggerButton}
          onClick={() => {
            setStoreOpen((value) => !value);
            setMailboxOpen(false);
            setStoreQuery("");
          }}
        >
          <span style={storeAvatar}>{initials(selectedStore?.name ?? "ST")}</span>
          <span style={storeTriggerName}>{selectedStore?.name ?? "Choose store"}</span>
          <ChevronDown
            size={15}
            color="#5f6368"
            style={{
              flexShrink: 0,
              transform: storeOpen ? "rotate(180deg)" : "none",
              transition: "transform 150ms ease",
            }}
          />
        </button>

        {storeOpen ? (
          <div style={switcherPopover} role="listbox" aria-label="Stores">
            {stores.length > 5 ? (
              <div style={switcherSearchWrap}>
                <Search size={14} color="#667085" />
                <input
                  autoFocus
                  type="text"
                  value={storeQuery}
                  onChange={(event) => setStoreQuery(event.target.value)}
                  placeholder="Search store..."
                  style={switcherSearchInput}
                />
              </div>
            ) : null}
            <div style={switcherList}>
              {filteredStores.map((store) => {
                const isSelected = store.id === selectedStore?.id;
                return (
                  <button
                    key={store.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    style={{
                      ...switcherOption,
                      ...(isSelected ? switcherOptionActive : {}),
                    }}
                    onClick={() => {
                      onChoose(store.id);
                      setStoreOpen(false);
                      setStoreQuery("");
                    }}
                  >
                    <span
                      style={{
                        ...switcherOptionAvatar,
                        ...(isSelected ? switcherOptionAvatarActive : {}),
                      }}
                    >
                      {initials(store.name)}
                    </span>
                    <span style={switcherOptionText}>
                      <span style={switcherOptionTitle}>{store.name}</span>
                      {store.domain ? (
                        <span style={switcherOptionSub}>{store.domain}</span>
                      ) : null}
                    </span>
                    {isSelected ? <Check size={15} color="#1a73e8" style={{ flexShrink: 0 }} /> : null}
                  </button>
                );
              })}
              {filteredStores.length === 0 ? (
                <div style={switcherEmpty}>No stores found</div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <span style={switcherDivider} />

      {mailboxes.length > 1 ? (
        <div style={storeDropdownWrap}>
          <button
            type="button"
            aria-label="Choose mailbox"
            aria-expanded={mailboxOpen}
            style={mailboxTriggerButton}
            onClick={() => {
              setMailboxOpen((value) => !value);
              setStoreOpen(false);
            }}
          >
            <Mail size={14} color="#15803d" style={{ flexShrink: 0 }} />
            <span style={mailboxTriggerEmail}>{selectedMailbox?.email ?? "Choose mailbox"}</span>
            <ChevronDown
              size={14}
              color="#15803d"
              style={{
                flexShrink: 0,
                transform: mailboxOpen ? "rotate(180deg)" : "none",
                transition: "transform 150ms ease",
              }}
            />
          </button>
          {mailboxOpen ? (
            <div style={{ ...switcherPopover, minWidth: 260 }} role="listbox" aria-label="Mailboxes">
              <div style={switcherList}>
                {mailboxes.map((mailbox) => {
                  const isSelected = mailbox.id === selectedMailbox?.id;
                  return (
                    <button
                      key={mailbox.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      style={{
                        ...switcherOption,
                        ...(isSelected ? switcherOptionActive : {}),
                      }}
                      onClick={() => {
                        onChooseMailbox(mailbox.id);
                        setMailboxOpen(false);
                      }}
                    >
                      <Mail size={15} color={isSelected ? "#1a73e8" : "#667085"} style={{ flexShrink: 0 }} />
                      <span style={switcherOptionText}>
                        <span style={switcherOptionTitle}>{mailbox.email}</span>
                      </span>
                      {isSelected ? <Check size={15} color="#1a73e8" style={{ flexShrink: 0 }} /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <span style={activePill}>
          <Mail size={13} style={{ flexShrink: 0 }} />
          {selectedMailbox?.email ?? "No mailbox"}
        </span>
      )}

      <span style={unreadBlock}>
        <strong>{unread ?? "—"}</strong>
        <span>unread</span>
      </span>
    </div>
  );
}

function ResponseMetricsModal({
  mailboxEmail,
  from,
  to,
  summary,
  loading,
  onFrom,
  onTo,
  onApply,
  onClose,
}: {
  mailboxEmail: string;
  from: string;
  to: string;
  summary: ResponseSummaryRow | null;
  loading: boolean;
  onFrom: (value: string) => void;
  onTo: (value: string) => void;
  onApply: (range?: { from: string; to: string }) => void;
  onClose: () => void;
}) {
  const [preset, setPreset] = useState<"24h" | "7d" | "30d" | "custom">("custom");
  const applyPreset = (nextPreset: "24h" | "7d" | "30d") => {
    const duration = nextPreset === "24h" ? DAY_MS : nextPreset === "7d" ? 7 * DAY_MS : 30 * DAY_MS;
    const now = new Date();
    const nextFromDate = new Date(now.getTime() - duration);
    const nextFrom = isoDate(nextFromDate);
    const nextTo = isoDate(now);
    onFrom(nextFrom);
    onTo(nextTo);
    setPreset(nextPreset);
    onApply({ from: isoDateTime(nextFromDate), to: isoDateTime(now) });
  };
  return (
    <div style={modalBackdrop} role="presentation" onMouseDown={onClose}>
      <section
        style={metricsModal}
        role="dialog"
        aria-modal="true"
        aria-label="Response metrics"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div style={metricsModalHeader}>
          <div>
            <h2 style={metricsModalTitle}>Response metrics</h2>
            <p style={metricsModalSubtitle}>{mailboxEmail}</p>
          </div>
          <button
            type="button"
            style={modalCloseButton}
            onClick={onClose}
            aria-label="Close response metrics"
          >
            <X size={18} />
          </button>
        </div>

        <div style={rangeSection}>
          <span style={rangeLabel}>Select time range</span>
          <div style={rangeButtons}>
            <button
              type="button"
              style={preset === "24h" ? rangeButtonActive : rangeButton}
              onClick={() => applyPreset("24h")}
            >
              Last 24 hours
            </button>
            <button
              type="button"
              style={preset === "7d" ? rangeButtonActive : rangeButton}
              onClick={() => applyPreset("7d")}
            >
              Last 7 days
            </button>
            <button
              type="button"
              style={preset === "30d" ? rangeButtonActive : rangeButton}
              onClick={() => applyPreset("30d")}
            >
              Last 30 days
            </button>
            <button
              type="button"
              style={preset === "custom" ? rangeButtonActive : rangeButton}
              onClick={() => setPreset("custom")}
            >
              Custom <CalendarDays size={14} />
            </button>
          </div>
        </div>

        {preset === "custom" ? (
          <div style={metricsFilters}>
            <label style={fieldLabel}>
              From
              <DatePickerField value={from} onChange={onFrom} />
            </label>
            <label style={fieldLabel}>
              To
              <DatePickerField value={to} onChange={onTo} />
            </label>
            <button type="button" style={applyButton} disabled={loading} onClick={() => onApply()}>
              <RefreshCw size={16} /> {loading ? "Loading" : "Apply"}
            </button>
          </div>
        ) : null}

        <div style={metricsGrid}>
          <MetricCard
            label="Over 24h"
            value={summary?.overdueCycles ?? summary?.overdueConversations ?? 0}
            caption="response cycles breaching SLA"
          />
          <MetricCard
            label="Avg response time"
            value={formatDuration(summary?.averageResponseDurationMs)}
            caption="completed response cycles"
            tone="green"
          />
          <MetricCard
            label="Oldest pending"
            value={formatDuration(summary?.oldestPendingAgeMs)}
            caption="customer waiting longest"
          />
        </div>

        <div style={metricsBreakdown}>
          <MetricLine
            label="Total response cycles"
            value={summary?.totalCycles ?? summary?.totalConversations ?? 0}
          />
          <MetricLine
            label="Completed response cycles"
            value={summary?.completedCycles ?? summary?.repliedConversations ?? 0}
          />
          <MetricLine
            label="Pending conversations"
            value={summary?.pendingConversations ?? summary?.unrepliedConversations ?? 0}
          />
          <MetricLine
            label="SLA-breached cycles"
            value={summary?.overdueCycles ?? summary?.overdueConversations ?? 0}
          />
        </div>
      </section>
    </div>
  );
}

function DatePickerField({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [monthDate, setMonthDate] = useState(() => parseDateValue(value));
  const days = buildCalendarDays(monthDate);

  function moveMonth(delta: number) {
    setMonthDate(new Date(monthDate.getFullYear(), monthDate.getMonth() + delta, 1));
  }

  function selectDate(date: Date) {
    onChange(dateToValue(date));
    setMonthDate(date);
    setOpen(false);
  }

  return (
    <div style={datePickerWrap}>
      <button type="button" style={datePickerButton} onClick={() => setOpen((value) => !value)}>
        <span>{formatDateLabel(value)}</span>
        <CalendarDays size={15} />
      </button>
      {open ? (
        <div style={datePickerPopover}>
          <div style={datePickerHeader}>
            <button type="button" style={datePickerNavButton} onClick={() => moveMonth(-1)}>
              Prev
            </button>
            <strong>
              {monthDate.toLocaleString(undefined, { month: "long", year: "numeric" })}
            </strong>
            <button type="button" style={datePickerNavButton} onClick={() => moveMonth(1)}>
              Next
            </button>
          </div>
          <div style={datePickerGrid}>
            {["S", "M", "T", "W", "T", "F", "S"].map((day, index) => (
              <span key={`${day}-${index}`} style={datePickerWeekday}>
                {day}
              </span>
            ))}
            {days.map((day) => {
              const dayValue = dateToValue(day);
              const selected = dayValue === value;
              const muted = day.getMonth() !== monthDate.getMonth();
              return (
                <button
                  key={dayValue}
                  type="button"
                  style={{
                    ...datePickerDay,
                    ...(selected ? datePickerDaySelected : {}),
                    ...(muted ? datePickerDayMuted : {}),
                  }}
                  onClick={() => selectDate(day)}
                >
                  {day.getDate()}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function MetricCard({
  label,
  value,
  caption,
  tone = "gray",
}: {
  label: string;
  value: string | number;
  caption: string;
  tone?: "gray" | "green";
}) {
  return (
    <div style={metricCard}>
      <Clock3 size={17} color={tone === "green" ? "#22c55e" : "#64748b"} style={metricIcon} />
      <span style={metricLabel}>{label}</span>
      <strong style={metricValue}>{value}</strong>
      <small style={metricCaption}>{caption}</small>
    </div>
  );
}

function MetricLine({ label, value }: { label: string; value: number }) {
  return (
    <div style={metricLine}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function FilterRail({
  selectedMailbox,
  inboxUnreadCount,
  labels,
  selectedLabelId,
  labelComposerOpen,
  newLabelName,
  labelSaving,
  collapsed,
  onCompose,
  onToggleCollapsed,
  onLabel,
  onOpenLabelComposer,
  onCloseLabelComposer,
  onNewLabelName,
  onCreateLabel,
  onRenameLabel,
  onDeleteLabel,
  onUpdateLabelColor,
}: {
  selectedMailbox: Mailbox;
  inboxUnreadCount: number | null;
  labels: MailboxLabel[];
  selectedLabelId: string | null;
  labelComposerOpen: boolean;
  newLabelName: string;
  labelSaving: boolean;
  collapsed: boolean;
  onCompose: () => void;
  onToggleCollapsed: () => void;
  onLabel: (labelId: string | null) => void;
  onOpenLabelComposer: () => void;
  onCloseLabelComposer: () => void;
  onNewLabelName: (value: string) => void;
  onCreateLabel: () => void;
  onRenameLabel: (label: MailboxLabel) => void;
  onDeleteLabel: (label: MailboxLabel) => void;
  onUpdateLabelColor: (
    label: MailboxLabel,
    backgroundColor: string | null,
    textColor: string | null,
  ) => void;
}) {
  const inboxLabel =
    labels.find((label) => label.type === "INBOX" && label.state === "ACTIVE") ?? null;
  const starredLabel =
    labels.find((label) => label.type === "STARRED" && label.state === "ACTIVE") ?? null;
  const sentLabel =
    labels.find((label) => label.type === "SENT" && label.state === "ACTIVE") ?? null;
  const userLabels = labels.filter((label) => label.type === "USER" && label.name !== "[Gmail]");

  if (collapsed) {
    return (
      <aside style={railPanelCollapsed}>
        <button
          type="button"
          style={railCollapseButton}
          onClick={onToggleCollapsed}
          aria-label="Expand mailbox filters"
        >
          <ArrowLeft size={16} style={{ transform: "rotate(180deg)" }} />
        </button>
        <button
          type="button"
          style={{ ...railIconButton, ...railComposeIconButton }}
          title="Compose"
          aria-label="Compose new message"
          onClick={onCompose}
        >
          <Pencil size={17} />
        </button>
        <button type="button" style={railIconButton} title={selectedMailbox.email}>
          <Mail size={16} />
        </button>
        <button
          type="button"
          style={{
            ...railIconButton,
            ...(selectedLabelId === inboxLabel?.id ? railIconButtonActive : {}),
          }}
          title="Inbox"
          onClick={inboxLabel ? () => onLabel(inboxLabel.id) : undefined}
        >
          <Inbox size={16} />
        </button>
        {starredLabel ? (
          <button
            type="button"
            style={{
              ...railIconButton,
              ...(selectedLabelId === starredLabel.id ? railIconButtonActive : {}),
            }}
            title="Starred"
            onClick={() => onLabel(starredLabel.id)}
          >
            <Star size={16} />
          </button>
        ) : null}
        {sentLabel ? (
          <button
            type="button"
            style={{
              ...railIconButton,
              ...(selectedLabelId === sentLabel.id ? railIconButtonActive : {}),
            }}
            title="Sent"
            onClick={() => onLabel(sentLabel.id)}
          >
            <Send size={16} />
          </button>
        ) : null}
        <button
          type="button"
          style={{
            ...railIconButton,
            ...(selectedLabelId === ALL_MAIL_VIEW_ID ? railIconButtonActive : {}),
          }}
          title="All Mail"
          onClick={() => onLabel(ALL_MAIL_VIEW_ID)}
        >
          <Layers size={16} />
        </button>
        {userLabels.map((label) => {
          const colors = resolveLabelColors(label);
          return (
            <button
              key={label.id}
              type="button"
              disabled={label.state !== "ACTIVE"}
              style={{
                ...railDotButton,
                ...(selectedLabelId === label.id ? railIconButtonActive : {}),
              }}
              title={label.name}
              onClick={label.state === "ACTIVE" ? () => onLabel(label.id) : undefined}
            >
              <span style={{ ...labelTreeDot, background: colors.dotColor }} />
            </button>
          );
        })}
      </aside>
    );
  }

  return (
    <aside style={railPanel}>
      <RailHeader
        title="Mailbox"
        action={
          <button
            type="button"
            style={railHeaderButton}
            onClick={onToggleCollapsed}
            aria-label="Collapse mailbox filters"
          >
            <ArrowLeft size={15} />
          </button>
        }
      />
      <button type="button" style={railComposeButton} onClick={onCompose}>
        <Pencil size={17} />
        Compose
      </button>
      <button
        type="button"
        style={{
          ...smallButton,
          width: "calc(100% - 16px)",
          margin: "0 8px 14px",
          justifyContent: "flex-start",
        }}
      >
        <Mail size={14} /> {selectedMailbox.email}
      </button>
      <RailHeader title="Views" />
      <RailButton
        active={selectedLabelId === inboxLabel?.id}
        icon={<Inbox size={16} />}
        label="Inbox"
        count={inboxUnreadCount ?? undefined}
        onClick={inboxLabel ? () => onLabel(inboxLabel.id) : undefined}
      />
      {starredLabel ? (
        <RailButton
          active={selectedLabelId === starredLabel.id}
          icon={<Star size={16} />}
          label="Starred"
          onClick={() => onLabel(starredLabel.id)}
        />
      ) : null}
      {sentLabel ? (
        <RailButton
          active={selectedLabelId === sentLabel.id}
          icon={<Send size={16} />}
          label="Sent"
          onClick={() => onLabel(sentLabel.id)}
        />
      ) : null}
      <RailButton
        active={selectedLabelId === ALL_MAIL_VIEW_ID}
        icon={<Layers size={16} />}
        label="All Mail"
        onClick={() => onLabel(ALL_MAIL_VIEW_ID)}
      />
      <RailHeader title="Response labels" />
      {userLabels.map((label) => (
        <LabelListRow
          key={label.id}
          label={label}
          selectedLabelId={selectedLabelId}
          labelSaving={labelSaving}
          onLabel={onLabel}
          onRenameLabel={onRenameLabel}
          onDeleteLabel={onDeleteLabel}
          onUpdateLabelColor={onUpdateLabelColor}
        />
      ))}
      {labelComposerOpen ? (
        <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
          <input
            autoFocus
            value={newLabelName}
            onChange={(event) => onNewLabelName(event.target.value)}
            placeholder="Label name"
            style={{ ...replyTextarea, minHeight: 34, height: 34, padding: "0.45rem 0.6rem" }}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={labelSaving || !newLabelName.trim()}
              onClick={onCreateLabel}
              style={smallButton}
            >
              {labelSaving ? "Creating..." : "Create"}
            </button>
            <button
              type="button"
              disabled={labelSaving}
              onClick={onCloseLabelComposer}
              style={smallButton}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 10,
          }}
        >
          <span style={{ color: "#98a2b3", fontSize: 15 }}>New label</span>
          <button
            type="button"
            onClick={onOpenLabelComposer}
            style={iconButton}
            aria-label="Create label"
          >
            <Plus size={15} />
          </button>
        </div>
      )}
    </aside>
  );
}

function LabelListRow({
  label,
  selectedLabelId,
  labelSaving,
  onLabel,
  onRenameLabel,
  onDeleteLabel,
  onUpdateLabelColor,
}: {
  label: MailboxLabel;
  selectedLabelId: string | null;
  labelSaving: boolean;
  onLabel: (labelId: string | null) => void;
  onRenameLabel: (label: MailboxLabel) => void;
  onDeleteLabel: (label: MailboxLabel) => void;
  onUpdateLabelColor: (
    label: MailboxLabel,
    backgroundColor: string | null,
    textColor: string | null,
  ) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const active = selectedLabelId === label.id;
  const text =
    label.state === "ACTIVE" ? label.name : `${label.name} (${label.state.toLowerCase()})`;
  const count = label.conversationCount;
  const colors = resolveLabelColors(label);

  return (
    <div style={labelTreeRow}>
      <button
        type="button"
        disabled={label.state !== "ACTIVE"}
        onClick={label.state === "ACTIVE" ? () => onLabel(label.id) : undefined}
        style={{ ...labelTreeButton, ...(active ? activeLabelTreeButton : {}) }}
      >
        <span style={{ ...labelTreeDot, background: colors.dotColor }} />
        <span style={labelTreeText}>{text}</span>
        {typeof count === "number" ? <span style={labelTreeCount}>{count}</span> : null}
      </button>
      {label?.mutable && (
        <div style={labelTreeActions}>
          <button
            type="button"
            disabled={labelSaving}
            onClick={(event) => {
              event.stopPropagation();
              setMenuOpen((value) => !value);
            }}
            style={labelTreeActionButton}
            aria-label={`Open actions for ${label.name}`}
          >
            <MoreHorizontal size={14} />
          </button>
          {menuOpen ? (
            <div style={labelTreeActionMenu}>
              <div style={labelColorSection}>
                <div style={labelColorHeading}>Label color</div>
                <div style={labelColorGrid}>
                  {GMAIL_LABEL_COLOR_PALETTE.map((preset) => {
                    const selectedSwatch =
                      colors.backgroundColor.toLowerCase() === preset.backgroundColor.toLowerCase();
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        title={preset.label}
                        aria-label={`Set ${label.name} color to ${preset.label}`}
                        style={{
                          ...labelColorSwatch,
                          background: preset.backgroundColor,
                          color: preset.textColor,
                          outline: selectedSwatch ? `2px solid ${preset.dotColor}` : "none",
                          outlineOffset: 1,
                        }}
                        onClick={() => {
                          setMenuOpen(false);
                          onUpdateLabelColor(label, preset.backgroundColor, preset.textColor);
                        }}
                      >
                        a
                      </button>
                    );
                  })}
                </div>
                {colors.isCustom ? (
                  <button
                    type="button"
                    style={labelColorResetButton}
                    onClick={() => {
                      setMenuOpen(false);
                      onUpdateLabelColor(label, null, null);
                    }}
                  >
                    Reset default color
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                disabled={labelSaving}
                style={labelTreeMenuButton}
                onClick={() => {
                  setMenuOpen(false);
                  onRenameLabel(label);
                }}
              >
                Rename
              </button>
              <button
                type="button"
                disabled={labelSaving}
                style={{ ...labelTreeMenuButton, color: "#b42318" }}
                onClick={() => {
                  setMenuOpen(false);
                  onDeleteLabel(label);
                }}
              >
                Delete
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ConversationList({
  conversations,
  selectedId,
  hidden,
  title,
  total,
  loading,
  currentPage,
  pageInfo,
  labels,
  labelsSaving,
  pendingActionId,
  onOpen,
  onSaveLabels,
  onMarkRead,
  onMarkUnread,
  onToggleStar,
  onArchive,
  onReportSpam,
  onDelete,
  onSkipSender,
  onRefresh,
  onPage,
}: {
  conversations: Conversation[];
  selectedId: string | null;
  hidden: boolean;
  title: string;
  total: number | null;
  loading: boolean;
  currentPage: number;
  pageInfo: PageInfo | null;
  labels: MailboxLabel[];
  labelsSaving: boolean;
  pendingActionId: string | null;
  onOpen: (conversation: Conversation) => void;
  onSaveLabels: (conversation: Conversation, labelIds: string[]) => void;
  onMarkRead: (conversation: Conversation) => void;
  onMarkUnread: (conversation: Conversation) => void;
  onToggleStar: (conversation: Conversation) => void;
  onArchive: (conversation: Conversation) => void;
  onReportSpam: (conversation: Conversation) => void;
  onDelete: (conversation: Conversation) => void;
  onSkipSender: (conversation: Conversation) => void;
  onRefresh: () => void;
  onPage: (page: number) => void;
}) {
  const [openLabelMenuConversationId, setOpenLabelMenuConversationId] = useState<string | null>(
    null,
  );
  const [bulkSelectedIds, setBulkSelectedIds] = useState<string[]>([]);
  const [bulkLabelMenuOpen, setBulkLabelMenuOpen] = useState(false);
  const [bulkLabelIds, setBulkLabelIds] = useState<string[]>([]);
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  const selectedConversations = conversations.filter((conversation) =>
    bulkSelectedIds.includes(conversation.id),
  );
  const allVisibleSelected =
    conversations.length > 0 &&
    conversations.every((conversation) => bulkSelectedIds.includes(conversation.id));
  const bulkUserLabels = labels.filter(
    (label) =>
      label.type === "USER" &&
      label.mutable &&
      label.state === "ACTIVE" &&
      !label.name.startsWith("[Gmail]"),
  );

  useEffect(() => {
    const visibleIds = new Set(conversations.map((conversation) => conversation.id));
    setBulkSelectedIds((ids) => ids.filter((id) => visibleIds.has(id)));
  }, [conversations]);

  useEffect(() => {
    const timer = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const toggleBulkConversation = (conversationId: string) => {
    setBulkSelectedIds((ids) =>
      ids.includes(conversationId)
        ? ids.filter((id) => id !== conversationId)
        : [...ids, conversationId],
    );
  };

  const applyBulkLabels = () => {
    for (const conversation of selectedConversations) {
      const currentUserLabelIds = (conversation.labels ?? [])
        .filter((label) => label.type === "USER" && label.mutable && label.state === "ACTIVE")
        .map((label) => label.id);
      onSaveLabels(conversation, [...new Set([...currentUserLabelIds, ...bulkLabelIds])]);
    }
    setBulkLabelIds([]);
    setBulkLabelMenuOpen(false);
  };

  const toggleAllVisible = () => {
    setBulkSelectedIds(
      allVisibleSelected ? [] : conversations.map((conversation) => conversation.id),
    );
  };

  return (
    <section style={hidden ? conversationListHidden : listPanel}>
      <div style={listToolbar}>
        <div style={toolbarLeftGroup}>
          <input
            type="checkbox"
            checked={allVisibleSelected}
            disabled={conversations.length === 0}
            onChange={toggleAllVisible}
            aria-label="Select all"
            title="Select all"
            style={checkboxStyle}
          />
          <button type="button" style={iconButton} onClick={onRefresh} title="Refresh">
            <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
          </button>
          <div style={listTitleBlock}>
            <strong>{title}</strong>
            {typeof total === "number" ? <span style={smallCount}>{total}</span> : null}
          </div>
        </div>
        {pageInfo && pageInfo.totalElements > 0 ? (
          <div style={toolbarButtons}>
            <span style={toolbarRangeText}>
              {(currentPage - 1) * pageInfo.size + 1}–
              {Math.min(currentPage * pageInfo.size, pageInfo.totalElements)} of{" "}
              {pageInfo.totalElements.toLocaleString()}
            </span>
            {pageInfo.totalPages > 1 ? (
              <>
                <button
                  type="button"
                  style={iconButton}
                  disabled={currentPage <= 1}
                  onClick={() => onPage(currentPage - 1)}
                  title="Newer"
                  aria-label="Previous page"
                >
                  <ArrowLeft size={15} />
                </button>
                <button
                  type="button"
                  style={iconButton}
                  disabled={currentPage >= pageInfo.totalPages}
                  onClick={() => onPage(currentPage + 1)}
                  title="Older"
                  aria-label="Next page"
                >
                  <ArrowLeft size={15} style={{ transform: "rotate(180deg)" }} />
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {bulkSelectedIds.length > 0 ? (
        <div style={bulkToolbar}>
          <strong>{bulkSelectedIds.length} selected</strong>
          <button
            type="button"
            style={bulkActionButton}
            onClick={() => selectedConversations.forEach(onArchive)}
          >
            <Archive size={14} /> Archive
          </button>
          <button
            type="button"
            style={bulkActionButton}
            onClick={() => selectedConversations.forEach(onMarkRead)}
          >
            Mark read
          </button>
          <button
            type="button"
            style={bulkActionButton}
            onClick={() => selectedConversations.forEach(onMarkUnread)}
          >
            Mark unread
          </button>
          <button
            type="button"
            style={{ ...bulkActionButton, color: "#b42318" }}
            onClick={() => selectedConversations.forEach(onReportSpam)}
          >
            Report spam
          </button>
          <button
            type="button"
            style={{ ...bulkActionButton, color: "#b42318" }}
            onClick={() => selectedConversations.forEach(onDelete)}
          >
            Delete
          </button>
          <div style={bulkLabelWrap}>
            <button
              type="button"
              style={bulkActionButton}
              onClick={() => setBulkLabelMenuOpen((value) => !value)}
            >
              Label
            </button>
            {bulkLabelMenuOpen ? (
              <div style={bulkLabelMenu}>
                {bulkUserLabels.map((label) => (
                  <label key={label.id} style={labelMenuOption}>
                    <input
                      type="checkbox"
                      checked={bulkLabelIds.includes(label.id)}
                      disabled={labelsSaving}
                      onChange={() => {
                        setBulkLabelIds((ids) =>
                          ids.includes(label.id)
                            ? ids.filter((id) => id !== label.id)
                            : [...ids, label.id],
                        );
                      }}
                    />
                    <span>{label.name}</span>
                  </label>
                ))}
                <div style={labelMenuFooter}>
                  <button
                    type="button"
                    style={smallButton}
                    disabled={labelsSaving || bulkLabelIds.length === 0}
                    onClick={applyBulkLabels}
                  >
                    Apply
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div style={conversationScroller}>
        {loading && conversations.length === 0 ? (
          <CenteredSpinner />
        ) : conversations.length === 0 ? (
          <EmptyInline text="No conversations in this view." />
        ) : (
          conversations.map((conversation) => (
            <ConversationRow
              key={conversation.id}
              conversation={conversation}
              selected={conversation.id === selectedId}
              labels={labels}
              labelsSaving={labelsSaving}
              pendingActionId={pendingActionId}
              relativeTimeNow={relativeTimeNow}
              menuOpen={openLabelMenuConversationId === conversation.id}
              bulkSelected={bulkSelectedIds.includes(conversation.id)}
              onClick={() => onOpen(conversation)}
              onToggleBulk={() => toggleBulkConversation(conversation.id)}
              onOpenMenu={() => setOpenLabelMenuConversationId(conversation.id)}
              onCloseMenu={() => setOpenLabelMenuConversationId(null)}
              onSaveLabels={(labelIds) => onSaveLabels(conversation, labelIds)}
              onMarkRead={() => onMarkRead(conversation)}
              onMarkUnread={() => onMarkUnread(conversation)}
              onToggleStar={() => onToggleStar(conversation)}
              onArchive={() => onArchive(conversation)}
              onReportSpam={() => onReportSpam(conversation)}
              onDelete={() => onDelete(conversation)}
              onSkipSender={() => onSkipSender(conversation)}
            />
          ))
        )}
      </div>

      {pageInfo && pageInfo.totalPages > 1 && (
        <div style={pager}>
          <span style={pagerSummary}>
            Showing {(currentPage - 1) * pageInfo.size + 1} to{" "}
            {Math.min(currentPage * pageInfo.size, pageInfo.totalElements)} of{" "}
            {pageInfo.totalElements} conversations
          </span>
          <button
            type="button"
            style={pagerButton}
            disabled={currentPage <= 1}
            onClick={() => onPage(currentPage - 1)}
          >
            <ArrowLeft size={16} />
          </button>
          <span style={pagerCurrent}>{currentPage}</span>
          <button
            type="button"
            style={pagerButton}
            disabled={currentPage >= pageInfo.totalPages}
            onClick={() => onPage(currentPage + 1)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}

function ConversationRow({
  conversation,
  selected,
  labels,
  labelsSaving,
  pendingActionId,
  relativeTimeNow,
  menuOpen,
  bulkSelected,
  onClick,
  onToggleBulk,
  onOpenMenu,
  onCloseMenu,
  onSaveLabels,
  onMarkRead,
  onMarkUnread,
  onToggleStar,
  onArchive,
  onReportSpam,
  onDelete,
  onSkipSender,
}: {
  conversation: Conversation;
  selected: boolean;
  labels: MailboxLabel[];
  labelsSaving: boolean;
  pendingActionId: string | null;
  relativeTimeNow: number;
  menuOpen: boolean;
  bulkSelected: boolean;
  onClick: () => void;
  onToggleBulk: () => void;
  onOpenMenu: () => void;
  onCloseMenu: () => void;
  onSaveLabels: (labelIds: string[]) => void;
  onMarkRead: () => void;
  onMarkUnread: () => void;
  onToggleStar: () => void;
  onArchive: () => void;
  onReportSpam: () => void;
  onDelete: () => void;
  onSkipSender: () => void;
}) {
  const [labelQuery, setLabelQuery] = useState("");
  const [draftLabelIds, setDraftLabelIds] = useState<string[]>([]);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [menuSize, setMenuSize] = useState<{ width: number; height: number }>({
    width: 300,
    height: 520,
  });
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const contactName = displayMailboxIdentity(conversation);
  const rowLabels = conversation.labels ?? [];
  const rowInternalNotes = conversation.internalNotes ?? [];
  const displayLabels = rowLabels.filter(
    (label) => label.type === "USER" && label.state === "ACTIVE",
  );
  const visibleLabels = displayLabels.slice(0, 2);
  const hiddenLabelCount = Math.max(0, displayLabels.length - visibleLabels.length);
  const unread = conversation.unread ?? false;
  const messageCount = conversation.articleCount;
  const previewText = conversation.latestMessagePreview
    ? decodeHtmlEntities(conversation.latestMessagePreview).replace(/\s+/g, " ").trim()
    : "";
  const participantLabel = formatThreadParticipants({
    contactName,
    messageCount,
    latestAdminReplyAt:
      conversation.responseMetric?.latestAdminReplyAt ?? conversation.replyState?.repliedAt,
    updatedAt: conversation.updatedAt,
  });
  const assignableLabelIds = new Set(
    labels
      .filter((label) => label.type === "USER" && label.mutable && label.state === "ACTIVE")
      .map((label) => label.id),
  );
  const filteredUserLabels = labels.filter((label) => {
    const query = labelQuery.trim().toLocaleLowerCase("en-US");
    return (
      label.type === "USER" &&
      label.mutable &&
      label.state === "ACTIVE" &&
      !label.name.startsWith("[Gmail]") &&
      (!query || label.name.toLocaleLowerCase("en-US").includes(query))
    );
  });
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 0;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0;
  const menuMaxHeight = Math.max(280, viewportHeight - 16);
  const menuLeft = menuPosition
    ? Math.max(8, Math.min(menuPosition.x, viewportWidth - menuSize.width - 8))
    : 8;
  const menuTop = menuPosition
    ? Math.max(
        8,
        Math.min(menuPosition.y, viewportHeight - Math.min(menuSize.height, menuMaxHeight) - 8),
      )
    : 8;
  const actionPending = pendingActionId?.endsWith(`:${conversation.id}`) ?? false;
  const responseAge = conversation.responseMetric?.latestAdminReplyAt
    ? conversation.responseMetric.responseDurationMs
    : null;
  const responseOverdue = responseAge != null && Number(responseAge) > 24 * 60 * 60 * 1000;
  const statusLabel = conversation.status === "closed" ? "Closed" : null;
  const relativeReplyTime = conversation.replyState
    ? formatRelativeTime(conversation.replyState.repliedAt, new Date(relativeTimeNow))
    : "";
  const replyLabel = relativeReplyTime
    ? `Replied · ${relativeReplyTime}`
    : `Replied · ${formatTime(conversation.replyState?.repliedAt ?? "")}`;

  const openLabelMenu = (x: number, y: number) => {
    setDraftLabelIds(rowLabels.map((label) => label.id).filter((id) => assignableLabelIds.has(id)));
    setLabelQuery("");
    setMenuPosition({ x, y });
    onOpenMenu();
  };

  useEffect(() => {
    if (!menuOpen) return;

    const closeMenu = () => {
      onCloseMenu();
    };
    const closeMenuOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseMenu();
      }
    };

    document.addEventListener("pointerdown", closeMenu);
    document.addEventListener("keydown", closeMenuOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeMenu);
      document.removeEventListener("keydown", closeMenuOnEscape);
    };
  }, [menuOpen, onCloseMenu]);

  useEffect(() => {
    if (!menuOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const rect = menuRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenuSize({ width: rect.width, height: rect.height });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [filteredUserLabels.length, labelQuery, menuOpen]);

  return (
    <div
      className="mailbox-conversation-row"
      data-selected={selected ? "true" : "false"}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onContextMenu={(event) => {
        event.preventDefault();
        openLabelMenu(event.clientX, event.clientY);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick();
        }
      }}
      style={{
        ...conversationRow,
        background: selected ? "#e8f0fe" : unread ? "#ffffff" : "#f2f6fc",
        borderLeft: selected ? "3px solid #1a73e8" : "3px solid transparent",
        position: "relative",
      }}
    >
      <div style={rowControls}>
        <input
          type="checkbox"
          checked={bulkSelected}
          aria-label={`Select ${conversation.subject || contactName}`}
          onClick={(event) => event.stopPropagation()}
          onChange={onToggleBulk}
          style={checkboxStyle}
        />
        <button
          type="button"
          style={starButton}
          aria-label={
            rowLabels.some((label) => label.type === "STARRED" && label.state === "ACTIVE")
              ? "Remove star"
              : "Add star"
          }
          title={
            rowLabels.some((label) => label.type === "STARRED" && label.state === "ACTIVE")
              ? "Starred"
              : "Not starred"
          }
          onClick={(event) => {
            event.stopPropagation();
            onToggleStar();
          }}
        >
          <Star
            size={15}
            fill={
              rowLabels.some((label) => label.type === "STARRED" && label.state === "ACTIVE")
                ? "#f59e0b"
                : "none"
            }
            color={
              rowLabels.some((label) => label.type === "STARRED" && label.state === "ACTIVE")
                ? "#f59e0b"
                : "#98a2b3"
            }
          />
        </button>
      </div>
      <div className="mailbox-conversation-row__body" style={rowBody}>
        <div className="mailbox-conversation-row__sender" style={rowTop}>
          <div style={rowIdentity}>
            {unread ? <span style={unreadDot} /> : null}
            <strong
              style={{
                ...truncate,
                fontWeight: unread ? 900 : 600,
                color: unread ? "#101828" : "#344054",
              }}
            >
              {participantLabel}
            </strong>
            {messageCount > 1 ? (
              <span style={messageCountInline} title={`${messageCount} messages`}>
                {messageCount}
              </span>
            ) : null}
          </div>
        </div>
        <div className="mailbox-conversation-row__labels" style={rowMeta}>
          {visibleLabels.map((label) => {
            const colors = resolveLabelColors(label);
            return (
              <span
                key={label.id}
                style={{
                  ...neutralBadge,
                  background: colors.backgroundColor,
                  color: colors.textColor,
                  borderColor: "transparent",
                }}
              >
                {label.name}
              </span>
            );
          })}
          {hiddenLabelCount > 0 ? <span style={neutralBadge}>+{hiddenLabelCount}</span> : null}
          {rowInternalNotes.length > 0 ? (
            <span style={rowNoteWrap}>
              <button
                type="button"
                style={rowNoteButton}
                aria-label={`${rowInternalNotes.length} internal notes`}
                onClick={(event) => {
                  event.stopPropagation();
                  setNotesOpen((value) => !value);
                }}
              >
                <StickyNote size={13} />
                {rowInternalNotes.length}
              </button>
              {notesOpen ? (
                <div style={rowNotePopover} onClick={(event) => event.stopPropagation()}>
                  {rowInternalNotes.map((note) => (
                    <div key={note.id} style={rowNoteItem}>
                      <div style={internalNoteMeta}>{formatTime(note.createdAt)}</div>
                      <div style={internalNoteBody}>{note.body}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </span>
          ) : null}
          {statusLabel ? <span style={neutralBadge}>{statusLabel}</span> : null}
        </div>
        <div className="mailbox-conversation-row__subject" style={rowSubjectLine}>
          <span
            style={{
              ...rowSubject,
              marginTop: 0,
              fontWeight: unread ? 800 : 500,
              color: unread ? "#101828" : "#667085",
            }}
          >
            {conversation.subject || "(no subject)"}
          </span>
          {previewText ? (
            <span style={{ ...rowSnippetInline, fontWeight: unread ? 700 : 500 }}>
              — {previewText}
            </span>
          ) : null}
        </div>
      </div>
      <div className="mailbox-conversation-row__side" style={rowSide}>
        <div className="mailbox-row-hover-actions" onClick={(event) => event.stopPropagation()}>
          <button
            type="button"
            className="mailbox-hover-action-btn"
            style={rowHoverActionButton}
            title="Archive"
            aria-label="Archive"
            disabled={actionPending}
            onClick={onArchive}
          >
            <Archive size={15} />
          </button>
          <button
            type="button"
            className="mailbox-hover-action-btn"
            style={rowHoverActionButton}
            title="Delete"
            aria-label="Delete"
            disabled={actionPending}
            onClick={onDelete}
          >
            <Trash2 size={15} />
          </button>
          <button
            type="button"
            className="mailbox-hover-action-btn"
            style={rowHoverActionButton}
            title={unread ? "Mark as read" : "Mark as unread"}
            aria-label={unread ? "Mark as read" : "Mark as unread"}
            disabled={actionPending}
            onClick={unread ? onMarkRead : onMarkUnread}
          >
            {unread ? <MailOpen size={15} /> : <MailCheck size={15} />}
          </button>
          <button
            type="button"
            className="mailbox-hover-action-btn"
            style={rowHoverActionButton}
            title="Report spam"
            aria-label="Report spam"
            disabled={actionPending}
            onClick={onReportSpam}
          >
            <OctagonAlert size={15} />
          </button>
        </div>
        <div className="mailbox-row-timestamp" style={rowTimestampGroup}>
          {responseAge != null ? (
            <span style={responseOverdue ? responseTimeBadgeDanger : responseTimeBadge}>
              <Clock3 size={13} />
              {formatDuration(responseAge)}
            </span>
          ) : null}
          {conversation.replyState && !unread ? (
            <span style={repliedBadge} role="img" title={replyLabel} aria-label={replyLabel}>
              <Reply size={15} strokeWidth={2.5} aria-hidden="true" />
            </span>
          ) : null}
          <span
            style={{
              ...timeText,
              color: unread ? "#101828" : "#667085",
              fontWeight: unread ? 800 : 600,
            }}
          >
            {formatTime(conversation.updatedAt)}
          </span>
        </div>
      </div>
      {menuOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              style={{ ...rowLabelMenu, left: menuLeft, top: menuTop, maxHeight: menuMaxHeight }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <div style={gmailMenuHeader}>
                <span>Actions</span>
                <button
                  type="button"
                  style={menuCloseButton}
                  aria-label="Close label menu"
                  onClick={onCloseMenu}
                >
                  ×
                </button>
              </div>
              <div style={labelMenuActions}>
                {unread ? (
                  <button
                    type="button"
                    style={actionMenuButton}
                    disabled={actionPending}
                    onClick={() => {
                      onMarkRead();
                      onCloseMenu();
                    }}
                  >
                    {pendingActionId === `read:${conversation.id}` ? "Marking..." : "Mark as read"}
                  </button>
                ) : (
                  <button
                    type="button"
                    style={actionMenuButton}
                    disabled={actionPending}
                    onClick={() => {
                      onMarkUnread();
                      onCloseMenu();
                    }}
                  >
                    {pendingActionId === `unread:${conversation.id}`
                      ? "Marking..."
                      : "Mark as unread"}
                  </button>
                )}
                <button
                  type="button"
                  style={actionMenuButton}
                  disabled={actionPending}
                  onClick={() => {
                    onArchive();
                    onCloseMenu();
                  }}
                >
                  {pendingActionId === `archive:${conversation.id}` ? "Archiving..." : "Archive"}
                </button>
                <button
                  type="button"
                  style={{ ...actionMenuButton, color: "#b42318" }}
                  disabled={actionPending}
                  onClick={() => {
                    onReportSpam();
                    onCloseMenu();
                  }}
                >
                  {pendingActionId === `spam:${conversation.id}` ? "Reporting..." : "Report spam"}
                </button>
                <button
                  type="button"
                  style={actionMenuButton}
                  disabled={actionPending}
                  onClick={() => {
                    onSkipSender();
                    onCloseMenu();
                  }}
                >
                  {pendingActionId === `skip:${conversation.id}` ? "Skipping..." : "Skip sender"}
                </button>
                <button
                  type="button"
                  style={{ ...actionMenuButton, color: "#b42318" }}
                  disabled={actionPending}
                  onClick={() => {
                    onDelete();
                    onCloseMenu();
                  }}
                >
                  {pendingActionId === `delete:${conversation.id}` ? "Deleting..." : "Delete"}
                </button>
              </div>
              <div style={labelMenuDivider} />
              <div style={labelSearchRow}>
                <input
                  autoFocus
                  value={labelQuery}
                  onChange={(event) => setLabelQuery(event.target.value)}
                  placeholder="Search labels"
                  style={labelSearchInput}
                />
              </div>
              <div style={labelMenuList}>
                {filteredUserLabels.map((label) => (
                  <label key={label.id} style={labelMenuOption}>
                    <input
                      type="checkbox"
                      checked={draftLabelIds.includes(label.id)}
                      disabled={labelsSaving}
                      onChange={() => {
                        setDraftLabelIds((ids) =>
                          ids.includes(label.id)
                            ? ids.filter((id) => id !== label.id)
                            : [...ids, label.id],
                        );
                      }}
                    />
                    <span>{label.name}</span>
                  </label>
                ))}
                {filteredUserLabels.length === 0 ? (
                  <div style={labelMenuEmpty}>No matching labels</div>
                ) : null}
              </div>
              <div style={labelMenuFooter}>
                <button
                  type="button"
                  style={smallButton}
                  disabled={labelsSaving}
                  onClick={() => {
                    onSaveLabels(draftLabelIds.filter((id) => assignableLabelIds.has(id)));
                    onCloseMenu();
                  }}
                >
                  {labelsSaving ? "Saving..." : "Apply"}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function ConversationDetail({
  conversation,
  threads,
  mailboxEmail,
  loading,
  labels,
  replyContent,
  sending,
  replyPending,
  replyStatus,
  composerAttachments,
  uploadingAttachment,
  selectedLabelIds,
  labelsSaving,
  pendingActionId,
  onReplyContent,
  onSend,
  onOpenSent,
  onSaveInternalNote,
  onUploadAttachment,
  onPasteAttachments,
  onRemoveAttachment,
  onMarkUnread,
  onToggleStar,
  onArchive,
  onReportSpam,
  onDelete,
  onToggleLabel,
  onSaveLabels,
  onBack,
}: {
  conversation: Conversation;
  threads: Thread[];
  mailboxEmail: string;
  loading: boolean;
  labels: MailboxLabel[];
  replyContent: ReplyComposerValue;
  sending: boolean;
  replyPending: boolean;
  replyStatus?: ReplyJobStatus;
  composerAttachments: ComposerAttachment[];
  uploadingAttachment: boolean;
  selectedLabelIds: string[];
  labelsSaving: boolean;
  pendingActionId: string | null;
  onReplyContent: (value: ReplyComposerValue) => void;
  onSend: () => void;
  onOpenSent: () => void;
  onSaveInternalNote: (text: string) => void;
  onUploadAttachment: (file: File) => void;
  onPasteAttachments: (files: File[]) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onMarkUnread: () => void;
  onToggleStar: () => void;
  onArchive: (conversation: Conversation) => void;
  onReportSpam: () => void;
  onDelete: () => void;
  onToggleLabel: (labelId: string) => void;
  onSaveLabels: () => void;
  onBack: () => void;
}) {
  const [labelMenuOpen, setLabelMenuOpen] = useState(false);
  const [labelQuery, setLabelQuery] = useState("");
  const [composerMode, setComposerMode] = useState<"reply" | "note">("reply");
  const [composerOpen, setComposerOpen] = useState(false);
  const [internalNoteText, setInternalNoteText] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);
  const [expandedThreadIds, setExpandedThreadIds] = useState<string[]>([]);
  const [middleThreadsExpanded, setMiddleThreadsExpanded] = useState(false);
  const expansionInitializedConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    expansionInitializedConversationIdRef.current = null;
    setLabelMenuOpen(false);
    setLabelQuery("");
    setComposerMode("reply");
    setComposerOpen(false);
    setInternalNoteText("");
    setNotesOpen(false);
    setExpandedThreadIds([]);
    setMiddleThreadsExpanded(false);
  }, [conversation?.id]);
  useEffect(() => {
    const latestThreadId = getLatestVisibleThreadId(threads);
    if (expansionInitializedConversationIdRef.current !== conversation.id) {
      if (!latestThreadId) return;
      expansionInitializedConversationIdRef.current = conversation.id;
      setExpandedThreadIds([latestThreadId]);
      return;
    }

    setExpandedThreadIds((currentIds) => {
      const nextIds = preserveExpandedThreadIds(currentIds, threads);
      const unchanged =
        currentIds.length === nextIds.length &&
        currentIds.every((id, index) => id === nextIds[index]);
      return unchanged ? currentIds : nextIds;
    });
  }, [conversation?.id, threads]);

  if (loading) {
    return (
      <section style={detailPanel}>
        <DetailState
          loading
          title="Loading conversation"
          text="Fetching the email body and thread history."
        />
      </section>
    );
  }

  const internalNotes = threads.filter(
    (thread) => !thread.hidden && thread.displayType === "internal",
  );
  const internalNoteCount = internalNotes.length;
  const visibleThreads = threads.filter(
    (thread) => !thread.hidden && thread.displayType !== "internal",
  );
  const firstThread =
    visibleThreads.find(
      (thread) => thread.displayType !== "internal" && (thread.from || thread.sender),
    ) ??
    visibleThreads.find((thread) => thread.from || thread.sender) ??
    visibleThreads[0] ??
    threads[0];
  const hasLoadedBody = visibleThreads.length > 0;
  const detailSubject = firstThread?.subject || conversation.subject || "(no subject)";
  const quotedCustomerIdentity = visibleThreads
    .map((thread) => extractQuotedEmailIdentity(thread.body, thread.contentType))
    .find(
      (identity) =>
        identity.email &&
        identity.email.toLocaleLowerCase("en-US") !== mailboxEmail.toLocaleLowerCase("en-US"),
    );
  const conversationEmail = conversation.fromEmail?.trim() || "";
  const conversationEmailIsMailbox =
    conversationEmail.toLocaleLowerCase("en-US") === mailboxEmail.toLocaleLowerCase("en-US");
  const customerFallbackName =
    (!conversationEmailIsMailbox ? conversation.fromName?.trim() : "") ||
    (!conversationEmailIsMailbox ? conversationEmail : "") ||
    quotedCustomerIdentity?.name ||
    displayMailboxIdentity(conversation);
  const customerFallbackEmail =
    (!conversationEmailIsMailbox ? conversationEmail : "") ||
    quotedCustomerIdentity?.email ||
    "";
  const shouldCollapseMiddleThreads = visibleThreads.length > 4;
  const hiddenMiddleThreads = shouldCollapseMiddleThreads ? visibleThreads.slice(1, -2) : [];
  const displayedThreads =
    shouldCollapseMiddleThreads && !middleThreadsExpanded
      ? [visibleThreads[0], ...visibleThreads.slice(-2)]
      : visibleThreads;
  const conversationLabels = conversation.labels ?? [];
  const displayLabelChips = conversationLabels.filter(
    (label) => label.type === "USER" && label.state === "ACTIVE",
  );
  const visibleLabelChips = displayLabelChips.slice(0, 2);
  const hiddenLabelCount = Math.max(0, displayLabelChips.length - visibleLabelChips.length);
  const filteredUserLabels = labels.filter(
    (label) =>
      label.type === "USER" &&
      label.state === "ACTIVE" &&
      label.name.toLocaleLowerCase("en-US").includes(labelQuery.trim().toLocaleLowerCase("en-US")),
  );
  const actionPending = pendingActionId?.endsWith(`:${conversation.id}`) ?? false;
  const isStarred = conversationLabels.some(
    (label) => label.type === "STARRED" && label.state === "ACTIVE",
  );
  return (
    <section style={detailPanel}>
      <div style={detailActionBar}>
        <button
          type="button"
          style={readerBackButton}
          onClick={onBack}
          aria-label="Back to mailbox"
          title="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div style={detailToolbarDivider} />
        <button
          type="button"
          className="mailbox-detail-toolbar-btn"
          style={detailToolbarButton}
          disabled={actionPending}
          onClick={() => onArchive(conversation)}
          title="Archive"
          aria-label="Archive conversation"
        >
          <Archive size={16} />
          <span>Archive</span>
        </button>
        <button
          type="button"
          className="mailbox-detail-toolbar-btn"
          style={detailToolbarButton}
          disabled={actionPending}
          onClick={onReportSpam}
          title="Report spam"
          aria-label="Report spam"
        >
          <OctagonAlert size={16} />
          <span>Spam</span>
        </button>
        <button
          type="button"
          className="mailbox-detail-toolbar-btn"
          style={detailToolbarButton}
          disabled={actionPending}
          onClick={onDelete}
          title="Delete"
          aria-label="Delete conversation"
        >
          <Trash2 size={16} />
          <span>Delete</span>
        </button>
        <button
          type="button"
          className="mailbox-detail-toolbar-btn"
          style={detailToolbarButton}
          disabled={actionPending}
          onClick={onMarkUnread}
          title="Mark as unread"
          aria-label="Mark as unread"
        >
          <MailCheck size={16} />
          <span>Unread</span>
        </button>
        <button
          type="button"
          className="mailbox-detail-toolbar-btn"
          style={detailToolbarButton}
          onClick={onToggleStar}
          title={isStarred ? "Remove star" : "Add star"}
          aria-label={isStarred ? "Remove star" : "Add star"}
        >
          <Star
            size={16}
            fill={isStarred ? "#f59e0b" : "none"}
            color={isStarred ? "#f59e0b" : "#475467"}
          />
        </button>
        <div style={{ ...messageMenuWrap, marginLeft: "auto" }}>
          <button
            type="button"
            style={iconButton}
            onClick={() => setLabelMenuOpen((value) => !value)}
            aria-label="Conversation actions"
            title="Labels & more actions"
          >
            <MoreHorizontal size={17} />
          </button>
          {labelMenuOpen ? (
            <div style={{ ...messageMenu, top: 42, minWidth: 320, padding: 0 }}>
              <div style={labelMenuPanel}>
                <div style={labelMenuTitle}>Actions</div>
                <div style={labelMenuList}>
                  <button
                    type="button"
                    style={actionMenuButton}
                    disabled={actionPending}
                    onClick={() => {
                      onMarkUnread();
                      setLabelMenuOpen(false);
                    }}
                  >
                    Mark as unread
                  </button>
                  <button
                    type="button"
                    style={actionMenuButton}
                    disabled={actionPending}
                    onClick={() => {
                      onArchive(conversation);
                      setLabelMenuOpen(false);
                    }}
                  >
                    {pendingActionId === `archive:${conversation.id}` ? "Archiving..." : "Archive"}
                  </button>
                  <button
                    type="button"
                    style={{ ...actionMenuButton, color: "#b42318" }}
                    disabled={actionPending}
                    onClick={() => {
                      onReportSpam();
                      setLabelMenuOpen(false);
                    }}
                  >
                    Report spam
                  </button>
                </div>
                <div style={labelMenuDivider} />
                <div style={labelMenuTitle}>Label as</div>
                <div style={labelSearchRow}>
                  <input
                    value={labelQuery}
                    onChange={(event) => setLabelQuery(event.target.value)}
                    placeholder="Search labels"
                    style={labelSearchInput}
                  />
                </div>
                <div style={labelMenuList}>
                  {filteredUserLabels.map((label) => {
                    const colors = resolveLabelColors(label);
                    return (
                      <label key={label.id} style={labelMenuOption}>
                        <input
                          type="checkbox"
                          checked={selectedLabelIds.includes(label.id)}
                          disabled={labelsSaving}
                          onChange={() => onToggleLabel(label.id)}
                        />
                        <span style={{ ...labelTreeDot, background: colors.dotColor }} />
                        <span>{label.name}</span>
                      </label>
                    );
                  })}
                  {filteredUserLabels.length === 0 ? (
                    <div style={labelMenuEmpty}>No matching labels</div>
                  ) : null}
                </div>
                <div style={labelMenuFooter}>
                  <button
                    type="button"
                    style={smallButton}
                    disabled={labelsSaving}
                    onClick={() => {
                      void onSaveLabels();
                      setLabelMenuOpen(false);
                    }}
                  >
                    {labelsSaving ? "Saving..." : "Save labels"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      <header style={detailHeader}>
        <div style={detailHeadingBlock}>
          <div style={detailSubjectRow}>
            {visibleLabelChips.map((label) => {
              const colors = resolveLabelColors(label);
              return (
                <span
                  key={label.id}
                  style={{
                    ...subjectLabelBadge,
                    background: colors.backgroundColor,
                    color: colors.textColor,
                    borderColor: "transparent",
                  }}
                >
                  {label.name}
                </span>
              );
            })}
            {hiddenLabelCount > 0 ? (
              <span style={subjectLabelBadge}>+{hiddenLabelCount} more</span>
            ) : null}
            <h2 style={detailSubjectLine}>{detailSubject}</h2>
            {internalNoteCount > 0 ? (
              <button
                type="button"
                style={internalNoteBadge}
                onClick={() => setNotesOpen((value) => !value)}
              >
                {internalNoteCount} internal note
              </button>
            ) : null}
          </div>
          {notesOpen ? (
            <div style={internalNotesPanel}>
              {internalNotes.map((note) => (
                <div key={note.id} style={internalNoteItem}>
                  <div style={internalNoteMeta}>{formatTime(note.createdAt)}</div>
                  <div style={internalNoteBody}>{note.body}</div>
                </div>
              ))}
            </div>
          ) : null}
          {conversation.attachmentState === "REPAIRING" ? (
            <div style={attachmentRepairNotice} role="status" aria-live="polite">
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              <span>Loading attachments...</span>
            </div>
          ) : null}
        </div>
      </header>

      <div style={detailBody}>
        <div style={threadAreaReader}>
          {hasLoadedBody ? (
            displayedThreads.map((thread, index) => (
              <div key={thread.id}>
                {shouldCollapseMiddleThreads && !middleThreadsExpanded && index === 1 ? (
                  <CollapsedThreadGroup
                    count={hiddenMiddleThreads.length}
                    onExpand={() => setMiddleThreadsExpanded(true)}
                  />
                ) : null}
                <ThreadCard
                  thread={thread}
                  expanded={expandedThreadIds.includes(String(thread.id))}
                  collapseQuotes={index > 0}
                  customerName={customerFallbackName}
                  customerEmail={customerFallbackEmail}
                  onOpenSent={onOpenSent}
                  onToggle={() => {
                    const threadId = String(thread.id);
                    setExpandedThreadIds((ids) =>
                      ids.includes(threadId)
                        ? ids.filter((id) => id !== threadId)
                        : [...ids, threadId],
                    );
                  }}
                />
              </div>
            ))
          ) : (
            <DetailState
              title="Email body not loaded"
              text="This conversation does not have a readable email body yet."
            />
          )}
        </div>
        {hasLoadedBody ? (
          <div style={threadComposerArea}>
            {!composerOpen ? (
              <div style={composerLauncher}>
                <button
                  type="button"
                  style={composerLaunchButton}
                  aria-expanded={composerOpen}
                  onClick={() => {
                    setComposerMode("reply");
                    setComposerOpen(true);
                  }}
                >
                  <Reply size={15} aria-hidden="true" />
                  Reply
                </button>
                <button
                  type="button"
                  style={composerLaunchButton}
                  aria-expanded={composerOpen && composerMode === "note"}
                  onClick={() => {
                    setComposerMode("note");
                    setComposerOpen(true);
                  }}
                >
                  <StickyNote size={15} aria-hidden="true" />
                  Internal note
                </button>
              </div>
            ) : null}
            {composerOpen ? (
              <ReplyComposerInline
                mode={composerMode}
                replyContent={replyContent}
                internalNoteText={internalNoteText}
                sending={sending}
                replyPending={replyPending}
                replyStatus={replyStatus}
                composerAttachments={composerAttachments}
                uploadingAttachment={uploadingAttachment}
                onReplyContent={onReplyContent}
                onInternalNoteText={setInternalNoteText}
                onSend={onSend}
                onSaveInternalNote={(text) => {
                  onSaveInternalNote(text);
                  setInternalNoteText("");
                }}
                onUploadAttachment={onUploadAttachment}
                onPasteAttachments={onPasteAttachments}
                onRemoveAttachment={onRemoveAttachment}
                onClose={() => setComposerOpen(false)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function ReplyComposerInline({
  mode,
  replyContent,
  internalNoteText,
  sending,
  replyPending,
  replyStatus,
  composerAttachments,
  uploadingAttachment,
  onReplyContent,
  onInternalNoteText,
  onSend,
  onSaveInternalNote,
  onUploadAttachment,
  onPasteAttachments,
  onRemoveAttachment,
  onClose,
}: {
  mode: "reply" | "note";
  replyContent: ReplyComposerValue;
  internalNoteText: string;
  sending: boolean;
  replyPending: boolean;
  replyStatus?: ReplyJobStatus;
  composerAttachments: ComposerAttachment[];
  uploadingAttachment: boolean;
  onReplyContent: (value: ReplyComposerValue) => void;
  onInternalNoteText: (value: string) => void;
  onSend: () => void;
  onSaveInternalNote: (text: string) => void;
  onUploadAttachment: (file: File) => void;
  onPasteAttachments: (files: File[]) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onClose: () => void;
}) {
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const replyButtonDisabled = sending || replyPending || !replyContent.text.trim();
  const replyButtonLabel = sending
    ? "Queuing…"
    : replyStatus === "VERIFYING"
      ? "Verifying…"
      : replyStatus === "SENDING"
        ? "Sending…"
        : replyPending
          ? "Queued…"
          : "Reply";

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div style={composerInline} role="region" aria-label="Reply composer">
      <header style={composerInlineHeader}>
        <div style={composerInlineIdentity}>
          <Reply size={16} aria-hidden="true" />
          <div style={composerInlineIdentityText}>
            <strong>{mode === "reply" ? "Reply" : "Internal note"}</strong>
            <span>
              {mode === "reply" ? "Replying to this conversation" : "Visible to your team only"}
            </span>
          </div>
        </div>
        <button
          type="button"
          style={composerInlineCloseButton}
          onClick={onClose}
          aria-label="Collapse reply composer"
        >
          <X size={16} />
        </button>
      </header>

      <div style={composerInlineBody}>
        {mode === "reply" ? (
          <ReplyRichTextEditor
            value={replyContent}
            onChange={onReplyContent}
            disabled={sending || replyPending || uploadingAttachment}
            autoFocus
            onPasteFiles={onPasteAttachments}
          />
        ) : (
          <textarea
            value={internalNoteText}
            onChange={(event) => onInternalNoteText(event.target.value)}
            placeholder="Write an internal note..."
            rows={4}
            autoFocus
            style={replyTextarea}
          />
        )}
        {composerAttachments.length > 0 ? (
          <div style={composerAttachmentList}>
            {composerAttachments.map((attachment) => (
              <span key={attachment.id} style={attachmentChip}>
                <Paperclip size={13} />
                {attachment.filename}
                <button
                  type="button"
                  style={attachmentRemoveButton}
                  aria-label={`Remove ${attachment.filename}`}
                  disabled={replyPending}
                  onClick={() => onRemoveAttachment(attachment.id)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {replyPending && replyStatus ? (
          <div style={replyProgressNotice} role="status" aria-live="polite">
            <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
            <strong>{replyStatusLabel(replyStatus)}</strong>
            <span>You can leave this conversation.</span>
          </div>
        ) : null}
        <div style={composerFooter}>
          <div style={composerTools}>
            <input
              ref={attachmentInputRef}
              type="file"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                event.target.value = "";
                if (file) onUploadAttachment(file);
              }}
            />
            <button
              type="button"
              style={squareTool}
              title="Attachments"
              disabled={replyPending || uploadingAttachment || mode !== "reply"}
              onClick={() => attachmentInputRef.current?.click()}
            >
              <Paperclip size={16} />
            </button>
          </div>
          <div style={composerActions}>
            {mode === "reply" ? (
              <button
                type="button"
                style={{ ...primaryButton, ...(replyButtonDisabled ? primaryButtonDisabled : {}) }}
                disabled={replyButtonDisabled}
                aria-busy={sending || replyPending}
                onClick={onSend}
              >
                {sending || replyPending ? (
                  <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Send size={15} aria-hidden="true" />
                )}
                {replyButtonLabel}
              </button>
            ) : (
              <button
                type="button"
                style={primaryButton}
                disabled={!internalNoteText.trim()}
                onClick={() => onSaveInternalNote(internalNoteText)}
              >
                Save note
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function CollapsedThreadGroup({ count, onExpand }: { count: number; onExpand: () => void }) {
  return (
    <button
      type="button"
      style={collapsedThreadGroup}
      onClick={onExpand}
      aria-label={`Show ${count} older messages`}
    >
      <span style={collapsedThreadCount}>{count}</span>
      <span style={collapsedThreadLine} aria-hidden="true" />
    </button>
  );
}

function ThreadCard({
  thread,
  expanded,
  collapseQuotes = true,
  customerName,
  customerEmail,
  onOpenSent,
  onToggle,
}: {
  thread: Thread;
  expanded: boolean;
  collapseQuotes?: boolean;
  customerName: string;
  customerEmail: string;
  onOpenSent: () => void;
  onToggle: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const isAdminReply = thread.displayType === "app_reply";
  const isInternalNote = thread.displayType === "internal";
  const optimisticStatusLabel = replyStatusLabel(thread.optimisticStatus);
  const sender = parseEmailIdentity(thread.from || thread.sender);
  const rawSender = (sender.name || sender.email).trim();
  const isGenericCustomerIdentity = /^(customer|unknown|unknown sender|requester|requestor)$/i.test(
    rawSender,
  );
  const useConversationIdentity = !isAdminReply && (!rawSender || isGenericCustomerIdentity);
  const senderAddress = isAdminReply
    ? sender.email || sender.name || "Support"
    : useConversationIdentity
      ? customerEmail || customerName
      : sender.email || sender.name;
  const senderDisplayName = isAdminReply
    ? sender.name && sender.name !== sender.email
      ? sender.name
      : "Support"
    : useConversationIdentity
      ? customerName || customerEmail
      : sender.name && sender.name !== sender.email
        ? sender.name
        : senderAddress;
  const recipient = thread.to || (isAdminReply ? "customer" : "support");
  const isHtmlThread = isHtmlEmail(thread.contentType, thread.body);
  const realAttachments = thread.attachments.filter((attachment) => {
    const filename = attachment.filename.toLowerCase();
    return filename !== "message.html" && filename !== "message.htm";
  });
  const inlineImageAttachments = realAttachments.filter(isInlineImageAttachment);
  const fileAttachments = realAttachments.filter(
    (attachment) => !isInlineImageAttachment(attachment),
  );
  const summary = summarizeEmailBody(thread.body, thread.contentType);

  return (
    <div style={threadBubbleRow}>
      <Avatar label={senderDisplayName} variant={isAdminReply ? "admin" : "customer"} />
      <article
        style={{
          ...gmailThreadCard,
          ...(isHtmlThread ? htmlThreadCard : {}),
          ...(isAdminReply ? adminThreadCard : {}),
          ...(isInternalNote ? internalThreadCard : {}),
        }}
      >
        <div
          style={{
            ...emailHeader,
            ...(isAdminReply ? adminEmailHeader : {}),
            ...(isInternalNote ? internalEmailHeader : {}),
            cursor: "pointer",
          }}
          onClick={onToggle}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onToggle();
            }
          }}
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
        >
          <div style={emailHeaderTop}>
            <div style={threadMetaBlock}>
              <div style={threadTitleLine}>
                <span style={threadSenderText}>{senderDisplayName}</span>
                {senderAddress && senderDisplayName !== senderAddress ? (
                  <span style={threadSenderAddress}>&lt;{senderAddress}&gt;</span>
                ) : null}
                {isAdminReply || isInternalNote ? (
                  <span
                    style={{
                      ...threadTypeBadge,
                      ...(isAdminReply ? adminThreadTypeBadge : {}),
                      ...(isInternalNote ? internalThreadTypeBadge : {}),
                    }}
                  >
                    {isAdminReply ? "Admin reply" : "Internal note"}
                  </span>
                ) : null}
                {optimisticStatusLabel ? (
                  <span
                    style={{
                      ...replyDeliveryBadge,
                      ...(thread.optimisticStatus === "VERIFYING"
                        ? replyDeliveryVerifyingBadge
                        : {}),
                      ...(thread.optimisticStatus === "FAILED" ? replyDeliveryFailedBadge : {}),
                      ...(thread.optimisticStatus === "UNKNOWN" ||
                      thread.confirmationStatus === "UNKNOWN"
                        ? replyDeliveryUnknownBadge
                        : {}),
                    }}
                    role="status"
                    aria-live="polite"
                  >
                    {thread.optimisticStatus === "QUEUED" ||
                    thread.optimisticStatus === "SENDING" ||
                    thread.optimisticStatus === "VERIFYING" ? (
                      <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                    ) : null}
                    {optimisticStatusLabel}
                  </span>
                ) : null}
                {!expanded ? <span style={threadInlineSummary}>{summary}</span> : null}
              </div>
              {expanded ? (
                <button
                  type="button"
                  style={messageDetailsToggle}
                  aria-label={detailsOpen ? "Hide details" : "Show details"}
                  aria-expanded={detailsOpen}
                  aria-controls={`message-details-${thread.id}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setDetailsOpen((value) => !value);
                  }}
                >
                  to {recipient}
                  <ChevronDown
                    size={13}
                    aria-hidden="true"
                    style={{ transform: detailsOpen ? "rotate(180deg)" : undefined }}
                  />
                </button>
              ) : null}
              {thread.optimisticError ? (
                <div style={replyDeliveryError} role="alert">
                  <span>{thread.optimisticError}</span>
                  {thread.optimisticStatus === "UNKNOWN" ||
                  thread.confirmationStatus === "UNKNOWN" ? (
                    <button
                      type="button"
                      style={replyRecoveryButton}
                      onClick={(event) => {
                        event.stopPropagation();
                        onOpenSent();
                      }}
                    >
                      Open Sent
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <span style={threadTimeText}>{formatThreadDate(thread.createdAt)}</span>
          </div>
        </div>
        {expanded ? (
          <>
            {detailsOpen ? (
              <MessageDetails id={`message-details-${thread.id}`} thread={thread} />
            ) : null}
            <EmailBodyRenderer
              body={thread.body}
              contentType={thread.contentType}
              compact
              collapseQuotes={collapseQuotes}
            />
          </>
        ) : null}
        {expanded && inlineImageAttachments.length > 0 ? (
          <div style={inlineAttachmentGrid}>
            {inlineImageAttachments.map((attachment) =>
              attachment.url ? (
                <a
                  key={attachment.id}
                  href={attachment.url}
                  target="_blank"
                  rel="noreferrer"
                  style={inlineAttachmentCard}
                  aria-label={`Open ${attachment.filename}`}
                >
                  <img
                    src={attachment.url}
                    alt={attachment.filename}
                    loading="lazy"
                    style={inlineAttachmentImage}
                  />
                  <span style={inlineAttachmentCaption}>{attachment.filename}</span>
                </a>
              ) : null,
            )}
          </div>
        ) : null}
        {expanded && fileAttachments.length > 0 ? (
          <div style={attachmentList}>
            {fileAttachments.map((attachment) =>
              attachment.url ? (
                <a
                  key={attachment.id}
                  href={attachment.url}
                  target="_blank"
                  rel="noreferrer"
                  style={attachmentLink}
                >
                  <Paperclip size={13} /> {attachment.filename}
                </a>
              ) : (
                <span key={attachment.id} style={attachmentChip}>
                  <Paperclip size={13} /> {attachment.filename}
                </span>
              ),
            )}
          </div>
        ) : null}
      </article>
    </div>
  );
}

function isInlineImageAttachment(attachment: EmailAttachment): boolean {
  const contentType = attachment.contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return (
    contentType === "image/gif" ||
    contentType === "image/jpeg" ||
    contentType === "image/png" ||
    contentType === "image/webp"
  );
}

function MessageDetails({ id, thread }: { id: string; thread: Thread }) {
  const sender = thread.from || thread.sender || "—";
  const rows = [
    ["From", sender],
    ["To", thread.to || "—"],
    ...(thread.cc ? [["Cc", thread.cc]] : []),
    ["Date", formatMessageDate(thread.createdAt)],
    ["Subject", thread.subject || "—"],
  ];

  return (
    <div id={id} style={messageDetailsPanel} role="region" aria-label="Message details">
      {rows.map(([label, value]) => (
        <div key={label} style={messageDetailsRow}>
          <span style={messageDetailsLabel}>{label}</span>
          <span style={messageDetailsValue}>{value}</span>
        </div>
      ))}
    </div>
  );
}

function summarizeEmailBody(body: string, contentType: string): string {
  const text = (isHtmlEmail(contentType, body) ? htmlToReadableText(body) : body)
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 180 ? `${text.slice(0, 180)}...` : text || "(no preview)";
}

function extractQuotedEmailIdentity(body: string, contentType: string) {
  const identitySource = isHtmlEmail(contentType, body)
    ? decodeHtmlEntities(
        body
          .replace(/<a\b[^>]*href=["']mailto:([^"']+)["'][^>]*>[\s\S]*?<\/a>/gi, (_match, raw) => {
            try {
              return decodeURIComponent(String(raw));
            } catch {
              return String(raw);
            }
          })
          .replace(/<[^>]+>/g, " "),
      )
    : body;
  const text = identitySource.replace(/\s+/g, " ").trim();
  const match = text.match(
    /\bOn\s+[^<>]{4,80}?\s+([^<>]{1,80}?)\s*<([^<>@\s]+@[^<>@\s]+)>\s*wrote:/i,
  );
  if (!match) return { name: "", email: "" };
  const email = match[2].trim();
  if (/(?:^noreply@|^no-reply@|@judge\.me$|@shopify\.com$)/i.test(email)) {
    return { name: "", email: "" };
  }
  const name = match[1]
    .replace(/^.*?\bat\s+\d{1,2}:\d{2}\s*(?:AM|PM)\s*/i, "")
    .replace(/^.*?\b\d{1,2}:\d{2}\s*(?:AM|PM)\s*/i, "")
    .replace(/^,\s*/, "")
    .trim();
  return { name: name || email, email };
}

function RailHeader({ title, action }: { title: string; action?: React.ReactNode }) {
  return (
    <div style={railHeader}>
      <span>{title}</span>
      {action ?? null}
    </div>
  );
}

function RailButton({
  label,
  count,
  icon,
  dot,
  active,
  onClick,
}: {
  label: string;
  count?: number;
  icon?: React.ReactNode;
  dot?: string;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        ...railButton,
        background: active ? "#d3e3fd" : "transparent",
        color: active ? "#001d35" : "#344054",
        fontWeight: active ? 700 : 600,
      }}
    >
      {icon}
      {dot && <span style={{ ...dotStyle, background: dot }} />}
      <span>{label}</span>
      {typeof count === "number" && <span style={railCount}>{count}</span>}
    </button>
  );
}

function EmptyWorkspace({
  title,
  text,
  action,
  loading,
}: {
  title: string;
  text: string;
  action?: React.ReactNode;
  loading?: boolean;
}) {
  return (
    <section style={emptyWorkspace}>
      {loading ? <RefreshCw size={34} className="animate-spin" /> : <Mail size={46} />}
      <h2 style={emptyTitle}>{title}</h2>
      <p style={emptyText}>{text}</p>
      {action}
    </section>
  );
}

function EmptyInline({ text }: { text: string }) {
  return (
    <div style={emptyInline}>
      <Inbox size={30} />
      <p>{text}</p>
    </div>
  );
}

function DetailState({ title, text, loading }: { title: string; text: string; loading?: boolean }) {
  return (
    <div style={detailState}>
      {loading ? <RefreshCw size={28} className="animate-spin" /> : <Mail size={34} />}
      <h3 style={detailStateTitle}>{title}</h3>
      <p style={detailStateText}>{text}</p>
    </div>
  );
}

function CenteredSpinner() {
  return (
    <div style={emptyInline}>
      <RefreshCw size={26} className="animate-spin" />
    </div>
  );
}

function Avatar({
  label,
  index = 0,
  large = false,
  compact = false,
  variant,
}: {
  label: string;
  index?: number;
  large?: boolean;
  compact?: boolean;
  variant?: "customer" | "admin" | "mailbox";
}) {
  const colors = ["#f7d7c4", "#d7f3dc", "#dbeafe", "#fde68a"];
  const background =
    variant === "admin"
      ? "#dbeafe"
      : variant === "customer"
        ? "#d7f3dc"
        : colors[index % colors.length];
  return (
    <span
      style={{
        ...avatar,
        width: compact ? 32 : large ? 46 : 38,
        height: compact ? 32 : large ? 46 : 38,
        background,
      }}
    >
      {label.slice(0, 1).toUpperCase()}
    </span>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function formatTime(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
  }

  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(
    "en-US",
    sameYear
      ? {
          month: "short",
          day: "numeric",
        }
      : {
          month: "short",
          day: "numeric",
          year: "numeric",
        },
  );
}

function formatMessageDate(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatThreadDate(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDuration(valueMs: number | string | null | undefined) {
  if (valueMs == null) return "—";
  const ms = typeof valueMs === "string" ? Number(valueMs) : valueMs;
  if (!Number.isFinite(ms)) return "—";
  const totalMinutes = Math.round(ms / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    const parts = [`${days}d`];
    if (hours > 0) parts.push(`${hours}h`);
    if (days < 7 && minutes > 0) parts.push(`${minutes}m`);
    return parts.join(" ");
  }
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

const pageShell: React.CSSProperties = {
  height: "100%",
  width: "100%",
  minHeight: 0,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  gap: 12,
  overflow: "hidden",
  background: "#f7f8fa",
  padding: "18px 24px 22px",
};

const topHeader: React.CSSProperties = {
  display: "grid",
  gap: 10,
  minWidth: 0,
};

const headerTopRow: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  flexWrap: "wrap",
  minWidth: 0,
};

const headerBrand: React.CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
};

const storeSwitcherRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  minWidth: 0,
};

const searchBarRow: React.CSSProperties = {
  position: "relative",
  display: "flex",
  alignItems: "center",
  width: "min(100%, 620px)",
  flex: "1 1 420px",
  minWidth: 0,
  height: 48,
  borderRadius: 999,
  background: "#fff",
  border: "1px solid #d8dee8",
  boxShadow: "0 1px 2px rgba(16, 24, 40, 0.04)",
  overflow: "hidden",
};

const searchBarIcon: React.CSSProperties = {
  position: "absolute",
  left: 18,
  color: "#5f6368",
  pointerEvents: "none",
};

const searchBarInput: React.CSSProperties = {
  width: "100%",
  height: "100%",
  border: 0,
  borderRadius: 999,
  background: "transparent",
  padding: "0 54px 0 56px",
  outline: "none",
  fontSize: 14,
  color: "#202124",
};

const searchBarClearButton: React.CSSProperties = {
  position: "absolute",
  right: 12,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 32,
  height: 32,
  border: "none",
  borderRadius: 999,
  background: "#f1f3f4",
  color: "#5f6368",
  cursor: "pointer",
};

const pageTitle: React.CSSProperties = {
  margin: 0,
  color: "#111827",
  fontSize: 28,
  lineHeight: 1.12,
  fontWeight: 900,
  letterSpacing: 0,
};

const pageSubtitle: React.CSSProperties = {
  margin: "5px 0 0",
  color: "#475467",
  fontSize: 13,
  fontWeight: 700,
};

const headerActions: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  flexWrap: "wrap",
  justifyContent: "flex-end",
  minWidth: 0,
  marginLeft: "auto",
};

const storeMenu: React.CSSProperties = {
  minHeight: 46,
  width: "fit-content",
  maxWidth: "100%",
  display: "inline-flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 10,
  padding: "5px 12px 5px 8px",
  background: "#fff",
  border: "1px solid #dadce0",
  borderRadius: 14,
  boxShadow: "0 1px 4px rgba(60, 64, 67, 0.08)",
};

const storeDropdownWrap: React.CSSProperties = {
  position: "relative",
  display: "inline-flex",
  alignItems: "center",
};

const storeTriggerButton: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  height: 34,
  padding: "0 10px 0 4px",
  border: 0,
  borderRadius: 10,
  background: "transparent",
  color: "#101828",
  cursor: "pointer",
};

const storeTriggerName: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 800,
  color: "#101828",
  whiteSpace: "nowrap",
};

const switcherDivider: React.CSSProperties = {
  width: 1,
  height: 22,
  background: "#e5e7eb",
  flexShrink: 0,
};

const mailboxTriggerButton: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  height: 30,
  padding: "0 10px",
  border: "1px solid #bbf7d0",
  borderRadius: 999,
  background: "#ecfdf3",
  color: "#15803d",
  fontSize: 12.5,
  fontWeight: 700,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const mailboxTriggerEmail: React.CSSProperties = {
  whiteSpace: "nowrap",
};

const switcherPopover: React.CSSProperties = {
  position: "absolute",
  top: "calc(100% + 8px)",
  left: 0,
  minWidth: 270,
  maxWidth: 340,
  background: "#fff",
  border: "1px solid #e2e8f0",
  borderRadius: 14,
  boxShadow: "0 14px 34px rgba(15, 23, 42, 0.14)",
  padding: 6,
  zIndex: 80,
};

const switcherSearchWrap: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 10px",
  marginBottom: 4,
  borderRadius: 9,
  background: "#f8fafc",
  border: "1px solid #e2e8f0",
};

const switcherSearchInput: React.CSSProperties = {
  width: "100%",
  border: 0,
  outline: 0,
  background: "transparent",
  fontSize: 13,
  color: "#101828",
};

const switcherList: React.CSSProperties = {
  display: "grid",
  gap: 2,
  maxHeight: 300,
  overflowY: "auto",
};

const switcherOption: React.CSSProperties = {
  width: "100%",
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "8px 10px",
  border: 0,
  borderRadius: 9,
  background: "transparent",
  textAlign: "left",
  cursor: "pointer",
  color: "#1f2937",
};

const switcherOptionActive: React.CSSProperties = {
  background: "#e8f0fe",
  color: "#174ea6",
};

const switcherOptionAvatar: React.CSSProperties = {
  width: 28,
  height: 28,
  borderRadius: 8,
  background: "#111827",
  color: "#fff",
  fontSize: 11,
  fontWeight: 800,
  display: "grid",
  placeItems: "center",
  flexShrink: 0,
};

const switcherOptionAvatarActive: React.CSSProperties = {
  background: "#1a73e8",
};

const switcherOptionText: React.CSSProperties = {
  display: "grid",
  minWidth: 0,
  flex: 1,
};

const switcherOptionTitle: React.CSSProperties = {
  fontSize: 13.5,
  fontWeight: 700,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const switcherOptionSub: React.CSSProperties = {
  fontSize: 11.5,
  color: "#667085",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const switcherEmpty: React.CSSProperties = {
  padding: "12px 10px",
  fontSize: 12.5,
  color: "#667085",
  textAlign: "center",
};

const compactStoreMenu: React.CSSProperties = {
  height: 48,
  gap: 9,
  padding: "0 11px",
  borderRadius: 12,
  boxShadow: "0 1px 4px rgba(60, 64, 67, 0.06)",
};

const storeAvatar: React.CSSProperties = {
  width: 30,
  height: 30,
  borderRadius: 8,
  display: "grid",
  placeItems: "center",
  background: "#101828",
  color: "#fff",
  fontSize: 12,
  fontWeight: 800,
  flexShrink: 0,
};

const activePill: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: "1px solid #bbf7d0",
  background: "#ecfdf3",
  color: "#15803d",
  borderRadius: 999,
  padding: "4px 10px",
  fontSize: 12.5,
  fontWeight: 700,
  whiteSpace: "nowrap",
  flexShrink: 0,
};

const unreadBlock: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: "1px solid #bbf7d0",
  background: "#dcfce7",
  color: "#15803d",
  borderRadius: 999,
  padding: "5px 10px",
  fontSize: 12,
  lineHeight: 1,
  fontWeight: 900,
};

const manageButton: React.CSSProperties = {
  height: 44,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  padding: "0 14px",
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  color: "#101828",
  fontWeight: 800,
  cursor: "pointer",
  boxShadow: "0 2px 8px rgba(16, 24, 40, 0.04)",
};

const manageButtonPrimary: React.CSSProperties = {
  ...manageButton,
  borderColor: "#84cc16",
  background: "#8bd35d",
  color: "#17310f",
};

const inboxLayout: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "230px minmax(360px, 0.78fr) minmax(0, 1.22fr)",
  gap: 16,
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  overflow: "hidden",
};

const inboxEmptyLayout: React.CSSProperties = {
  ...inboxLayout,
  gridTemplateColumns: "260px minmax(0, 1fr)",
};

const inboxReaderLayout: React.CSSProperties = {
  ...inboxLayout,
  gridTemplateColumns: "208px minmax(0, 1fr)",
};

const inboxCollapsedEmptyLayout: React.CSSProperties = {
  ...inboxLayout,
  gridTemplateColumns: "56px minmax(0, 1fr)",
};

const inboxCollapsedReaderLayout: React.CSSProperties = {
  ...inboxLayout,
  gridTemplateColumns: "56px minmax(0, 1fr)",
};

const modalBackdrop: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 60,
  background: "rgba(15, 23, 42, 0.32)",
  display: "grid",
  placeItems: "center",
  padding: 20,
};

const metricsModal: React.CSSProperties = {
  width: "min(900px, 100%)",
  border: "1px solid #d8dee8",
  borderRadius: 16,
  background: "#fff",
  boxShadow: "0 24px 70px rgba(15, 23, 42, 0.26)",
  padding: 22,
  display: "grid",
  gap: 16,
};

const metricsModalHeader: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: 12,
};

const metricsModalTitle: React.CSSProperties = {
  margin: 0,
  color: "#111827",
  fontSize: 24,
  lineHeight: 1.15,
  fontWeight: 950,
};

const metricsModalSubtitle: React.CSSProperties = {
  margin: "5px 0 0",
  color: "#56637a",
  fontSize: 13,
  fontWeight: 800,
};

const modalCloseButton: React.CSSProperties = {
  width: 34,
  height: 34,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  color: "#101828",
  display: "grid",
  placeItems: "center",
  cursor: "pointer",
};

const composerInline: React.CSSProperties = {
  flex: "0 0 auto",
  borderTop: "1px solid #d8dee8",
  background: "#fff",
  boxShadow: "0 -6px 16px rgba(16, 24, 40, 0.06)",
};

const composerInlineHeader: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "10px 16px",
  borderBottom: "1px solid #edf0f2",
};

const composerInlineIdentity: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  color: "#475467",
};

const composerInlineIdentityText: React.CSSProperties = {
  display: "grid",
  gap: 2,
};

const composerInlineBody: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  padding: "0 12px 10px",
};

const composerLauncher: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  flex: "0 0 auto",
  padding: "18px 0 6px",
  background: "#fff",
};

const composerLaunchButton: React.CSSProperties = {
  minHeight: 40,
  border: "1px solid #aeb7c2",
  borderRadius: 999,
  background: "#fff",
  color: "#344054",
  padding: "0 16px",
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const composerInlineCloseButton: React.CSSProperties = {
  width: 30,
  height: 30,
  border: 0,
  borderRadius: 999,
  background: "transparent",
  color: "#667085",
  display: "grid",
  placeItems: "center",
  cursor: "pointer",
};

const rangeSection: React.CSSProperties = {
  display: "grid",
  gap: 8,
};

const rangeLabel: React.CSSProperties = {
  color: "#26364d",
  fontSize: 13,
  fontWeight: 800,
};

const rangeButtons: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const rangeButton: React.CSSProperties = {
  minHeight: 38,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  color: "#101828",
  padding: "0 14px",
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const rangeButtonActive: React.CSSProperties = {
  ...rangeButton,
  borderColor: "#bbf7d0",
  background: "#dcfce7",
  color: "#166534",
};

const metricsFilters: React.CSSProperties = {
  display: "flex",
  alignItems: "end",
  gap: 10,
  flexWrap: "wrap",
};

const fieldLabel: React.CSSProperties = {
  display: "grid",
  gap: 6,
  color: "#475467",
  fontSize: 12,
  fontWeight: 900,
};

const datePickerWrap: React.CSSProperties = {
  position: "relative",
};

const datePickerButton: React.CSSProperties = {
  height: 40,
  minWidth: 150,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  color: "#111827",
  padding: "0 10px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  fontWeight: 800,
  cursor: "pointer",
};

const datePickerPopover: React.CSSProperties = {
  position: "absolute",
  zIndex: 70,
  top: "calc(100% + 6px)",
  left: 0,
  width: 280,
  padding: 12,
  border: "1px solid #d8dee8",
  borderRadius: 12,
  background: "#fff",
  boxShadow: "0 16px 40px rgba(15,23,42,0.18)",
};

const datePickerHeader: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  marginBottom: 10,
  color: "#101828",
  fontSize: 13,
};

const datePickerNavButton: React.CSSProperties = {
  minHeight: 30,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  color: "#344054",
  padding: "0 9px",
  fontSize: 12,
  fontWeight: 800,
  cursor: "pointer",
};

const datePickerGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(7, 1fr)",
  gap: 4,
};

const datePickerWeekday: React.CSSProperties = {
  textAlign: "center",
  color: "#667085",
  fontSize: 11,
  fontWeight: 800,
  padding: "4px 0",
};

const datePickerDay: React.CSSProperties = {
  height: 32,
  border: "1px solid transparent",
  borderRadius: 8,
  background: "transparent",
  color: "#101828",
  fontWeight: 700,
  cursor: "pointer",
};

const datePickerDaySelected: React.CSSProperties = {
  borderColor: "#bbf7d0",
  background: "#dcfce7",
  color: "#166534",
  fontWeight: 900,
};

const datePickerDayMuted: React.CSSProperties = {
  color: "#98a2b3",
};

const applyButton: React.CSSProperties = {
  height: 40,
  border: 0,
  borderRadius: 8,
  background: "#6ac64a",
  color: "#12320f",
  padding: "0 18px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 7,
  fontWeight: 900,
  cursor: "pointer",
};

const metricsGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: 14,
};

const metricCard: React.CSSProperties = {
  border: "1px solid #d9e2ec",
  borderRadius: 12,
  padding: "18px 20px",
  background: "#fff",
  display: "grid",
  gap: 6,
  minWidth: 0,
  position: "relative",
  boxShadow: "0 2px 6px rgba(16, 24, 40, 0.06)",
};

const metricIcon: React.CSSProperties = {
  position: "absolute",
  right: 16,
  top: 16,
};

const metricLabel: React.CSSProperties = {
  color: "#26364d",
  fontSize: 14,
  fontWeight: 900,
};

const metricValue: React.CSSProperties = {
  color: "#111827",
  fontSize: 30,
  lineHeight: 1,
  fontWeight: 950,
};

const metricCaption: React.CSSProperties = {
  color: "#56637a",
  fontSize: 12,
  fontWeight: 800,
};

const metricsBreakdown: React.CSSProperties = {
  border: "1px solid #edf0f2",
  borderRadius: 12,
  overflow: "hidden",
  background: "#fff",
};

const metricLine: React.CSSProperties = {
  minHeight: 44,
  padding: "0 14px",
  borderBottom: "1px solid #edf0f2",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  color: "#26364d",
  fontSize: 14,
  fontWeight: 800,
};

const panel: React.CSSProperties = {
  background: "#fff",
  border: "1px solid #d8dee8",
  borderRadius: 16,
  overflow: "hidden",
  boxShadow: "0 8px 24px rgba(16, 24, 40, 0.05)",
  minWidth: 0,
  minHeight: 0,
};

const railPanel: React.CSSProperties = {
  ...panel,
  overflowX: "hidden",
  overflowY: "auto",
  paddingBottom: 16,
};

const railPanelCollapsed: React.CSSProperties = {
  ...panel,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 8,
  padding: "10px 8px",
};

const listPanel: React.CSSProperties = {
  ...panel,
  display: "flex",
  flexDirection: "column",
};

const conversationListHidden: React.CSSProperties = {
  ...listPanel,
  display: "none",
};

const railHeader: React.CSSProperties = {
  minHeight: 52,
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  padding: "0 16px",
  color: "#344054",
  fontSize: 12,
  fontWeight: 900,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};

const railAction: React.CSSProperties = {
  width: 28,
  height: 28,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  display: "grid",
  placeItems: "center",
  cursor: "pointer",
};

const railHeaderButton: React.CSSProperties = {
  ...railAction,
  color: "#475467",
};

const railCollapseButton: React.CSSProperties = {
  ...railHeaderButton,
  width: 36,
  height: 36,
};

const railIconButton: React.CSSProperties = {
  width: 36,
  height: 36,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  display: "grid",
  placeItems: "center",
  color: "#344054",
  cursor: "pointer",
};

const railComposeIconButton: React.CSSProperties = {
  border: 0,
  background: "var(--color-wise-green)",
  color: "var(--color-wise-dark-green)",
  boxShadow: "var(--shadow-ring)",
};

const railComposeButton: React.CSSProperties = {
  width: "calc(100% - 16px)",
  minHeight: 48,
  margin: "0 8px 12px",
  padding: "0 18px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "flex-start",
  gap: 12,
  border: 0,
  borderRadius: 16,
  background: "#c2e7ff",
  color: "#001d35",
  fontSize: 14,
  fontWeight: 700,
  cursor: "pointer",
  boxShadow: "0 1px 3px rgba(16, 24, 40, 0.12)",
};

const railIconButtonActive: React.CSSProperties = {
  background: "#d3e3fd",
  borderColor: "#a8c7fa",
  color: "#001d35",
};

const railDotButton: React.CSSProperties = {
  ...railIconButton,
};

const railButton: React.CSSProperties = {
  width: "calc(100% - 16px)",
  margin: "0 8px 2px",
  minHeight: 36,
  border: 0,
  borderRadius: 999,
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: "0 14px",
  fontSize: 13.5,
  fontWeight: 600,
  textAlign: "left",
  cursor: "pointer",
};

const railCount: React.CSSProperties = {
  marginLeft: "auto",
  color: "#475467",
  fontSize: 13,
  fontWeight: 800,
};

const labelTreeRow: React.CSSProperties = {
  minHeight: 34,
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) 30px",
  alignItems: "center",
  gap: 4,
  paddingRight: 8,
};

const labelTreeButton: React.CSSProperties = {
  minWidth: 0,
  minHeight: 32,
  border: 0,
  borderRadius: 999,
  background: "transparent",
  display: "grid",
  gridTemplateColumns: "8px minmax(0, 1fr) auto",
  alignItems: "center",
  gap: 10,
  padding: "0 10px",
  color: "#344054",
  fontSize: 13,
  fontWeight: 600,
  textAlign: "left",
  cursor: "pointer",
};

const activeLabelTreeButton: React.CSSProperties = {
  background: "#d3e3fd",
  color: "#001d35",
  fontWeight: 700,
};

const labelTreeDot: React.CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: 999,
  background: "#7c3aed",
};

const labelTreeText: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const labelTreeCount: React.CSSProperties = {
  minWidth: 18,
  color: "#475467",
  fontSize: 13,
  fontWeight: 900,
  textAlign: "right",
};

const labelTreeActions: React.CSSProperties = {
  position: "relative",
  display: "flex",
  justifyContent: "flex-end",
};

const labelTreeActionButton: React.CSSProperties = {
  width: 26,
  height: 26,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  color: "#475467",
  display: "grid",
  placeItems: "center",
  cursor: "pointer",
};

const labelTreeActionMenu: React.CSSProperties = {
  position: "absolute",
  top: 30,
  right: 0,
  zIndex: 70,
  minWidth: 168,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  boxShadow: "0 12px 26px rgba(16, 24, 40, 0.16)",
  padding: 6,
};

const labelTreeMenuButton: React.CSSProperties = {
  width: "100%",
  border: 0,
  borderRadius: 6,
  background: "transparent",
  padding: "8px 10px",
  color: "#101828",
  fontSize: 13,
  fontWeight: 800,
  textAlign: "left",
  cursor: "pointer",
};

const dotStyle: React.CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: 999,
};

const listToolbar: React.CSSProperties = {
  height: 70,
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: "0 18px",
  borderBottom: "1px solid #edf0f2",
};

const listTitleBlock: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  color: "#101828",
  fontSize: 15,
};

const smallCount: React.CSSProperties = {
  minWidth: 24,
  height: 22,
  borderRadius: 999,
  background: "#eef2f6",
  display: "grid",
  placeItems: "center",
  color: "#475467",
  fontSize: 12,
  fontWeight: 800,
};

const toolbarButtons: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
};

const selectAllLabel: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  color: "#475467",
  fontSize: 13,
  fontWeight: 800,
  whiteSpace: "nowrap",
};

const bulkToolbar: React.CSSProperties = {
  minHeight: 46,
  borderTop: "1px solid #edf0f2",
  borderBottom: "1px solid #edf0f2",
  background: "#f8fafc",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 12px",
  color: "#101828",
  fontSize: 13,
};

const bulkActionButton: React.CSSProperties = {
  minHeight: 32,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  color: "#344054",
  padding: "0 10px",
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const bulkLabelWrap: React.CSSProperties = {
  position: "relative",
};

const bulkLabelMenu: React.CSSProperties = {
  position: "absolute",
  top: 38,
  left: 0,
  zIndex: 45,
  width: 280,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  boxShadow: "0 16px 34px rgba(16, 24, 40, 0.16)",
  overflow: "hidden",
};

const smallButton: React.CSSProperties = {
  minHeight: 36,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  padding: "0 12px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 7,
  color: "#101828",
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const iconButton: React.CSSProperties = {
  width: 36,
  height: 36,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  display: "inline-grid",
  placeItems: "center",
  color: "#101828",
  cursor: "pointer",
};

const conversationScroller: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
};

const conversationRow: React.CSSProperties = {
  width: "100%",
  minHeight: 48,
  border: 0,
  borderBottom: "1px solid #edf0f2",
  display: "grid",
  gridTemplateColumns: "44px minmax(0, 1fr) minmax(176px, max-content)",
  gap: 8,
  padding: "6px 14px",
  textAlign: "left",
  cursor: "pointer",
  alignItems: "center",
};

const rowControls: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
};

const starButton: React.CSSProperties = {
  width: 22,
  height: 22,
  border: 0,
  borderRadius: 999,
  background: "transparent",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
  padding: 0,
};

const rowHoverActionButton: React.CSSProperties = {
  width: 30,
  height: 30,
  border: 0,
  borderRadius: 999,
  background: "transparent",
  color: "#475467",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
  padding: 0,
};

const rowTimestampGroup: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
};

const labelColorSection: React.CSSProperties = {
  padding: "6px 8px 8px",
  borderBottom: "1px solid #edf0f2",
  marginBottom: 4,
};

const labelColorHeading: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 800,
  color: "#667085",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  marginBottom: 6,
};

const labelColorGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(6, 20px)",
  gap: 5,
};

const labelColorSwatch: React.CSSProperties = {
  width: 20,
  height: 20,
  border: "1px solid rgba(16, 24, 40, 0.12)",
  borderRadius: 4,
  fontSize: 11,
  fontWeight: 800,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
  padding: 0,
};

const labelColorResetButton: React.CSSProperties = {
  marginTop: 6,
  width: "100%",
  border: "1px solid #d8dee8",
  borderRadius: 5,
  background: "#f8fafc",
  color: "#475467",
  fontSize: 11,
  fontWeight: 700,
  padding: "3px 6px",
  cursor: "pointer",
};

const detailActionBar: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: "8px 16px",
  borderBottom: "1px solid #edf0f2",
  background: "#fff",
  flex: "0 0 auto",
  zIndex: 4,
};

const detailToolbarDivider: React.CSSProperties = {
  width: 1,
  height: 20,
  background: "#e5e7eb",
  margin: "0 6px",
};

const detailToolbarButton: React.CSSProperties = {
  height: 32,
  border: 0,
  borderRadius: 6,
  background: "transparent",
  color: "#475467",
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "0 8px",
  fontSize: 12,
  fontWeight: 700,
  cursor: "pointer",
};

const detailSubjectRow: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 6,
};

const rowLabelMenu: React.CSSProperties = {
  position: "fixed",
  zIndex: 60,
  width: 300,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  boxShadow: "0 18px 40px rgba(16, 24, 40, 0.18)",
  overflow: "hidden",
};

const gmailMenuHeader: React.CSSProperties = {
  minHeight: 44,
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "0 12px",
  color: "#101828",
  fontSize: 14,
  fontWeight: 800,
  borderBottom: "1px solid #edf0f2",
};

const menuCloseButton: React.CSSProperties = {
  marginLeft: "auto",
  width: 28,
  height: 28,
  border: 0,
  borderRadius: 6,
  background: "transparent",
  color: "#667085",
  cursor: "pointer",
  fontSize: 18,
  lineHeight: 1,
};

const checkboxStyle: React.CSSProperties = {
  width: 16,
  height: 16,
  margin: 0,
  cursor: "pointer",
  borderRadius: 4,
  border: "1px solid #cbd5e1",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#fff",
  fontSize: 12,
  fontWeight: 900,
  flexShrink: 0,
};

const avatar: React.CSSProperties = {
  borderRadius: 999,
  display: "grid",
  placeItems: "center",
  color: "#101828",
  fontWeight: 900,
  fontSize: 14,
  flex: "0 0 auto",
};

const rowBody: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(170px, 220px) minmax(0, max-content) minmax(0, 1fr)",
  alignItems: "center",
  gap: 8,
  minWidth: 0,
  alignSelf: "center",
};

const rowTop: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 10,
  width: "100%",
  minWidth: 0,
  overflow: "hidden",
};

const rowIdentity: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
};

const truncate: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const unreadDot: React.CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: 999,
  background: "#2563eb",
  flex: "0 0 auto",
};

const timeText: React.CSSProperties = {
  color: "#475467",
  fontSize: 12,
  whiteSpace: "nowrap",
};

const rowSubject: React.CSSProperties = {
  color: "#202124",
  fontSize: 13.5,
  fontWeight: 700,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: 0,
  flex: "0 1 auto",
  maxWidth: "58%",
};

const rowSubjectLine: React.CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: 4,
  minWidth: 0,
  flex: "1 1 auto",
  overflow: "hidden",
  lineHeight: 1.35,
};

const rowSnippetInline: React.CSSProperties = {
  color: "#5f6368",
  fontSize: 13,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: 0,
  flex: "1 1 0%",
};

const toolbarLeftGroup: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  minWidth: 0,
};

const toolbarRangeText: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "#5f6368",
  whiteSpace: "nowrap",
  marginRight: 4,
};

const rowMeta: React.CSSProperties = {
  display: "flex",
  gap: 4,
  alignItems: "center",
  minWidth: 0,
  maxWidth: 280,
  overflow: "hidden",
  whiteSpace: "nowrap",
};

const rowSide: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: 5,
  minWidth: 176,
  whiteSpace: "nowrap",
};

const storeBadge: React.CSSProperties = {
  border: "1px solid #d7efcd",
  background: "#eef9e9",
  color: "#2f7d32",
  borderRadius: 6,
  padding: "3px 8px",
  fontSize: 12,
  fontWeight: 800,
};

const neutralBadge: React.CSSProperties = {
  border: "1px solid transparent",
  background: "#eef0f2",
  color: "#475467",
  borderRadius: 4,
  padding: "1px 6px",
  fontSize: 11,
  fontWeight: 800,
  lineHeight: "18px",
};

const repliedBadge: React.CSSProperties = {
  ...neutralBadge,
  boxSizing: "border-box",
  width: 28,
  minWidth: 28,
  height: 28,
  padding: 0,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#067647",
  background: "#ecfdf3",
  borderColor: "#abefc6",
  whiteSpace: "nowrap",
};

const messageCountInline: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  minWidth: 14,
  color: "#667085",
  lineHeight: 1,
  fontSize: 12,
  fontWeight: 800,
};

const responseTimeBadge: React.CSSProperties = {
  border: "1px solid #bbf7d0",
  background: "#ecfdf3",
  color: "#047857",
  borderRadius: 999,
  padding: "4px 8px",
  fontSize: 12,
  fontWeight: 900,
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
};

const responseTimeBadgeDanger: React.CSSProperties = {
  ...responseTimeBadge,
  borderColor: "#fee2e2",
  background: "#fff1f2",
  color: "#dc2626",
};

const rowNoteWrap: React.CSSProperties = {
  position: "relative",
  display: "inline-flex",
};

const rowNoteButton: React.CSSProperties = {
  border: "1px solid #f2d36b",
  borderRadius: 6,
  background: "#fff7d6",
  color: "#92400e",
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  minHeight: 24,
  padding: "0 7px",
  fontSize: 12,
  fontWeight: 900,
  cursor: "pointer",
};

const rowNotePopover: React.CSSProperties = {
  position: "absolute",
  top: 30,
  left: 0,
  zIndex: 55,
  width: 280,
  border: "1px solid #f2d36b",
  borderRadius: 8,
  background: "#fffbeb",
  boxShadow: "0 16px 34px rgba(16, 24, 40, 0.16)",
  overflow: "hidden",
};

const rowNoteItem: React.CSSProperties = {
  padding: "10px 12px",
  borderBottom: "1px solid #fde68a",
};

const internalNoteBadge: React.CSSProperties = {
  ...neutralBadge,
  background: "#fff7d6",
  borderColor: "#f2d36b",
  color: "#92400e",
  cursor: "pointer",
};

const internalNotesPanel: React.CSSProperties = {
  marginTop: 10,
  maxWidth: 520,
  border: "1px solid #f2d36b",
  borderRadius: 8,
  background: "#fffbeb",
  overflow: "hidden",
};

const internalNoteItem: React.CSSProperties = {
  padding: "10px 12px",
  borderBottom: "1px solid #fde68a",
};

const internalNoteMeta: React.CSSProperties = {
  marginBottom: 4,
  color: "#92400e",
  fontSize: 12,
  fontWeight: 800,
};

const internalNoteBody: React.CSSProperties = {
  color: "#101828",
  fontSize: 13,
  lineHeight: 1.45,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const detailPanel: React.CSSProperties = {
  ...panel,
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  overflow: "hidden",
  borderRadius: 10,
  boxShadow: "none",
};

const detailHeader: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 12,
  padding: "16px 20px",
  borderBottom: "1px solid #edf0f2",
  flex: "0 0 auto",
  background: "#fff",
  zIndex: 3,
};

const readerBackButton: React.CSSProperties = {
  width: 34,
  height: 34,
  border: "1px solid #d8dee8",
  borderRadius: 999,
  background: "#fff",
  display: "grid",
  placeItems: "center",
  color: "#475467",
  cursor: "pointer",
  flex: "0 0 auto",
};

const detailHeadingBlock: React.CSSProperties = {
  minWidth: 0,
  display: "flex",
  alignItems: "center",
  gap: 10,
  flexWrap: "wrap",
};

const detailSubjectLine: React.CSSProperties = {
  margin: 0,
  color: "#101828",
  fontSize: 20,
  fontWeight: 700,
  lineHeight: 1.3,
};

const detailTags: React.CSSProperties = {
  display: "flex",
  gap: 6,
  alignItems: "center",
  flexWrap: "wrap",
};

const subjectLabelBadge: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  minHeight: 24,
  padding: "0 8px",
  borderRadius: 5,
  background: "#f2f4f7",
  color: "#475467",
  fontSize: 11,
  fontWeight: 600,
};

const detailBody: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  display: "flex",
  flexDirection: "column",
  background: "#fff",
  minWidth: 0,
};

const threadArea: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  gap: 14,
  padding: "20px 20px 22px",
  minWidth: 0,
};

const threadAreaReader: React.CSSProperties = {
  ...threadArea,
  maxWidth: "none",
  width: "100%",
  margin: 0,
  gap: 0,
  padding: "0 24px",
};

const collapsedThreadGroup: React.CSSProperties = {
  width: "100%",
  display: "grid",
  gridTemplateColumns: "38px minmax(0, 1fr)",
  alignItems: "center",
  gap: 12,
  padding: "4px 0",
  border: 0,
  background: "transparent",
  color: "#475467",
  cursor: "pointer",
};

const collapsedThreadCount: React.CSSProperties = {
  width: 38,
  height: 38,
  display: "grid",
  placeItems: "center",
  border: "1px solid #d8dee8",
  borderRadius: "50%",
  background: "#fff",
  fontSize: 13,
  fontWeight: 600,
};

const collapsedThreadLine: React.CSSProperties = {
  width: "100%",
  height: 1,
  background: "#e5e7eb",
};

const threadComposerArea: React.CSSProperties = {
  width: "100%",
  padding: "0 24px 24px 74px",
};

const threadBubbleRow: React.CSSProperties = {
  width: "100%",
  display: "flex",
  alignItems: "flex-start",
  gap: 12,
  padding: "14px 0",
  borderBottom: "1px solid #e5e7eb",
  minWidth: 0,
};

const gmailThreadCard: React.CSSProperties = {
  width: "100%",
  maxWidth: "none",
  border: 0,
  borderRadius: 0,
  padding: 0,
  background: "#fff",
  overflow: "visible",
  boxShadow: "none",
  minWidth: 0,
};

const htmlThreadCard: React.CSSProperties = {
  width: "100%",
  maxWidth: "none",
};

const adminThreadCard: React.CSSProperties = {
  background: "#fff",
};

const internalThreadCard: React.CSSProperties = {
  maxWidth: "none",
  background: "#fff7d6",
};

const emailHeader: React.CSSProperties = {
  display: "grid",
  gap: 4,
  padding: "1px 0 0",
  background: "#fff",
  borderBottom: 0,
  cursor: "pointer",
  outline: "none",
  textAlign: "left",
};

const adminEmailHeader: React.CSSProperties = {
  background: "#fff",
};

const internalEmailHeader: React.CSSProperties = {
  background: "#fff7d6",
  borderBottomColor: "#f2d36b",
};

const emailHeaderTop: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
};

const threadMetaBlock: React.CSSProperties = {
  display: "grid",
  gap: 2,
  minWidth: 0,
  flex: 1,
};

const threadTitleLine: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  minWidth: 0,
};

const threadSenderText: React.CSSProperties = {
  minWidth: 0,
  maxWidth: "min(30vw, 320px)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "#344054",
  fontSize: 14,
  fontWeight: 700,
};

const threadSenderAddress: React.CSSProperties = {
  minWidth: 0,
  maxWidth: "min(28vw, 300px)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "#667085",
  fontSize: 12,
  fontWeight: 500,
};

const threadInlineSummary: React.CSSProperties = {
  minWidth: 0,
  flex: 1,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "#475467",
  fontSize: 13,
  fontWeight: 400,
};

const threadTypeBadge: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  minHeight: 22,
  borderRadius: 5,
  padding: "0 8px",
  background: "#f2f4f7",
  color: "#344054",
  fontSize: 12,
  fontWeight: 700,
};

const adminThreadTypeBadge: React.CSSProperties = {
  background: "#dbeafe",
  color: "#1d4ed8",
};

const internalThreadTypeBadge: React.CSSProperties = {
  background: "#fef3c7",
  color: "#92400e",
};

const threadTimeText: React.CSSProperties = {
  color: "#667085",
  fontSize: 12,
  fontWeight: 500,
  whiteSpace: "nowrap",
};

const replyDeliveryBadge: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  minHeight: 20,
  borderRadius: 999,
  padding: "0 7px",
  background: "#e0f2fe",
  color: "#0369a1",
  fontSize: 11,
  fontWeight: 900,
  whiteSpace: "nowrap",
};

const replyDeliveryVerifyingBadge: React.CSSProperties = {
  background: "#f3e8ff",
  color: "#6d28d9",
};

const replyDeliveryFailedBadge: React.CSSProperties = {
  background: "#fee4e2",
  color: "#b42318",
};

const replyDeliveryUnknownBadge: React.CSSProperties = {
  background: "#fef3c7",
  color: "#92400e",
};

const replyDeliveryError: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
  color: "#b42318",
  fontSize: 12,
  fontWeight: 700,
  lineHeight: 1.4,
};

const replyRecoveryButton: React.CSSProperties = {
  border: "1px solid #fda29b",
  borderRadius: 6,
  background: "#fff",
  color: "#b42318",
  padding: "3px 7px",
  fontSize: 11,
  fontWeight: 900,
  cursor: "pointer",
};

const messageDetailsToggle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  minHeight: 20,
  maxWidth: "min(62vw, 620px)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  border: 0,
  padding: 0,
  background: "transparent",
  color: "#667085",
  fontSize: 11,
  fontWeight: 500,
  cursor: "pointer",
};

const messageDetailsPanel: React.CSSProperties = {
  display: "grid",
  gap: 6,
  padding: "9px 0 7px",
  borderBottom: 0,
  background: "#fbfcfe",
};

const messageDetailsRow: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "58px minmax(0, 1fr)",
  gap: 10,
  fontSize: 12,
  lineHeight: 1.4,
};

const messageDetailsLabel: React.CSSProperties = {
  color: "#667085",
  fontWeight: 800,
};

const messageDetailsValue: React.CSSProperties = {
  color: "#344054",
  minWidth: 0,
  overflowWrap: "anywhere",
};

const emailHeaderGrid: React.CSSProperties = {
  display: "grid",
  gap: 6,
  minWidth: 0,
  flex: 1,
};

const emailHeaderRow: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "72px minmax(0, 1fr)",
  gap: 10,
  color: "#344054",
  fontSize: 13,
};

const messageMenuWrap: React.CSSProperties = {
  position: "relative",
  flex: "0 0 auto",
};

const messageMenu: React.CSSProperties = {
  position: "absolute",
  top: 38,
  right: 0,
  zIndex: 30,
  minWidth: 190,
  maxWidth: "min(320px, calc(100vw - 40px))",
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  boxShadow: "0 16px 34px rgba(16, 24, 40, 0.16)",
  padding: 6,
};

const labelMenuPanel: React.CSSProperties = {
  display: "grid",
  gap: 0,
};

const labelMenuTitle: React.CSSProperties = {
  padding: "12px 14px 8px",
  fontSize: 13,
  fontWeight: 800,
  color: "#344054",
};

const actionMenuButton: React.CSSProperties = {
  width: "100%",
  border: 0,
  background: "transparent",
  padding: "8px 10px",
  borderRadius: 8,
  textAlign: "left",
  fontSize: 14,
  fontWeight: 700,
  color: "#101828",
  cursor: "pointer",
};

const labelMenuDivider: React.CSSProperties = {
  height: 1,
  background: "#edf0f2",
};

const labelMenuActions: React.CSSProperties = {
  padding: "6px 8px",
  display: "grid",
  gap: 2,
};

const labelSearchRow: React.CSSProperties = {
  padding: "0 12px 10px",
  borderBottom: "1px solid #edf0f2",
};

const labelSearchInput: React.CSSProperties = {
  width: "100%",
  height: 36,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  padding: "0 10px",
  outline: "none",
  fontSize: 13,
};

const labelMenuList: React.CSSProperties = {
  maxHeight: 260,
  overflow: "auto",
  padding: "8px 8px 4px",
  display: "grid",
  gap: 4,
};

const labelMenuOption: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "8px 10px",
  borderRadius: 8,
  fontSize: 14,
  color: "#101828",
  cursor: "pointer",
};

const labelMenuEmpty: React.CSSProperties = {
  padding: "10px 12px",
  color: "#667085",
  fontSize: 13,
};

const labelMenuFooter: React.CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  padding: 12,
  borderTop: "1px solid #edf0f2",
  background: "#fff",
};

const attachmentList: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  padding: 12,
  borderTop: "1px solid #edf0f2",
};

const inlineAttachmentGrid: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 10,
  padding: "12px 0 4px",
};

const inlineAttachmentCard: React.CSSProperties = {
  display: "grid",
  gap: 6,
  width: 180,
  padding: 6,
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  color: "#344054",
  textDecoration: "none",
  overflow: "hidden",
};

const inlineAttachmentImage: React.CSSProperties = {
  display: "block",
  width: "100%",
  height: 132,
  objectFit: "cover",
  borderRadius: 5,
  background: "#f2f4f7",
};

const inlineAttachmentCaption: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  padding: "0 2px",
  fontSize: 11,
  fontWeight: 700,
};

const attachmentChip: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  padding: "5px 8px",
  color: "#344054",
  background: "#f8fafc",
  fontSize: 12,
  fontWeight: 800,
};

const attachmentLink: React.CSSProperties = {
  ...attachmentChip,
  color: "#2458d3",
  textDecoration: "none",
  cursor: "pointer",
};

const attachmentRepairNotice: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  width: "fit-content",
  marginTop: 4,
  padding: "4px 8px",
  border: "1px solid #bfdbfe",
  borderRadius: 999,
  background: "#eff6ff",
  color: "#1d4ed8",
  fontSize: 11,
  fontWeight: 700,
};

const composerTabs: React.CSSProperties = {
  height: 40,
  display: "flex",
  alignItems: "end",
  gap: 20,
  padding: "0 14px",
  borderBottom: "1px solid #edf0f2",
};

const activeTab: React.CSSProperties = {
  height: 40,
  border: 0,
  borderBottom: "2px solid #2f7d32",
  background: "transparent",
  color: "#2f7d32",
  fontWeight: 900,
  cursor: "pointer",
};

const inactiveTab: React.CSSProperties = {
  height: 40,
  border: 0,
  background: "transparent",
  color: "#101828",
  fontWeight: 800,
  cursor: "pointer",
};

const disabledTab: React.CSSProperties = {
  height: 40,
  display: "inline-flex",
  alignItems: "center",
  color: "#667085",
  fontWeight: 800,
  cursor: "default",
};

const replyTextarea: React.CSSProperties = {
  width: "100%",
  resize: "vertical",
  minHeight: 92,
  maxHeight: 280,
  border: 0,
  outline: 0,
  padding: 14,
  color: "#101828",
  fontSize: 14,
  lineHeight: 1.5,
};

const composerFooter: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  padding: 12,
};

const composerTools: React.CSSProperties = {
  display: "flex",
  gap: 8,
};

const composerActions: React.CSSProperties = {
  display: "flex",
  gap: 8,
  alignItems: "center",
};

const composerAttachmentList: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  padding: "0 12px 10px",
};

const squareTool: React.CSSProperties = {
  width: 32,
  height: 32,
  border: "1px solid #d8dee8",
  borderRadius: 6,
  background: "#fff",
  display: "grid",
  placeItems: "center",
  color: "#344054",
  cursor: "pointer",
};

const attachmentRemoveButton: React.CSSProperties = {
  width: 18,
  height: 18,
  border: 0,
  borderRadius: 999,
  background: "transparent",
  color: "#667085",
  cursor: "pointer",
  display: "grid",
  placeItems: "center",
  fontSize: 15,
  lineHeight: 1,
};

const primaryButton: React.CSSProperties = {
  minHeight: 36,
  border: 0,
  borderRadius: 6,
  background: "#4f46e5",
  color: "#fff",
  padding: "0 14px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 7,
  fontSize: 13,
  fontWeight: 900,
  cursor: "pointer",
};

const primaryButtonDisabled: React.CSSProperties = {
  background: "#98a2b3",
  cursor: "wait",
  opacity: 0.9,
};

const replyProgressNotice: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  minHeight: 34,
  padding: "0 14px",
  borderTop: "1px solid #edf0f2",
  color: "#475467",
  fontSize: 12,
};

const pager: React.CSSProperties = {
  minHeight: 52,
  borderTop: "1px solid #edf0f2",
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: 12,
  padding: "0 16px",
};

const pagerSummary: React.CSSProperties = {
  marginRight: "auto",
  color: "#667085",
  fontSize: 13,
  fontWeight: 700,
  lineHeight: 1.4,
};

const pagerButton: React.CSSProperties = {
  ...smallButton,
  minWidth: 40,
  height: 36,
  borderRadius: 8,
};

const pagerCurrent: React.CSSProperties = {
  width: 36,
  height: 36,
  borderRadius: 8,
  background: "#dcfce7",
  color: "#166534",
  display: "grid",
  placeItems: "center",
  fontSize: 14,
  fontWeight: 900,
};

const mutedMini: React.CSSProperties = {
  color: "#667085",
  fontSize: 13,
  lineHeight: 1.4,
};

const emptyWorkspace: React.CSSProperties = {
  minHeight: "calc(100vh - 220px)",
  border: "1px solid #d8dee8",
  borderRadius: 8,
  background: "#fff",
  display: "grid",
  placeItems: "center",
  alignContent: "center",
  gap: 14,
  color: "#98a2b3",
  textAlign: "center",
};

const emptyTitle: React.CSSProperties = {
  margin: 0,
  color: "#344054",
  fontSize: 18,
  fontWeight: 900,
};

const emptyText: React.CSSProperties = {
  margin: 0,
  maxWidth: 480,
  color: "#667085",
  fontSize: 14,
  lineHeight: 1.5,
};

const emptyInline: React.CSSProperties = {
  minHeight: 220,
  display: "grid",
  placeItems: "center",
  alignContent: "center",
  gap: 10,
  color: "#98a2b3",
  textAlign: "center",
  padding: 24,
};

const detailState: React.CSSProperties = {
  flex: 1,
  minHeight: 220,
  display: "grid",
  placeItems: "center",
  alignContent: "center",
  gap: 8,
  padding: 28,
  textAlign: "center",
  color: "#667085",
};

const detailStateTitle: React.CSSProperties = {
  margin: "4px 0 0",
  color: "#101828",
  fontSize: 16,
  fontWeight: 900,
};

const detailStateText: React.CSSProperties = {
  margin: 0,
  maxWidth: 320,
  color: "#667085",
  fontSize: 14,
  lineHeight: 1.5,
};

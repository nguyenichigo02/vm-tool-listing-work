import { readFileSync } from "node:fs";

describe("mailbox UI source", () => {
  const source = readFileSync("src/app/(authed)/mailboxes/MailboxesClient.tsx", "utf8");

  it("does not render placeholder filter, sort, or assign controls", () => {
    expect(source).not.toContain("<Filter size=");
    expect(source).not.toContain("Sort: Newest");
    expect(source).not.toContain("<UserPlus");
    expect(source).not.toContain("> Assign");
  });

  it("opens internal note mode without pretending it is persisted", () => {
    expect(source).toContain('const [composerMode, setComposerMode] = useState<"reply" | "note">("reply")');
    expect(source).toContain('placeholder="Write an internal note..."');
    expect(source).toContain("onSaveInternalNote(internalNoteText)");
  });

  it("supports reply attachment upload without rendering unrelated composer tools", () => {
    expect(source).toContain("composerAttachments");
    expect(source).toContain("onUploadAttachment(file)");
    expect(source).toContain('title="Attachments"');
    expect(source).not.toContain('title="Emoji"');
    expect(source).not.toContain('title="Quick actions"');
    expect(source).not.toContain('title="More options"');
  });

  it("renders persisted thread attachments as clickable file links", () => {
    expect(source).toContain("url?: string;");
    expect(source).toContain("contentType?: string;");
    expect(source).toContain("attachment.url");
    expect(source).toContain('target="_blank"');
    expect(source).toContain("attachmentLink");
  });

  it("renders inbound image attachments inline and shows repair progress", () => {
    expect(source).toContain("function isInlineImageAttachment");
    expect(source).toContain("inlineImageAttachments");
    expect(source).toContain("<img");
    expect(source).toContain('loading="lazy"');
    expect(source).toContain("inlineAttachmentImage");
    expect(source).toContain('conversation.attachmentState === "REPAIRING"');
    expect(source).toContain("ATTACHMENT_REPAIR_POLL_ATTEMPTS");
    expect(source).toContain("ATTACHMENT_REPAIR_POLL_DELAY_MS");
    expect(source).toContain("Loading attachments...");
  });

  it("renders selected conversations in a Gmail-style reader layout", () => {
    expect(source).toContain("const readingConversation = Boolean(selectedConv)");
    expect(source).toContain("const inboxGridStyle = readingConversation");
    expect(source).toContain("style={inboxGridStyle}");
    expect(source).toContain("const [railCollapsed, setRailCollapsed] = useState(false)");
    expect(source).toContain("collapsed={railCollapsed}");
    expect(source).toContain("onToggleCollapsed={() => setRailCollapsed((value) => !value)}");
    expect(source).toContain("{!selectedConv ? (");
    expect(source).toContain("{selectedConv ? (");
    expect(source).toContain("onBack={() => {");
    expect(source).toContain("setSelectedConv(null)");
    expect(source).toContain("inboxReaderLayout");
    expect(source).toContain("inboxEmptyLayout");
    expect(source).toContain("inboxCollapsedReaderLayout");
    expect(source).toContain("threadAreaReader");
    expect(source).toContain("gmailThreadCard");
    expect(source).toContain("maxWidth: \"min(100%, 1180px)\"");
    expect(source).toContain("const isAdminReply = thread.displayType === \"app_reply\"");
    expect(source).toContain("const isInternalNote = thread.displayType === \"internal\"");
    expect(source).toContain("const internalNoteCount = internalNotes.length");
    expect(source).toContain("const visibleThreads = threads.filter((thread) => !thread.hidden && thread.displayType !== \"internal\")");
    expect(source).toContain("internalNoteBadge");
    expect(source).toContain("const [notesOpen, setNotesOpen] = useState(false)");
    expect(source).toContain("const internalNotes = threads.filter((thread) => !thread.hidden && thread.displayType === \"internal\")");
    expect(source).toContain("onClick={() => setNotesOpen((value) => !value)}");
    expect(source).toContain("internalNotesPanel");
    expect(source).toContain("internalNoteBody");
    expect(source).toContain("Customer email");
    expect(source).toContain("Admin reply");
    expect(source).toContain("Internal only");
    expect(source).toContain('<span style={internalOnlyBadge}>Internal only</span>');
    expect(source).not.toContain("{detailContactEmail}");
    expect(source).not.toContain("<strong>{senderLabel}</strong>");
    expect(source).toContain("const isHtmlThread = isHtmlEmail(thread.contentType, thread.body)");
    expect(source).toContain("const [expandedThreadIds, setExpandedThreadIds] = useState<string[]>([])");
    expect(source).toContain("const latestThread = [...threads].reverse().find((thread) => !thread.hidden && thread.displayType !== \"internal\")");
    expect(source).toContain("expanded={expandedThreadIds.includes(String(thread.id))}");
    expect(source).toContain("function summarizeEmailBody");
    expect(source).toContain("threadSummaryButton");
    expect(source).toContain("htmlThreadCard");
    expect(source).toContain("adminThreadCard");
    expect(source).toContain("internalThreadCard");
    expect(source).toContain('variant="admin"');
    expect(source).toContain('variant="customer"');
    expect(source).toContain('sender.name && sender.name !== sender.email');
    expect(source).toContain("<EmailBodyRenderer");
    expect(source).toContain("compact");
    expect(source).not.toContain("messageMenuButton");
    expect(source).toContain("const displayLabels = rowLabels.filter((label) => label.type === \"USER\" && label.state === \"ACTIVE\")");
    expect(source).toContain("const displayLabelChips = conversationLabels.filter((label) => label.type === \"USER\" && label.state === \"ACTIVE\")");
    expect(source).not.toContain("<span style={neutralBadge}>Email</span>");
    expect(source).toContain("const rowInternalNotes = conversation.internalNotes ?? []");
    expect(source).toContain("<StickyNote size={14} />");
    expect(source).toContain("setNotesOpen((value) => !value)");
    expect(source).toContain("rowNotePopover");
  });

  it("uses the compact global shell for Mailboxes", () => {
    const shell = readFileSync("src/app/(authed)/AuthedShell.tsx", "utf8");

    expect(shell).toContain("if (pathname.startsWith(\"/auto-fulfill\") || isAiHubRoute || isMailboxRoute)");
    expect(shell).toContain('aria-label="Back to dashboard"');
  });

  it("expands a Gmail-style inline reply composer instead of opening a modal", () => {
    expect(source).toContain("const [composerOpen, setComposerOpen] = useState(false)");
    expect(source).toContain("function ReplyComposerInline(");
    expect(source).not.toContain("function ReplyComposerModal(");
    expect(source).toContain("composerOpen ? (");
    expect(source).toContain('role="region"');
    expect(source).toContain('aria-label="Reply composer"');
    expect(source).toContain("setComposerOpen(true)");
    expect(source).toContain("onClose={() => setComposerOpen(false)}");
    expect(source).toContain("aria-expanded={composerOpen}");
    expect(source).toContain("ReplyComposerInline");
    expect(source).toContain("const composerLauncher");
  });

  it("defines a one-column mailbox layout for narrow screens", () => {
    const styles = readFileSync("src/app/globals.css", "utf8");

    expect(source).toContain('className="mailbox-layout"');
    expect(styles).toContain(".mailbox-layout");
    expect(styles).toContain("grid-template-columns: 1fr");
  });

  it("does not show the empty conversation reader on first load", () => {
    expect(source).toContain("{!selectedConv ? (");
    expect(source).toContain("{selectedConv ? (");
    expect(source).toContain(") : null}");
    expect(source).not.toContain("Select a conversation");
  });

  it("renders Gmail-style conversation label menu actions and tree labels", () => {
    expect(source).toContain("openLabelMenu(event.clientX, event.clientY)");
    expect(source).toContain("onContextMenu={(event) => {\n        event.preventDefault();\n        openLabelMenu(event.clientX, event.clientY);\n      }}");
    expect(source).toContain('import { createPortal } from "react-dom";');
    expect(source).toContain("createPortal((");
    expect(source).toContain("document.body");
    expect(source).toContain('document.addEventListener("pointerdown", closeMenu)');
    expect(source).toContain('document.removeEventListener("pointerdown", closeMenu)');
    expect(source).toContain('event.key === "Escape"');
    expect(source).toContain("onPointerDown={(event) => event.stopPropagation()}");
    expect(source).toContain("const [menuSize, setMenuSize] = useState<{ width: number; height: number }>({ width: 300, height: 520 })");
    expect(source).toContain("const menuMaxHeight = Math.max(280, viewportHeight - 16)");
    expect(source).toContain("setMenuSize({ width: rect.width, height: rect.height })");
    expect(source).toContain("maxHeight: menuMaxHeight");
    expect(source).not.toContain("window.innerHeight - 420");
    expect(source).toContain("const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null)");
    expect(source).toContain("position: \"fixed\"");
    expect(source).toContain("<span>Actions</span>");
    expect(source).toContain("Mark as unread");
    expect(source).toContain("Archive");
    expect(source).toContain("archiveConversation");
    expect(source).toContain("`archive:${conv.id}`");
    expect(source).toContain('toast.loading("Queueing archive...")');
    expect(source).toContain('toast.success("Archived", { id: toastId })');
    expect(source).toContain("Report spam");
    expect(source).toContain('window.confirm("Report this email as spam?")');
    expect(source).toContain('window.confirm("Move this email to Trash?")');
    expect(source).toContain('toast.loading("Reporting spam...")');
    expect(source).toContain('toast.loading("Moving to Trash...")');
    expect(source).toContain('toast.loading("Queuing reply...")');
    expect(source).toContain('const replyButtonLabel = sending');
    expect(source).toContain('"Queuing…"');
    expect(source).toContain('"Queued…"');
    expect(source).toContain("pollReplyJob");
    expect(source).toContain('"Idempotency-Key": crypto.randomUUID()');
    expect(source).toContain("Skip sender");
    expect(source).toContain("Future emails from");
    expect(source).toContain("Sender skipped");
    expect(source).toContain("conversation.responseMetric");
    expect(source).toContain("responseTimeBadgeDanger");
    expect(source).not.toContain("Monthly summary");
    expect(source).not.toContain("monthlySummaryGrid");
    expect(source).toContain("skipConversationSender");
    expect(source).toContain("`skip:${conv.id}`");
    expect(source).toContain("setConversations((items) => items.filter((item) => item.id !== conv.id))");
    expect(source).toContain("label.type === \"USER\"");
    expect(source).toContain("label.type === \"USER\" && label.mutable && label.state === \"ACTIVE\"");
    expect(source).toContain("const safeLabelIds = targetLabelIds.filter((id) => assignableLabelIds.has(id))");
    expect(source).toContain("labelIds: safeLabelIds");
    expect(source).toContain("setDraftLabelIds(rowLabels.map((label) => label.id).filter((id) => assignableLabelIds.has(id)))");
    expect(source).toContain("!label.name.startsWith(\"[Gmail]\")");
    expect(source).not.toContain("function LabelPickerTreeRow");
    expect(source).not.toContain("const labelTree = buildLabelTree(filteredUserLabels)");
    expect(source).not.toContain("rowMenuButton");
  });

  it("separates bulk checkbox selection from opening a conversation", () => {
    expect(source).toContain("const [bulkSelectedIds, setBulkSelectedIds] = useState<string[]>([])");
    expect(source).toContain("bulkSelected={bulkSelectedIds.includes(conversation.id)}");
    expect(source).toContain("onToggleBulk={() => toggleBulkConversation(conversation.id)}");
    expect(source).toContain("onClick={(event) => event.stopPropagation()}");
    expect(source).toContain("onChange={onToggleBulk}");
    expect(source).toContain("bulkToolbar");
    expect(source).not.toContain("selectedConversations.forEach(onArchive)");
    expect(source).toContain("selectedConversations.forEach(onReportSpam)");
    expect(source).toContain("selectedConversations.forEach(onDelete)");
    expect(source).toContain("Archive");
    expect(source).toContain("Delete");
    expect(source).toContain("applyBulkLabels");
    expect(source).toContain("[...new Set([...currentUserLabelIds, ...bulkLabelIds])]");
  });

  it("shows Gmail thread message counts on conversation rows", () => {
    expect(source).toContain("const messageCount = conversation.articleCount");
    expect(source).toContain("messageCount > 1");
    expect(source).toContain("style={messageCountInline}");
    expect(source).toContain("{messageCount}");
  });

  it("uses a compact Gmail-style row hierarchy", () => {
    expect(source).toContain("const rowSubjectLine: React.CSSProperties");
    expect(source).toContain("const rowSnippetInline: React.CSSProperties");
    expect(source).toContain("const messageCountInline: React.CSSProperties");
    expect(source).toContain('const statusLabel = conversation.status === "closed" ? "Closed" : null');
    expect(source).toContain('background: selected ? "#f6fbf4" : "#fff"');
    expect(source).toContain('minHeight: 52');
    expect(source).toContain("style={rowSubjectLine}");
    expect(source).toContain("style={messageCountInline}");
  });

  it("keeps Gmail thread rows on one horizontal line", () => {
    expect(source).toContain('const rowBody: React.CSSProperties = {\n  display: "grid"');
    expect(source).toContain('alignItems: "center"');
    expect(source).toContain('gridTemplateColumns: "minmax(170px, 220px) minmax(0, 1fr) minmax(0, max-content)"');
    expect(source).toContain('const rowMeta: React.CSSProperties = {\n  display: "flex"');
    expect(source).toContain('whiteSpace: "nowrap"');
    expect(source).toContain('const rowSide: React.CSSProperties = {\n  display: "flex"');
    expect(source).toContain("style={rowBody}");
  });

  it("keeps sender, subject, and labels in stable Gmail-style columns", () => {
    expect(source).toContain('gridTemplateColumns: "20px minmax(0, 1fr) minmax(176px, max-content)"');
    expect(source).toContain('gridTemplateColumns: "minmax(170px, 220px) minmax(0, 1fr) minmax(0, max-content)"');
    expect(source).toContain("style={rowTop}");
    expect(source).toContain("style={rowSubjectLine}");
    expect(source).toContain("style={rowMeta}");
  });

  it("hides non-action Gmail star and importance indicators", () => {
    expect(source).not.toContain("<Star");
    expect(source).not.toContain("<ChevronRight");
    expect(source).not.toContain("const gmailIndicator");
    expect(source).toContain('gridTemplateColumns: "20px minmax(0, 1fr) minmax(176px, max-content)"');
  });

  it("cleans invisible and encoded characters from inbox previews", () => {
    expect(source).toContain("decodeHtmlEntities");
    expect(source).toContain("decodeHtmlEntities(conversation.latestMessagePreview");
  });

  it("orders Gmail row metadata as labels, response, reply age, then time", () => {
    expect(source).toContain('import { formatThreadParticipants } from "@/lib/mailboxes/thread-participants";');
    expect(source).toContain("formatThreadParticipants({");
    expect(source).toContain('minHeight: 60');

    const rowStart = source.indexOf("function ConversationRow(");
    const rowEnd = source.indexOf("function ConversationDetail(");
    const rowSource = source.slice(rowStart, rowEnd);
    const responseIndex = rowSource.indexOf("{responseAge != null ?");
    const replyIndex = rowSource.indexOf("{conversation.replyState && !unread ?");
    const timeIndex = rowSource.indexOf("formatTime(conversation.updatedAt)");

    expect(responseIndex).toBeGreaterThan(-1);
    expect(replyIndex).toBeGreaterThan(responseIndex);
    expect(timeIndex).toBeGreaterThan(replyIndex);
  });

  it("shows a durable Replied badge while giving New visual precedence", () => {
    expect(source).toContain('kind: "REPLIED"');
    expect(source).toContain("conversation.replyState && !unread");
    expect(source).toContain("style={repliedBadge}");
    expect(source).toContain("Replied");
    expect(source).toContain("const repliedBadge: React.CSSProperties");
  });

  it("shows the Replied age as relative time and refreshes it periodically", () => {
    expect(source).toContain('import { formatRelativeTime } from "@/lib/mailboxes/relative-time";');
    expect(source).toContain("formatRelativeTime(conversation.replyState.repliedAt");
    expect(source).toContain("Replied ·");
    expect(source).toContain("setInterval(() => setRelativeTimeNow(Date.now()), 60_000)");
  });

  it("keeps Gmail acceptance visible when IMAP confirmation is unknown", () => {
    expect(source).toContain("toast.warning(confirmationWarning ?? GMAIL_CONFIRMATION_WARNING)");
    expect(source).toContain("GMAIL_CONFIRMATION_WARNING");
  });

  it("uses the shared calendar-style date picker only for custom metrics ranges", () => {
    expect(source).toContain("function DatePickerField");
    expect(source).toContain("buildCalendarDays");
    expect(source).toContain('{preset === "custom" ? (');
    expect(source).toContain("DatePickerField value={from}");
    expect(source).toContain("DatePickerField value={to}");
    expect(source).not.toContain('type="date"');
  });
});

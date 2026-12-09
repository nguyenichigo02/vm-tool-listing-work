import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("src/app/(authed)/mailboxes/MailboxesClient.tsx", "utf8");

describe("mailbox label UI source contract", () => {
  it("auto-selects the first active mailbox and scopes label requests to string app mailbox IDs", () => {
    expect(source).toContain("mailboxId: selectedMailbox.id");
    expect(source).toContain("if (!current) return activeMailboxes[0]");
    expect(source).toContain("selectedMailbox.email");
  });

  it("supports user label CRUD, filtering, pending states and replace-style conversation saves", () => {
    expect(source).toContain("renameLabel");
    expect(source).toContain("deleteLabel");
    expect(source).toContain("conversationCount");
    expect(source).toContain('label.state.startsWith("PENDING")');
    expect(source).toContain('qs.set("labelId", selectedLabelId)');
    expect(source).toContain("labelIds: safeLabelIds");
    expect(source).toContain('"Save labels"');
  });

  it("styles unread conversations distinctly from read rows", () => {
    expect(source).toContain("const unread = conversation.unread ?? false");
    expect(source).toContain('unread ? <span style={unreadDot} /> : null');
    expect(source).toContain("fontWeight: unread ? 900 : 600");
  });

  it("uses a popup action and label menu and lets the detail panel consume remaining width", () => {
    expect(source).toContain('gridTemplateColumns: "208px minmax(0, 1fr)"');
    expect(source).toContain("const [labelMenuOpen, setLabelMenuOpen] = useState(false)");
    expect(source).toContain("const visibleLabelChips = displayLabelChips.slice(0, 2)");
    expect(source).toContain("Mark as unread");
    expect(source).toContain("Report spam");
    expect(source).toContain("labelMenuTitle");
    expect(source).toContain("Search labels");
    expect(source).toContain("zIndex: 30");
  });

  it("exposes Archive in the detail action menu, detail top toolbar, hover actions, and bulk toolbar", () => {
    const detailStart = source.indexOf("function ConversationDetail(");
    const actionStart = source.indexOf('<div style={labelMenuList}>', detailStart);
    const actionEnd = source.indexOf('<div style={labelMenuDivider} />', actionStart);
    const bulkStart = source.indexOf("{bulkSelectedIds.length > 0 ?");
    const bulkEnd = source.indexOf("      <div style={conversationScroller}>", bulkStart);

    expect(source.slice(actionStart, actionEnd)).toContain("onArchive(conversation)");
    expect(source.slice(actionStart, actionEnd)).toContain(
      'pendingActionId === `archive:${conversation.id}` ? "Archiving..." : "Archive"',
    );
    expect(source.slice(bulkStart, bulkEnd)).toContain("Archive");
    expect(source).toContain('className="mailbox-row-hover-actions"');
    expect(source).toContain("resolveLabelColors");
    expect(source).toContain("GMAIL_LABEL_COLOR_PALETTE");
    expect(source).toContain('label="All Mail"');
    expect(source).toContain('label="Starred"');
  });

  it("supports Gmail-like row label assignment from the conversation list", () => {
    expect(source).toContain("openLabelMenuConversationId");
    expect(source).toContain("onContextMenu={(event) =>");
    expect(source).toContain("openLabelMenu");
    expect(source).toContain("rowLabelMenu");
    expect(source).toContain("Label as");
    expect(source).toContain("draftLabelIds");
    expect(source).toContain("onSaveLabels(draftLabelIds.filter((id) => assignableLabelIds.has(id)))");
    expect(source).toContain("menuPosition");
  });

  it("shows Gmail-like per-message details when an email is expanded", () => {
    expect(source).toContain('aria-label="Message details"');
    expect(source).toContain('detailsOpen ? "Hide details" : "Show details"');
    expect(source).toContain('["From", sender]');
    expect(source).toContain('["To", thread.to || "—"]');
    expect(source).toContain("formatThreadDate(thread.createdAt)");
    expect(source).toContain("!expanded ? <span style={threadInlineSummary}>{summary}</span> : null");
    expect(source).toContain('borderBottom: "1px solid #e5e7eb"');
    expect(source).toContain('boxShadow: "none"');
  });

  it("uses the real customer identity and collapses long thread history like Gmail", () => {
    expect(source).toContain(
      "const [middleThreadsExpanded, setMiddleThreadsExpanded] = useState(false)",
    );
    expect(source).toContain("extractQuotedEmailIdentity(thread.body, thread.contentType)");
    expect(source).toContain("conversationEmailIsMailbox");
    expect(source).toContain("customerName={customerFallbackName}");
    expect(source).toContain("visibleThreads.slice(1, -2)");
    expect(source).toContain("aria-label={`Show ${count} older messages`}");
    expect(source).toContain("isGenericCustomerIdentity");
  });

  it("preserves manual message expansion across detail refreshes", () => {
    expect(source).toContain(
      "const expansionInitializedConversationIdRef = useRef<string | null>(null)",
    );
    expect(source).toContain("getLatestVisibleThreadId(threads)");
    expect(source).toContain("preserveExpandedThreadIds(currentIds, threads)");
    expect(source).toContain("expansionInitializedConversationIdRef.current !== conversation.id");
  });

  it("preserves the conversation list while a reply detail is open", () => {
    expect(source).toContain("const conversationListRequestVersionRef = useRef(0)");
    expect(source).toContain("if (selectedConversationIdRef.current) return;");
    expect(source).toContain("hidden={readingConversation}");
    expect(source).toContain("style={hidden ? conversationListHidden : listPanel}");

    const pollStart = source.indexOf("const pollReplyJob = useCallback(");
    const pollEnd = source.indexOf("  useEffect(() =>", pollStart);
    const pollSource = source.slice(pollStart, pollEnd);
    expect(pollSource).not.toContain("void loadConversations()");
    expect(pollSource).not.toContain("void openConversation(selectedConv)");
  });
});

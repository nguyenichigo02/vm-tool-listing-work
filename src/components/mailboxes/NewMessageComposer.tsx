"use client";

import {
  ChevronDown,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Paperclip,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  composeAttachmentError,
  invalidComposeRecipient,
  parseComposeRecipients,
} from "@/lib/mailboxes/compose-message";
import type { ReplyComposerValue } from "@/lib/mailboxes/reply-content";
import { ReplyRichTextEditor } from "./ReplyRichTextEditor";

const EMPTY_MESSAGE: ReplyComposerValue = { html: "", text: "" };

interface MessageJobStatus {
  status: "QUEUED" | "SENDING" | "SENT" | "FAILED" | "UNKNOWN";
  confirmationStatus?: "PENDING" | "CONFIRMED" | "UNKNOWN";
  errorMessage?: string;
}

interface NewMessageComposerProps {
  open: boolean;
  storeId: string;
  mailbox: { id: string; email: string };
  onClose: () => void;
}

interface ValidatedRecipients {
  to: string[];
  cc: string[];
  bcc: string[];
}

function validateComposeDraft(input: {
  toInput: string;
  ccInput: string;
  bccInput: string;
  content: ReplyComposerValue;
  attachments: File[];
}): { recipients?: ValidatedRecipients; error?: string } {
  const recipients = {
    to: parseComposeRecipients(input.toInput),
    cc: parseComposeRecipients(input.ccInput),
    bcc: parseComposeRecipients(input.bccInput),
  };
  if (recipients.to.length === 0) return { error: "Add at least one recipient" };
  const invalidRecipient = invalidComposeRecipient([
    ...recipients.to,
    ...recipients.cc,
    ...recipients.bcc,
  ]);
  if (invalidRecipient) return { error: `Invalid email address: ${invalidRecipient}` };
  if (!input.content.text.trim()) return { error: "Write a message before sending" };
  const attachmentError = composeAttachmentError(input.attachments);
  return attachmentError ? { error: attachmentError } : { recipients };
}

function wait(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function responseJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({ error: "Unknown error" }));
  if (!response.ok) {
    throw new Error(
      typeof body === "object" && body && "error" in body
        ? String(body.error)
        : `HTTP ${response.status}`,
    );
  }
  return body as T;
}

export function NewMessageComposer({ open, storeId, mailbox, onClose }: NewMessageComposerProps) {
  const [toInput, setToInput] = useState("");
  const [ccInput, setCcInput] = useState("");
  const [bccInput, setBccInput] = useState("");
  const [ccVisible, setCcVisible] = useState(false);
  const [bccVisible, setBccVisible] = useState(false);
  const [subject, setSubject] = useState("");
  const [content, setContent] = useState<ReplyComposerValue>(EMPTY_MESSAGE);
  const [attachments, setAttachments] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const toInputRef = useRef<HTMLInputElement | null>(null);
  const recipientId = useId();

  const hasDraft = Boolean(
    toInput.trim() ||
      ccInput.trim() ||
      bccInput.trim() ||
      subject.trim() ||
      content.text.trim() ||
      attachments.length,
  );

  const reset = useCallback(() => {
    setToInput("");
    setCcInput("");
    setBccInput("");
    setCcVisible(false);
    setBccVisible(false);
    setSubject("");
    setContent(EMPTY_MESSAGE);
    setAttachments([]);
    setSending(false);
    setMinimized(false);
    setMaximized(false);
  }, []);

  const closeAndReset = useCallback(() => {
    reset();
    onClose();
  }, [onClose, reset]);

  const requestClose = useCallback(() => {
    if (sending) {
      setMinimized(true);
      return;
    }
    if (hasDraft && !window.confirm("Discard this draft?")) return;
    closeAndReset();
  }, [closeAndReset, hasDraft, sending]);

  useEffect(() => {
    if (!open || minimized) return;
    toInputRef.current?.focus();
  }, [minimized, open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (sending) setMinimized(true);
      else if (!hasDraft || window.confirm("Discard this draft?")) closeAndReset();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closeAndReset, hasDraft, open, sending]);

  const pollMessageJob = async (jobId: string) => {
    const query = new URLSearchParams({ storeId, mailboxId: mailbox.id });
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await wait(attempt === 0 ? 350 : attempt < 4 ? 700 : 1_500);
      const status = await responseJson<MessageJobStatus>(
        await fetch(`/api/mailbox-proxy/messages/${encodeURIComponent(jobId)}?${query}`, {
          cache: "no-store",
        }),
      );
      if (status.status === "FAILED") {
        throw new Error(status.errorMessage || "Unable to send message");
      }
      if (status.status === "UNKNOWN") {
        setSending(false);
        toast.warning(status.errorMessage || "Delivery is uncertain. Check Sent before retrying.");
        return;
      }
      if (status.status === "SENT" && status.confirmationStatus === "PENDING") {
        toast.success("Message sent");
        closeAndReset();
        return;
      }
      if (status.status === "SENT" && status.confirmationStatus === "UNKNOWN") {
        toast.warning(status.errorMessage || "Gmail accepted the message. Check Sent to confirm.");
        closeAndReset();
        return;
      }
      if (status.status === "SENT" && status.confirmationStatus === "CONFIRMED") {
        toast.success("Message sent");
        closeAndReset();
        return;
      }
    }
    setSending(false);
    toast.warning("Message is still being verified. Check Sent before retrying.");
  };

  const sendMessage = async () => {
    const validation = validateComposeDraft({
      toInput,
      ccInput,
      bccInput,
      content,
      attachments,
    });
    if (!validation.recipients) {
      toast.error(validation.error || "Check the message fields");
      return;
    }
    const { to, cc, bcc } = validation.recipients;
    if (!subject.trim() && !window.confirm("Send this message without a subject?")) return;

    setSending(true);
    const toastId = toast.loading("Queuing message...");
    const idempotencyKey = crypto.randomUUID();
    const form = new FormData();
    for (const recipient of to) form.append("to", recipient);
    for (const recipient of cc) form.append("cc", recipient);
    for (const recipient of bcc) form.append("bcc", recipient);
    form.set("subject", subject);
    form.set("text", content.text);
    if (content.html) form.set("html", content.html);
    for (const attachment of attachments) form.append("attachments", attachment);

    try {
      const query = new URLSearchParams({ storeId, mailboxId: mailbox.id });
      const result = await responseJson<{ jobId: string }>(
        await fetch(`/api/mailbox-proxy/messages?${query}`, {
          method: "POST",
          headers: { "Idempotency-Key": idempotencyKey },
          body: form,
        }),
      );
      toast.success("Message queued", { id: toastId });
      await pollMessageJob(result.jobId);
    } catch (error) {
      setSending(false);
      setMinimized(false);
      toast.error(error instanceof Error ? error.message : "Unable to send message", {
        id: toastId,
      });
    }
  };

  const addAttachments = (files: File[]) => {
    const next = [...attachments, ...files];
    const error = composeAttachmentError(next);
    if (error) {
      toast.error(error);
      return;
    }
    setAttachments(next);
  };

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <section
      className={`new-message-composer${minimized ? " new-message-composer--minimized" : ""}${maximized ? " new-message-composer--maximized" : ""}`}
      role="dialog"
      aria-modal="false"
      aria-label="New message"
    >
      <header className="new-message-composer__header">
        <button
          type="button"
          className="new-message-composer__title"
          onClick={() => setMinimized((value) => !value)}
          aria-expanded={!minimized}
        >
          New Message
          {sending ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : null}
        </button>
        <div className="new-message-composer__window-actions">
          <button
            type="button"
            onClick={() => setMinimized((value) => !value)}
            aria-label={minimized ? "Restore message" : "Minimize message"}
          >
            {minimized ? <ChevronDown size={16} /> : <Minimize2 size={14} />}
          </button>
          <button
            type="button"
            onClick={() => {
              setMinimized(false);
              setMaximized((value) => !value);
            }}
            aria-label={maximized ? "Restore message size" : "Maximize message"}
          >
            <Maximize2 size={14} />
          </button>
          <button type="button" onClick={requestClose} aria-label="Close new message">
            <X size={16} />
          </button>
        </div>
      </header>

      {!minimized ? (
        <>
          <div className="new-message-composer__fields">
            <div className="new-message-composer__field-row">
              <label htmlFor={`${recipientId}-to`}>To</label>
              <input
                ref={toInputRef}
                id={`${recipientId}-to`}
                type="text"
                inputMode="email"
                value={toInput}
                disabled={sending}
                onChange={(event) => setToInput(event.target.value)}
                aria-label="To recipients"
              />
              <div className="new-message-composer__recipient-actions">
                <button type="button" onClick={() => setCcVisible(true)}>
                  Cc
                </button>
                <button type="button" onClick={() => setBccVisible(true)}>
                  Bcc
                </button>
              </div>
            </div>
            {ccVisible ? (
              <div className="new-message-composer__field-row">
                <label htmlFor={`${recipientId}-cc`}>Cc</label>
                <input
                  id={`${recipientId}-cc`}
                  type="text"
                  inputMode="email"
                  value={ccInput}
                  disabled={sending}
                  onChange={(event) => setCcInput(event.target.value)}
                />
              </div>
            ) : null}
            {bccVisible ? (
              <div className="new-message-composer__field-row">
                <label htmlFor={`${recipientId}-bcc`}>Bcc</label>
                <input
                  id={`${recipientId}-bcc`}
                  type="text"
                  inputMode="email"
                  value={bccInput}
                  disabled={sending}
                  onChange={(event) => setBccInput(event.target.value)}
                />
              </div>
            ) : null}
            <div className="new-message-composer__subject-row">
              <input
                type="text"
                value={subject}
                disabled={sending}
                maxLength={998}
                placeholder="Subject"
                aria-label="Subject"
                onChange={(event) => setSubject(event.target.value)}
              />
            </div>
          </div>

          <div className="new-message-composer__body">
            <ReplyRichTextEditor
              value={content}
              onChange={setContent}
              disabled={sending}
              placeholder="Write a message..."
              ariaLabel="Message body"
              onPasteFiles={(files) => addAttachments(files)}
            />
          </div>

          {attachments.length > 0 ? (
            <div className="new-message-composer__attachments">
              {attachments.map((file, index) => (
                <span key={`${file.name}-${file.size}-${file.lastModified}-${index}`}>
                  <Paperclip size={13} aria-hidden="true" />
                  <span>{file.name}</span>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() =>
                      setAttachments((items) => items.filter((_, itemIndex) => itemIndex !== index))
                    }
                    aria-label={`Remove ${file.name}`}
                  >
                    <X size={13} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <footer className="new-message-composer__footer">
            <div className="new-message-composer__send-wrap">
              <button
                type="button"
                className="new-message-composer__send"
                disabled={sending}
                onClick={() => void sendMessage()}
              >
                {sending ? <LoaderCircle size={16} className="animate-spin" /> : <Send size={15} />}
                {sending ? "Sending..." : "Send"}
              </button>
            </div>
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addAttachments(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="new-message-composer__tool"
              disabled={sending}
              onClick={() => attachmentInputRef.current?.click()}
              aria-label="Attach files"
              title="Attach files"
            >
              <Paperclip size={17} />
            </button>
            <span className="new-message-composer__from">From {mailbox.email}</span>
            <button
              type="button"
              className="new-message-composer__trash"
              disabled={sending}
              onClick={requestClose}
              aria-label="Discard draft"
              title="Discard draft"
            >
              <Trash2 size={17} />
            </button>
          </footer>
        </>
      ) : null}

      <style>{`
        .new-message-composer {
          position: fixed;
          z-index: 120;
          right: 24px;
          bottom: 0;
          width: min(600px, calc(100vw - 48px));
          height: min(610px, calc(100vh - 72px));
          display: flex;
          flex-direction: column;
          overflow: hidden;
          border: 1px solid #d8dee8;
          border-bottom: 0;
          border-radius: 10px 10px 0 0;
          background: #fff;
          box-shadow: 0 14px 44px rgba(15, 23, 42, .24);
          color: #1f2937;
        }
        .new-message-composer--minimized {
          width: min(320px, calc(100vw - 32px));
          height: 44px;
        }
        .new-message-composer--maximized {
          inset: 24px 32px 0;
          width: auto;
          height: auto;
        }
        .new-message-composer__header {
          min-height: 44px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 0 10px 0 16px;
          background: var(--color-wise-light-mint);
          color: var(--color-wise-dark-green);
        }
        .new-message-composer__title,
        .new-message-composer__window-actions button,
        .new-message-composer__recipient-actions button,
        .new-message-composer__tool,
        .new-message-composer__trash {
          border: 0;
          background: transparent;
          color: inherit;
          cursor: pointer;
        }
        .new-message-composer__title {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 0;
          font-size: 14px;
          font-weight: 700;
        }
        .new-message-composer__window-actions {
          display: flex;
          align-items: center;
          gap: 2px;
        }
        .new-message-composer__window-actions button,
        .new-message-composer__tool,
        .new-message-composer__trash {
          width: 32px;
          height: 32px;
          display: grid;
          place-items: center;
          border-radius: 6px;
        }
        .new-message-composer__window-actions button:hover,
        .new-message-composer__tool:hover,
        .new-message-composer__trash:hover {
          background: rgba(22, 51, 0, .08);
        }
        .new-message-composer__fields {
          flex: 0 0 auto;
        }
        .new-message-composer__field-row,
        .new-message-composer__subject-row {
          min-height: 40px;
          display: flex;
          align-items: center;
          gap: 10px;
          margin: 0 16px;
          border-bottom: 1px solid #e5e7eb;
        }
        .new-message-composer__field-row label {
          width: 28px;
          flex: 0 0 auto;
          color: #4b5563;
          font-size: 14px;
        }
        .new-message-composer__field-row input,
        .new-message-composer__subject-row input {
          min-width: 0;
          flex: 1;
          border: 0;
          outline: 0;
          background: transparent;
          color: #111827;
          font: inherit;
          font-size: 14px;
        }
        .new-message-composer__subject-row input::placeholder {
          color: #6b7280;
        }
        .new-message-composer__recipient-actions {
          display: flex;
          flex: 0 0 auto;
        }
        .new-message-composer__recipient-actions button {
          padding: 4px 3px;
          color: #374151;
          font-size: 13px;
        }
        .new-message-composer__body {
          min-height: 0;
          flex: 1;
          padding: 0 16px;
          overflow: auto;
        }
        .new-message-composer__body .reply-rich-editor {
          min-height: 100%;
          display: flex;
          flex-direction: column;
          border: 0;
          border-radius: 0;
        }
        .new-message-composer__body .reply-rich-editor__field {
          min-height: 180px;
          flex: 1;
          order: 1;
          padding: 14px 0;
        }
        .new-message-composer__body .reply-rich-editor .tiptap {
          min-height: 180px;
        }
        .new-message-composer__body .reply-rich-editor__toolbar {
          order: 2;
          border: 0;
          border-top: 1px solid #e5e7eb;
          background: #fff;
          padding: 6px 0;
        }
        .new-message-composer__body .reply-rich-editor__tool:hover,
        .new-message-composer__body .reply-rich-editor__tool[data-active="true"] {
          background: var(--color-wise-light-mint);
          color: var(--color-wise-dark-green);
        }
        .new-message-composer__attachments {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          padding: 7px 16px;
          border-top: 1px solid #eef0f3;
        }
        .new-message-composer__attachments > span {
          max-width: 100%;
          height: 30px;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 0 6px 0 10px;
          border: 1px solid #dbe2ea;
          border-radius: 15px;
          background: #f8fafc;
          color: #374151;
          font-size: 12px;
        }
        .new-message-composer__attachments > span > span {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .new-message-composer__attachments button {
          width: 22px;
          height: 22px;
          display: grid;
          place-items: center;
          border: 0;
          border-radius: 50%;
          background: transparent;
          cursor: pointer;
        }
        .new-message-composer__footer {
          min-height: 54px;
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 7px 16px 10px;
        }
        .new-message-composer__send-wrap {
          border-radius: 18px;
          overflow: hidden;
          background: var(--color-wise-green);
        }
        .new-message-composer__send {
          min-width: 92px;
          height: 36px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          padding: 0 18px;
          border: 0;
          background: var(--color-wise-green);
          color: var(--color-wise-dark-green);
          font-size: 14px;
          font-weight: 700;
          cursor: pointer;
        }
        .new-message-composer__send:disabled,
        .new-message-composer button:disabled {
          cursor: not-allowed;
          opacity: .58;
        }
        .new-message-composer__tool,
        .new-message-composer__trash {
          color: #4b5563;
        }
        .new-message-composer__from {
          min-width: 0;
          margin-left: 4px;
          overflow: hidden;
          color: #667085;
          font-size: 11px;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .new-message-composer__trash {
          margin-left: auto;
        }
        @media (max-width: 700px) {
          .new-message-composer,
          .new-message-composer--maximized {
            inset: 8px 8px 0;
            width: auto;
            height: auto;
          }
          .new-message-composer--minimized {
            inset: auto 8px 0;
            width: calc(100vw - 16px);
            height: 44px;
          }
          .new-message-composer__body {
            padding: 0 10px;
          }
          .new-message-composer__field-row,
          .new-message-composer__subject-row {
            margin: 0 10px;
          }
          .new-message-composer__from {
            display: none;
          }
        }
      `}</style>
    </section>,
    document.body,
  );
}

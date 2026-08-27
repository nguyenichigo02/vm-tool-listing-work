import {
  markGmailImapCooldown,
  recordedGmailImapCooldown,
  recordGmailImapCooldown,
} from "./gmail-cooldown";
import { isGmailRateLimitError } from "./gmail-errors";
import { acquireMailboxImapLock } from "./imap-lock";

type GmailImapOperationOptions = {
  onLost?: () => void;
  acquireLock?: typeof acquireMailboxImapLock;
  recordCooldown?: typeof recordGmailImapCooldown;
};

export async function runGmailImapOperation<TResult>(
  mailboxId: string,
  operation: () => Promise<TResult>,
  options: GmailImapOperationOptions = {},
): Promise<TResult> {
  const acquireLock = options.acquireLock ?? acquireMailboxImapLock;
  const recordCooldown = options.recordCooldown ?? recordGmailImapCooldown;
  const lease = await acquireLock(mailboxId, { onLost: options.onLost });
  try {
    await lease.assertOwned();
    const result = await operation();
    await lease.assertOwned();
    return result;
  } catch (error) {
    if (isGmailRateLimitError(error) && !recordedGmailImapCooldown(error)) {
      try {
        const delayMs = await recordCooldown(mailboxId);
        markGmailImapCooldown(error, delayMs);
      } catch (cooldownError) {
        console.warn("[GmailImapOperation] cooldown_record_failed", {
          mailboxId,
          error: cooldownError instanceof Error ? cooldownError.message : String(cooldownError),
        });
      }
    }
    throw error;
  } finally {
    await lease.release().catch(() => undefined);
  }
}

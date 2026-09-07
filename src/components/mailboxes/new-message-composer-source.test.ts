import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("new message composer UI contract", () => {
  const composerSource = readFileSync("src/components/mailboxes/NewMessageComposer.tsx", "utf8");
  const mailboxesClientSource = readFileSync(
    "src/app/(authed)/mailboxes/MailboxesClient.tsx",
    "utf8",
  );

  it("closes after SMTP acceptance while mailbox confirmation continues in the background", () => {
    const pendingBranch = composerSource.slice(
      composerSource.indexOf('status.confirmationStatus === "PENDING"'),
      composerSource.indexOf('status.confirmationStatus === "UNKNOWN"'),
    );

    expect(pendingBranch).toContain('toast.success("Message sent")');
    expect(pendingBranch).toContain("closeAndReset()");
  });

  it("uses the Wise color tokens for the compose window", () => {
    expect(composerSource).toContain("background: var(--color-wise-light-mint)");
    expect(composerSource).toContain("background: var(--color-wise-green)");
    expect(composerSource).toContain("color: var(--color-wise-dark-green)");
    expect(composerSource).not.toContain("#0b57d0");
  });

  it("uses the Wise color tokens for both sidebar compose buttons", () => {
    const composeStyles = mailboxesClientSource.slice(
      mailboxesClientSource.indexOf("const railComposeIconButton"),
      mailboxesClientSource.indexOf("const railIconButtonActive"),
    );

    expect(composeStyles.match(/background: "var\(--color-wise-green\)"/g)).toHaveLength(2);
    expect(composeStyles.match(/color: "var\(--color-wise-dark-green\)"/g)).toHaveLength(2);
    expect(composeStyles).not.toContain("#c2e7ff");
  });
});

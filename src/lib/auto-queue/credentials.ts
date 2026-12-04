import { decrypt, encrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";

export interface ResolvedAutoQueueCredentials {
  larkAppId: string | null;
  larkAppSecret: string | null;
  trelloApiKey: string | null;
  trelloToken: string | null;
}

export interface AutoQueueCredentialsStatus {
  larkAppId: string | null;
  hasLarkAppSecret: boolean;
  hasTrelloApiKey: boolean;
  hasTrelloToken: boolean;
  isLarkConfigured: boolean;
  isTrelloConfigured: boolean;
  updatedAt: string | null;
}

export interface SaveAutoQueueCredentialsInput {
  larkAppId?: string;
  larkAppSecret?: string;
  trelloApiKey?: string;
  trelloToken?: string;
}

function safeDecrypt(bytes: Uint8Array | Buffer | null | undefined, label: string): string | null {
  if (!bytes || bytes.length === 0) return null;
  try {
    const val = decrypt(bytes).trim();
    return val || null;
  } catch {
    throw new Error(
      `Không giải mã được ${label} đã lưu. Vui lòng nhập lại key trong mục "Cấu hình Lark / Trello".`,
    );
  }
}

export async function resolveAutoQueueCredentials(
  tenantId: string,
): Promise<ResolvedAutoQueueCredentials> {
  const row = await prisma.autoQueueCredentials.findUnique({
    where: { tenantId },
  });

  const larkAppId = row?.larkAppId?.trim() || process.env.LARK_APP_ID?.trim() || null;
  const larkAppSecret =
    safeDecrypt(row?.larkAppSecretEnc, "Lark App Secret") ||
    process.env.LARK_APP_SECRET?.trim() ||
    null;
  const trelloApiKey =
    safeDecrypt(row?.trelloApiKeyEnc, "Trello API Key") ||
    process.env.TRELLO_API_KEY?.trim() ||
    null;
  const trelloToken =
    safeDecrypt(row?.trelloTokenEnc, "Trello Token") || process.env.TRELLO_TOKEN?.trim() || null;

  return {
    larkAppId,
    larkAppSecret,
    trelloApiKey,
    trelloToken,
  };
}

export async function getAutoQueueCredentialsStatus(
  tenantId: string,
): Promise<AutoQueueCredentialsStatus> {
  const row = await prisma.autoQueueCredentials.findUnique({
    where: { tenantId },
    select: {
      larkAppId: true,
      larkAppSecretEnc: true,
      trelloApiKeyEnc: true,
      trelloTokenEnc: true,
      updatedAt: true,
    },
  });

  const larkAppId = row?.larkAppId?.trim() || process.env.LARK_APP_ID?.trim() || null;
  const hasLarkAppSecret = Boolean(
    (row?.larkAppSecretEnc && row.larkAppSecretEnc.length > 0) ||
      process.env.LARK_APP_SECRET?.trim(),
  );
  const hasTrelloApiKey = Boolean(
    (row?.trelloApiKeyEnc && row.trelloApiKeyEnc.length > 0) || process.env.TRELLO_API_KEY?.trim(),
  );
  const hasTrelloToken = Boolean(
    (row?.trelloTokenEnc && row.trelloTokenEnc.length > 0) || process.env.TRELLO_TOKEN?.trim(),
  );

  return {
    larkAppId,
    hasLarkAppSecret,
    hasTrelloApiKey,
    hasTrelloToken,
    isLarkConfigured: Boolean(larkAppId && hasLarkAppSecret),
    isTrelloConfigured: Boolean(hasTrelloApiKey && hasTrelloToken),
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

export async function saveAutoQueueCredentials(
  tenantId: string,
  updatedBy: string,
  input: SaveAutoQueueCredentialsInput,
): Promise<AutoQueueCredentialsStatus> {
  const larkAppId = input.larkAppId?.trim();
  const larkAppSecret = input.larkAppSecret?.trim();
  const trelloApiKey = input.trelloApiKey?.trim();
  const trelloToken = input.trelloToken?.trim();

  let encryptionKeyId: string | undefined;
  let larkAppSecretEnc: Uint8Array<ArrayBuffer> | undefined;
  let trelloApiKeyEnc: Uint8Array<ArrayBuffer> | undefined;
  let trelloTokenEnc: Uint8Array<ArrayBuffer> | undefined;

  if (larkAppSecret) {
    const enc = encrypt(larkAppSecret);
    larkAppSecretEnc = enc.encrypted;
    encryptionKeyId = enc.keyId;
  }
  if (trelloApiKey) {
    const enc = encrypt(trelloApiKey);
    trelloApiKeyEnc = enc.encrypted;
    encryptionKeyId = enc.keyId;
  }
  if (trelloToken) {
    const enc = encrypt(trelloToken);
    trelloTokenEnc = enc.encrypted;
    encryptionKeyId = enc.keyId;
  }

  await prisma.autoQueueCredentials.upsert({
    where: { tenantId },
    create: {
      tenantId,
      larkAppId: larkAppId || null,
      larkAppSecretEnc: larkAppSecretEnc ?? null,
      trelloApiKeyEnc: trelloApiKeyEnc ?? null,
      trelloTokenEnc: trelloTokenEnc ?? null,
      encryptionKeyId: encryptionKeyId ?? null,
      updatedBy,
    },
    update: {
      ...(larkAppId ? { larkAppId } : {}),
      ...(larkAppSecretEnc ? { larkAppSecretEnc } : {}),
      ...(trelloApiKeyEnc ? { trelloApiKeyEnc } : {}),
      ...(trelloTokenEnc ? { trelloTokenEnc } : {}),
      ...(encryptionKeyId ? { encryptionKeyId } : {}),
      updatedBy,
    },
  });

  return getAutoQueueCredentialsStatus(tenantId);
}

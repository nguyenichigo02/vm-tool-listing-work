import { NextResponse } from "next/server";
import { z } from "zod";
import { encrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { getTenantSheetsContext } from "@/lib/fulfillment/bootstrap";
import { parseServiceAccountJson } from "@/lib/fulfillment/google-sheets";

const saveConfigSchema = z.object({
  serviceAccountJson: z.string().optional(),
  t17ApiKey: z.string().optional(),
  merchizeApiToken: z.string().optional(),
  merchizeApiUrl: z.string().max(300).trim().optional(),
  ckfSheetId: z.string().min(10).max(128).trim().optional(),
  customSheetId: z.string().min(10).max(128).trim().optional(),
  merchizeSheetId: z.string().min(10).max(128).trim().optional(),
  legacyFfmSheetId: z.string().min(10).max(128).trim().optional(),
  lookupMode: z.enum(["PASTE", "17TRACK"]).optional(),
  notifyCustomer: z.boolean().optional(),
  notifyIfDelivered: z.boolean().optional(),
  stuckDays: z.number().int().min(1).max(90).optional(),
});

export async function GET() {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const row = await prisma.ffmGoogleCredential.findUnique({
    where: { tenantId: auth.session.tenantId },
  });

  return NextResponse.json({
    configured: Boolean(row?.serviceAccountJsonEnc),
    serviceAccountEmail: row?.serviceAccountEmail ?? null,
    hasT17ApiKey: Boolean(row?.t17ApiKeyEnc),
    hasMerchizeApiToken: Boolean(row?.merchizeApiTokenEnc),
    merchizeApiUrl:
      row?.merchizeApiUrl ?? "https://bo-group-1-2.merchize.com/bo-api/order/external/orders/list",
    ckfSheetId: row?.ckfSheetId ?? "1CgAnBklxtmv8hjnvNOOabnsesl0RYabImTIRMBlsnpk",
    customSheetId: row?.customSheetId ?? "16SHSFu7XJHtT2L01h_TWFIjwhbhq5QyTEUTlOgyhiP0",
    merchizeSheetId: row?.merchizeSheetId ?? "13_mLWtiaUOvIXM30vx7qeUAjv226qzYKrvHf-mh1NMk",
    legacyFfmSheetId: row?.legacyFfmSheetId ?? "1gT-ANPNZvNiFMWTAUHwfj8vVjS93VPt0Yxzo4K6NxXc",
    lookupMode: row?.lookupMode ?? "PASTE",
    notifyCustomer: row?.notifyCustomer ?? true,
    notifyIfDelivered: row?.notifyIfDelivered ?? false,
    stuckDays: row?.stuckDays ?? 14,
  });
}

export async function PUT(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = saveConfigSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cấu hình không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  let saEmail: string | undefined;
  let saEnc: Uint8Array<ArrayBuffer> | undefined;
  let t17Enc: Uint8Array<ArrayBuffer> | undefined;
  let merchizeEnc: Uint8Array<ArrayBuffer> | undefined;
  let keyId: string | undefined;

  if (parsed.data.serviceAccountJson && parsed.data.serviceAccountJson.trim().length > 0) {
    try {
      const sa = parseServiceAccountJson(parsed.data.serviceAccountJson.trim());
      saEmail = sa.client_email;
      const enc = encrypt(parsed.data.serviceAccountJson.trim());
      saEnc = enc.encrypted;
      keyId = enc.keyId;
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Service Account JSON không hợp lệ." },
        { status: 400 },
      );
    }
  }

  if (parsed.data.t17ApiKey && parsed.data.t17ApiKey.trim().length > 0) {
    const enc = encrypt(parsed.data.t17ApiKey.trim());
    t17Enc = enc.encrypted;
    keyId = enc.keyId;
  }

  if (parsed.data.merchizeApiToken && parsed.data.merchizeApiToken.trim().length > 0) {
    const enc = encrypt(parsed.data.merchizeApiToken.trim());
    merchizeEnc = enc.encrypted;
    keyId = enc.keyId;
  }

  const saved = await prisma.ffmGoogleCredential.upsert({
    where: { tenantId: auth.session.tenantId },
    update: {
      ...(saEmail ? { serviceAccountEmail: saEmail } : {}),
      ...(saEnc ? { serviceAccountJsonEnc: saEnc } : {}),
      ...(t17Enc ? { t17ApiKeyEnc: t17Enc } : {}),
      ...(merchizeEnc ? { merchizeApiTokenEnc: merchizeEnc } : {}),
      ...(parsed.data.merchizeApiUrl !== undefined
        ? { merchizeApiUrl: parsed.data.merchizeApiUrl || null }
        : {}),
      ...(keyId ? { encryptionKeyId: keyId } : {}),
      ...(parsed.data.ckfSheetId ? { ckfSheetId: parsed.data.ckfSheetId } : {}),
      ...(parsed.data.customSheetId ? { customSheetId: parsed.data.customSheetId } : {}),
      ...(parsed.data.merchizeSheetId ? { merchizeSheetId: parsed.data.merchizeSheetId } : {}),
      ...(parsed.data.legacyFfmSheetId ? { legacyFfmSheetId: parsed.data.legacyFfmSheetId } : {}),
      ...(parsed.data.lookupMode ? { lookupMode: parsed.data.lookupMode } : {}),
      ...(parsed.data.notifyCustomer !== undefined
        ? { notifyCustomer: parsed.data.notifyCustomer }
        : {}),
      ...(parsed.data.notifyIfDelivered !== undefined
        ? { notifyIfDelivered: parsed.data.notifyIfDelivered }
        : {}),
      ...(parsed.data.stuckDays !== undefined ? { stuckDays: parsed.data.stuckDays } : {}),
      updatedBy: auth.session.userId,
    },
    create: {
      tenantId: auth.session.tenantId,
      serviceAccountEmail: saEmail ?? null,
      serviceAccountJsonEnc: saEnc ?? null,
      t17ApiKeyEnc: t17Enc ?? null,
      merchizeApiTokenEnc: merchizeEnc ?? null,
      merchizeApiUrl: parsed.data.merchizeApiUrl || null,
      encryptionKeyId: keyId ?? null,
      ckfSheetId: parsed.data.ckfSheetId ?? "1CgAnBklxtmv8hjnvNOOabnsesl0RYabImTIRMBlsnpk",
      customSheetId: parsed.data.customSheetId ?? "16SHSFu7XJHtT2L01h_TWFIjwhbhq5QyTEUTlOgyhiP0",
      merchizeSheetId:
        parsed.data.merchizeSheetId ?? "13_mLWtiaUOvIXM30vx7qeUAjv226qzYKrvHf-mh1NMk",
      legacyFfmSheetId:
        parsed.data.legacyFfmSheetId ?? "1gT-ANPNZvNiFMWTAUHwfj8vVjS93VPt0Yxzo4K6NxXc",
      lookupMode: parsed.data.lookupMode ?? "PASTE",
      notifyCustomer: parsed.data.notifyCustomer ?? true,
      notifyIfDelivered: parsed.data.notifyIfDelivered ?? false,
      stuckDays: parsed.data.stuckDays ?? 14,
      updatedBy: auth.session.userId,
    },
  });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.google_config.updated",
    resourceType: "tenant",
    resourceId: auth.session.tenantId,
    metadata: { serviceAccountEmail: saved.serviceAccountEmail, lookupMode: saved.lookupMode },
    request,
  });

  return NextResponse.json({
    ok: true,
    configured: Boolean(saved.serviceAccountJsonEnc),
    serviceAccountEmail: saved.serviceAccountEmail,
  });
}

/**
 * POST /api/fulfillment/google-config — Test Service Account access to CKF, Custom, Merchize, Legacy FFM sheets
 */
export async function POST() {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  try {
    const { client, cred } = await getTenantSheetsContext(auth.session.tenantId);
    const targets = [
      { key: "ckf", label: "Sheet CKF", id: cred.ckfSheetId },
      { key: "custom", label: "Sheet Custom (Designer)", id: cred.customSheetId },
      { key: "merchize", label: "Sheet FF Merchize", id: cred.merchizeSheetId },
      { key: "legacyFfm", label: "Sheet FFM 2026 (Legacy Import)", id: cred.legacyFfmSheetId },
    ];

    const results = await Promise.all(
      targets.map(async (t) => {
        try {
          const meta = await client.getSpreadsheetMeta(t.id);
          return {
            key: t.key,
            label: t.label,
            sheetId: t.id,
            ok: true,
            title: meta.title,
            tabCount: meta.sheets.length,
          };
        } catch (err) {
          return {
            key: t.key,
            label: t.label,
            sheetId: t.id,
            ok: false,
            error: err instanceof Error ? err.message : "Không thể kết nối",
          };
        }
      }),
    );

    return NextResponse.json({ ok: results.every((r) => r.ok), results });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Chưa cấu hình Google Service Account.",
      },
      { status: 400 },
    );
  }
}

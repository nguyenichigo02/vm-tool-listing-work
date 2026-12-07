import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { resolveAutoQueueCredentials } from "@/lib/auto-queue/credentials";
import {
  listLarkBitableTables,
  matchLarkTableForStore,
} from "@/lib/auto-queue/lark-trello";
import { getOrCreateAutoQueueConfig } from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";

const DEFAULT_LARK_WIKI_TOKEN = "Hxh1wAq8wisr75k7WuSjaRSQpwg";

const autoMapSchema = z.object({
  wikiToken: z.string().min(4).max(120).optional(),
  overwriteExisting: z.boolean().default(true),
});

async function resolveWikiTokenForTenant(tenantId: string, requested?: string | null) {
  if (requested?.trim()) return requested.trim();
  const cfg = await prisma.autoQueueConfig.findFirst({
    where: { tenantId, larkWikiToken: { not: null } },
    select: { larkWikiToken: true },
  });
  return cfg?.larkWikiToken?.trim() || DEFAULT_LARK_WIKI_TOKEN;
}

export async function GET(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const creds = await resolveAutoQueueCredentials(session.tenantId);
  if (!creds.larkAppId || !creds.larkAppSecret) {
    return NextResponse.json(
      { error: "Chưa cấu hình Lark App ID / App Secret." },
      { status: 400 },
    );
  }

  const { searchParams } = new URL(request.url);
  const wikiToken = await resolveWikiTokenForTenant(
    session.tenantId,
    searchParams.get("wikiToken"),
  );

  let tables;
  try {
    tables = await listLarkBitableTables({
      wikiToken,
      appId: creds.larkAppId,
      appSecret: creds.larkAppSecret,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không đọc được danh sách bảng Lark Base" },
      { status: 502 },
    );
  }

  const [stores, configs] = await Promise.all([
    prisma.store.findMany({
      where: { tenantId: session.tenantId, deletedAt: null },
      select: { id: true, name: true, shopifyDomain: true },
      orderBy: { name: "asc" },
    }),
    prisma.autoQueueConfig.findMany({
      where: { tenantId: session.tenantId },
      select: { storeId: true, larkTableId: true, larkWikiToken: true },
    }),
  ]);

  const configByStoreId = new Map(configs.map((c) => [c.storeId, c]));
  const tableById = new Map(tables.map((t) => [t.tableId, t]));

  return NextResponse.json({
    wikiToken,
    tables,
    stores: stores.map((store) => {
      const cfg = configByStoreId.get(store.id);
      const currentTableId = cfg?.larkTableId ?? null;
      const currentTable = currentTableId ? (tableById.get(currentTableId) ?? null) : null;
      const suggested = matchLarkTableForStore(store.name, tables);
      return {
        storeId: store.id,
        storeName: store.name,
        shopifyDomain: store.shopifyDomain,
        currentTableId,
        currentTableName: currentTable?.name ?? null,
        suggestedTableId: suggested?.tableId ?? null,
        suggestedTableName: suggested?.name ?? null,
      };
    }),
  });
}

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => ({}));
  const parsed = autoMapSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const creds = await resolveAutoQueueCredentials(session.tenantId);
  if (!creds.larkAppId || !creds.larkAppSecret) {
    return NextResponse.json(
      { error: "Chưa cấu hình Lark App ID / App Secret." },
      { status: 400 },
    );
  }

  const wikiToken = await resolveWikiTokenForTenant(session.tenantId, parsed.data.wikiToken);

  let tables;
  try {
    tables = await listLarkBitableTables({
      wikiToken,
      appId: creds.larkAppId,
      appSecret: creds.larkAppSecret,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không đọc được danh sách bảng Lark Base" },
      { status: 502 },
    );
  }

  const stores = await prisma.store.findMany({
    where: { tenantId: session.tenantId, deletedAt: null },
    select: { id: true, name: true, shopifyDomain: true },
    orderBy: { name: "asc" },
  });

  const mappings: Array<{
    storeId: string;
    storeName: string;
    shopifyDomain: string;
    previousTableId: string | null;
    newTableId: string | null;
    matchedTableName: string | null;
    status: "updated" | "unchanged" | "unmatched";
  }> = [];

  let updatedCount = 0;

  for (const store of stores) {
    const cfg = await getOrCreateAutoQueueConfig(session.tenantId, store.id);
    const matched = matchLarkTableForStore(store.name, tables);
    if (!matched) {
      mappings.push({
        storeId: store.id,
        storeName: store.name,
        shopifyDomain: store.shopifyDomain,
        previousTableId: cfg.larkTableId,
        newTableId: cfg.larkTableId,
        matchedTableName: null,
        status: "unmatched",
      });
      continue;
    }

    const shouldUpdate =
      (parsed.data.overwriteExisting || !cfg.larkTableId) &&
      (cfg.larkTableId !== matched.tableId || cfg.larkWikiToken !== wikiToken);

    if (shouldUpdate) {
      await prisma.autoQueueConfig.update({
        where: { id: cfg.id },
        data: {
          larkWikiToken: wikiToken,
          larkTableId: matched.tableId,
        },
      });
      updatedCount += 1;
      mappings.push({
        storeId: store.id,
        storeName: store.name,
        shopifyDomain: store.shopifyDomain,
        previousTableId: cfg.larkTableId,
        newTableId: matched.tableId,
        matchedTableName: matched.name,
        status: "updated",
      });
    } else {
      mappings.push({
        storeId: store.id,
        storeName: store.name,
        shopifyDomain: store.shopifyDomain,
        previousTableId: cfg.larkTableId,
        newTableId: cfg.larkTableId,
        matchedTableName: matched.name,
        status: "unchanged",
      });
    }
  }

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "auto_queue.lark_tables_auto_mapped",
    resourceType: "tenant",
    resourceId: session.tenantId,
    metadata: {
      wikiToken,
      tableCount: tables.length,
      updatedCount,
    },
    ...getRequestInfo(request),
  });

  return NextResponse.json({
    wikiToken,
    updatedCount,
    tables,
    mappings,
  });
}

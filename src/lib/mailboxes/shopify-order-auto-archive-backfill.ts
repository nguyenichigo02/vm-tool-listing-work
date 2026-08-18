import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";
import { normalizeShopifyStoreName } from "@/lib/shopify/store-name";
import { getDecryptedTokens } from "@/lib/stores/store-service";
import {
  enqueueShopifyOrderArchiveOperations,
  matchShopifyOrderSubject,
} from "./shopify-order-auto-archive";

const DEFAULT_LIMIT = 500;

export interface ShopifyOrderAutoArchiveBackfillOptions {
  storeId: string | null;
  mailboxId: string | null;
  all: boolean;
  apply: boolean;
  limit: number;
}

export interface ShopifyOrderAutoArchiveBackfillSummary {
  stores: number;
  mailboxes: number;
  examined: number;
  matched: number;
  queued: number;
  failed: number;
  dryRun: boolean;
}

export interface ShopifyOrderAutoArchiveBackfillTarget {
  storeId: string;
  shopifyDomain: string;
  mailboxIds: string[];
}

export interface ShopifyOrderAutoArchiveBackfillDeps {
  findTargets(
    options: ShopifyOrderAutoArchiveBackfillOptions,
  ): Promise<ShopifyOrderAutoArchiveBackfillTarget[]>;
  getShopifyStoreName(input: { storeId: string; shopifyDomain: string }): Promise<string>;
  persistShopifyStoreName(storeId: string, shopifyStoreName: string): Promise<void>;
  findInboxConversations(input: { mailboxId: string; limit: number }): Promise<
    Array<{
      id: string;
      subject: string | null;
      gmailThreadId: string;
      lastActivityAt: Date | null;
    }>
  >;
  enqueueArchives(input: {
    mailboxId: string;
    gmailThreadIds: Iterable<string>;
    trigger: "SHOPIFY_ORDER_BACKFILL";
  }): Promise<{ requested: number; queued: number; missing: number }>;
}

function requiredArgumentValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag}_requires_value`);
  return value;
}

function parsePositiveLimit(rawLimit: string): number {
  if (!/^\d+$/.test(rawLimit)) throw new Error("limit_must_be_positive_integer");
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("limit_must_be_positive_integer");
  return limit;
}

export function parseShopifyOrderAutoArchiveBackfillArgs(
  argv: readonly string[] = [],
): ShopifyOrderAutoArchiveBackfillOptions {
  let storeId: string | null = null;
  let mailboxId: string | null = null;
  let all = false;
  let apply = false;
  let limit = DEFAULT_LIMIT;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--store-id") {
      storeId = requiredArgumentValue(argv, index, "store_id");
      index += 1;
    } else if (argument === "--mailbox-id") {
      mailboxId = requiredArgumentValue(argv, index, "mailbox_id");
      index += 1;
    } else if (argument === "--all") {
      all = true;
    } else if (argument === "--apply") {
      apply = true;
    } else if (argument === "--limit") {
      limit = parsePositiveLimit(requiredArgumentValue(argv, index, "limit"));
      index += 1;
    } else {
      throw new Error(`unknown_argument:${argument}`);
    }
  }

  if ((storeId && mailboxId) || (all && (storeId || mailboxId))) {
    throw new Error("conflicting_scope");
  }
  if (apply && !all && !storeId && !mailboxId) {
    throw new Error("apply_requires_store_id_mailbox_id_or_all");
  }

  return { storeId, mailboxId, all, apply, limit };
}

function reportBackfillFailure(input: {
  storeId: string;
  mailboxId?: string;
  reason: string;
}): void {
  console.error(
    JSON.stringify({
      component: "ShopifyOrderAutoArchiveBackfill",
      event: "failed",
      ...input,
    }),
  );
}

function matchingThreadIds(
  conversations: Array<{ subject: string | null; gmailThreadId: string }>,
  shopifyStoreName: string,
): string[] {
  return [
    ...new Set(
      conversations
        .filter((conversation) => matchShopifyOrderSubject(conversation.subject, shopifyStoreName))
        .map((conversation) => conversation.gmailThreadId)
        .filter(Boolean),
    ),
  ];
}

export async function runShopifyOrderAutoArchiveBackfill(
  options: ShopifyOrderAutoArchiveBackfillOptions,
  deps: ShopifyOrderAutoArchiveBackfillDeps = prismaShopifyOrderAutoArchiveBackfillDeps,
): Promise<ShopifyOrderAutoArchiveBackfillSummary> {
  const targets = await deps.findTargets(options);
  const summary: ShopifyOrderAutoArchiveBackfillSummary = {
    stores: targets.length,
    mailboxes: targets.reduce((count, target) => count + target.mailboxIds.length, 0),
    examined: 0,
    matched: 0,
    queued: 0,
    failed: 0,
    dryRun: !options.apply,
  };

  for (const target of targets) {
    let shopifyStoreName: string;
    try {
      shopifyStoreName = normalizeShopifyStoreName(
        await deps.getShopifyStoreName({
          storeId: target.storeId,
          shopifyDomain: target.shopifyDomain,
        }),
      );
      if (options.apply) {
        await deps.persistShopifyStoreName(target.storeId, shopifyStoreName);
      }
    } catch {
      summary.failed += 1;
      reportBackfillFailure({
        storeId: target.storeId,
        reason: "shopify_store_name_refresh_failed",
      });
      continue;
    }

    for (const mailboxId of target.mailboxIds) {
      try {
        const conversations = await deps.findInboxConversations({
          mailboxId,
          limit: options.limit,
        });
        summary.examined += conversations.length;
        const gmailThreadIds = matchingThreadIds(conversations, shopifyStoreName);
        summary.matched += gmailThreadIds.length;
        if (options.apply && gmailThreadIds.length > 0) {
          const result = await deps.enqueueArchives({
            mailboxId,
            gmailThreadIds,
            trigger: "SHOPIFY_ORDER_BACKFILL",
          });
          summary.queued += result.queued;
        }
      } catch {
        summary.failed += 1;
        reportBackfillFailure({
          storeId: target.storeId,
          mailboxId,
          reason: "mailbox_backfill_failed",
        });
      }
    }
  }

  return summary;
}

export const prismaShopifyOrderAutoArchiveBackfillDeps: ShopifyOrderAutoArchiveBackfillDeps = {
  findTargets: async (options) => {
    const stores = await prisma.store.findMany({
      where: {
        status: "ACTIVE",
        deletedAt: null,
        shopifyShopId: { not: null },
        ...(options.storeId ? { id: options.storeId } : {}),
        ...(options.mailboxId
          ? { mailboxes: { some: { id: options.mailboxId, isActive: true } } }
          : {}),
      },
      select: {
        id: true,
        shopifyDomain: true,
        mailboxes: {
          where: {
            isActive: true,
            ...(options.mailboxId ? { id: options.mailboxId } : {}),
          },
          select: { id: true },
          orderBy: { id: "asc" },
        },
      },
      orderBy: { id: "asc" },
    });
    return stores.map((store) => ({
      storeId: store.id,
      shopifyDomain: store.shopifyDomain,
      mailboxIds: store.mailboxes.map((mailbox) => mailbox.id),
    }));
  },

  getShopifyStoreName: async ({ storeId, shopifyDomain }) => {
    const { shopifyToken } = await getDecryptedTokens(storeId);
    if (!shopifyToken) throw new Error("shopify_token_missing");
    const shop = await new ShopifyClient(shopifyDomain, shopifyToken).getShop();
    return normalizeShopifyStoreName(shop.name);
  },

  persistShopifyStoreName: (storeId, shopifyStoreName) =>
    prisma.store
      .update({
        where: { id: storeId },
        data: { shopifyStoreName },
      })
      .then(() => undefined),

  findInboxConversations: ({ mailboxId, limit }) =>
    prisma.mailboxConversation.findMany({
      where: {
        mailboxId,
        labels: { some: { label: { type: "INBOX", state: "ACTIVE" } } },
      },
      orderBy: { id: "asc" },
      take: limit,
      select: {
        id: true,
        subject: true,
        gmailThreadId: true,
        lastActivityAt: true,
      },
    }),

  enqueueArchives: (input) => enqueueShopifyOrderArchiveOperations(input),
};

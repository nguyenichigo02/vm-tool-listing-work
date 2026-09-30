/**
 * Auto-register Shopify webhooks for a store
 * Uses webhookSubscriptionCreate GraphQL mutation
 */

import type { ShopifyClient } from "@/lib/shopify/client";

const WEBHOOK_TOPICS = ["ORDERS_CREATE", "ORDERS_UPDATED"] as const;
// Next.js inlines `process.env.NEXT_PUBLIC_*` at build time, including constant-folded
// dynamic keys, and CI builds with a local URL. Passing the name through a function
// argument keeps this a real runtime read of the value set on the running server.
function readRuntimeEnv(name: string): string | undefined {
  return process.env[name];
}

/**
 * Public https origin Shopify should call back, or null when none is configured.
 */
export function resolveWebhookBaseUrl(fallbackOrigin?: string): string | null {
  for (const candidate of [readRuntimeEnv(["NEXT_PUBLIC", "APP_URL"].join("_")), fallbackOrigin]) {
    const origin = candidate?.trim().replace(/\/+$/, "");
    if (origin?.startsWith("https://")) return origin;
  }
  return null;
}

/**
 * Register order webhooks for a store
 * Idempotent — Shopify ignores duplicates
 */
export async function registerOrderWebhooks(
  shopifyClient: ShopifyClient,
  callbackBaseUrl: string,
): Promise<{ registered: string[]; errors: string[] }> {
  return registerWebhookTopics(
    shopifyClient,
    `${callbackBaseUrl}/api/webhooks/shopify/orders`,
    WEBHOOK_TOPICS,
  );
}

export async function registerProductCreateWebhook(
  shopifyClient: ShopifyClient,
  callbackBaseUrl: string,
): Promise<{ registered: string[]; errors: string[] }> {
  return registerWebhookTopics(shopifyClient, `${callbackBaseUrl}/api/webhooks/shopify/products`, [
    "PRODUCTS_CREATE",
  ]);
}

export async function registerWebhookTopics(
  shopifyClient: ShopifyClient,
  callbackUrl: string,
  topics: readonly string[],
): Promise<{ registered: string[]; errors: string[] }> {
  const registered: string[] = [];
  const errors: string[] = [];

  for (const topic of topics) {
    try {
      const result = await shopifyClient.graphql<{
        webhookSubscriptionCreate: {
          webhookSubscription: { id: string; topic: string } | null;
          userErrors: Array<{ field: string[]; message: string }>;
        };
      }>(
        `mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
            webhookSubscription {
              id
              topic
            }
            userErrors {
              field
              message
            }
          }
        }`,
        {
          topic,
          webhookSubscription: {
            uri: callbackUrl,
            format: "JSON",
          },
        },
      );

      const { webhookSubscription, userErrors } = result.webhookSubscriptionCreate;

      if (userErrors.length > 0) {
        // "has already been taken" = already registered = OK
        const alreadyTaken = userErrors.some((e) =>
          e.message.toLowerCase().includes("already been taken"),
        );
        if (alreadyTaken) {
          registered.push(topic);
        } else {
          errors.push(`${topic}: ${userErrors.map((e) => e.message).join(", ")}`);
        }
      } else if (webhookSubscription) {
        registered.push(topic);
      } else {
        errors.push(`${topic}: Shopify returned no webhook subscription`);
      }
    } catch (error) {
      errors.push(`${topic}: ${error instanceof Error ? error.message : "Unknown error"}`);
    }
  }

  return { registered, errors };
}

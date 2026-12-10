import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";

const SHOPIFY_API_VERSION = "2025-04";
const oauthTokenCache = new Map<string, { token: string; expiresAt: number }>();

/**
 * Resolve a ShopifyClient for an FfmStoreConfig:
 *  1) Linked Store + StoreCredentials (reuses existing OAuth token in DB)
 *  2) FfmStoreConfig static token (encrypted)
 *  3) FfmStoreConfig client_id + client_secret (Shopify OAuth client_credentials grant, same as Mã.gs)
 */
export async function getFfmShopifyClient(
  tenantId: string,
  storeCode: string,
): Promise<{ client: ShopifyClient; shopDomain: string; storeConfigId: string }> {
  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: { tenantId_code: { tenantId, code: storeCode.toUpperCase() } },
  });
  if (!cfg) {
    throw new Error(`Không tìm thấy cấu hình store "${storeCode}".`);
  }

  // 1) Try linked Store credentials first
  if (cfg.storeId) {
    const store = await prisma.store.findUnique({
      where: { id: cfg.storeId },
      include: { credentials: true },
    });
    if (store?.credentials?.shopifyTokenEncrypted) {
      const token = decrypt(store.credentials.shopifyTokenEncrypted);
      return {
        client: new ShopifyClient(store.shopifyDomain, token, SHOPIFY_API_VERSION),
        shopDomain: store.shopifyDomain,
        storeConfigId: cfg.id,
      };
    }
  }

  // Also try matching Store by shopifyDomain if storeId wasn't explicitly linked
  if (cfg.shopifyDomain) {
    const storeByDomain = await prisma.store.findFirst({
      where: { tenantId, shopifyDomain: cfg.shopifyDomain, deletedAt: null },
      include: { credentials: true },
    });
    if (storeByDomain?.credentials?.shopifyTokenEncrypted) {
      const token = decrypt(storeByDomain.credentials.shopifyTokenEncrypted);
      return {
        client: new ShopifyClient(storeByDomain.shopifyDomain, token, SHOPIFY_API_VERSION),
        shopDomain: storeByDomain.shopifyDomain,
        storeConfigId: cfg.id,
      };
    }
  }

  if (!cfg.shopifyDomain) {
    throw new Error(`Store ${cfg.code} chưa cấu hình Shopify domain.`);
  }

  // 2) Static token stored on FfmStoreConfig
  if (cfg.shopifyStaticTokenEnc) {
    const token = decrypt(cfg.shopifyStaticTokenEnc);
    return {
      client: new ShopifyClient(cfg.shopifyDomain, token, SHOPIFY_API_VERSION),
      shopDomain: cfg.shopifyDomain,
      storeConfigId: cfg.id,
    };
  }

  // 3) Client credentials grant (mirrors Mã.gs shopifyToken_)
  if (cfg.shopifyClientId && cfg.shopifyClientSecretEnc) {
    const cacheKey = `${tenantId}:${cfg.code}:${cfg.shopifyDomain}`;
    const cached = oauthTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return {
        client: new ShopifyClient(cfg.shopifyDomain, cached.token, SHOPIFY_API_VERSION),
        shopDomain: cfg.shopifyDomain,
        storeConfigId: cfg.id,
      };
    }

    const clientSecret = decrypt(cfg.shopifyClientSecretEnc);
    const resp = await fetch(`https://${cfg.shopifyDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: cfg.shopifyClientId,
        client_secret: clientSecret,
      }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Shopify OAuth (${cfg.code}) lỗi ${resp.status}: ${text}`);
    }
    const data = (await resp.json()) as { access_token: string; expires_in?: number };
    oauthTokenCache.set(cacheKey, {
      token: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    });
    return {
      client: new ShopifyClient(cfg.shopifyDomain, data.access_token, SHOPIFY_API_VERSION),
      shopDomain: cfg.shopifyDomain,
      storeConfigId: cfg.id,
    };
  }

  throw new Error(
    `Store ${cfg.code} (${cfg.shopifyDomain}) chưa kết nối Shopify token. Vui lòng kết nối ở mục Cửa hàng hoặc tab Cấu hình Fulfillment.`,
  );
}

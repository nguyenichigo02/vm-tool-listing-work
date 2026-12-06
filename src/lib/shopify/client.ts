/**
 * Shopify Admin GraphQL API Client
 */

import type { ShopInfo } from "./types";

const DEFAULT_SHOPIFY_API_VERSION = "2025-04";

export type ShopifyGraphqlThrottleStatus = {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
};

export type ShopifyGraphqlCost = {
  requestedQueryCost: number;
  actualQueryCost: number | null;
  throttleStatus: ShopifyGraphqlThrottleStatus;
};

export type ShopifyGraphqlResult<T> = {
  data: T;
  cost: ShopifyGraphqlCost | null;
};

type ShopifyGraphqlResponse<T> = {
  data?: T;
  errors?: Array<{
    message: string;
    extensions?: { code?: unknown };
  }>;
  extensions?: { cost?: unknown };
};

export class ShopifyClient {
  private domain: string;
  private accessToken: string;
  private graphqlUrl: string;

  constructor(
    domain: string,
    accessToken: string,
    apiVersion = DEFAULT_SHOPIFY_API_VERSION,
  ) {
    this.domain = domain;
    this.accessToken = accessToken;
    this.graphqlUrl = `https://${domain}/admin/api/${apiVersion}/graphql.json`;
  }

  getShopDomain(): string {
    return this.domain;
  }

  /**
   * Execute GraphQL query/mutation
   */
  async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const result = await this.graphqlWithMetadata<T>(query, variables);
    return result.data;
  }

  async graphqlWithMetadata<T>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<ShopifyGraphqlResult<T>> {
    const response = await fetch(this.graphqlUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": this.accessToken,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (response.status === 401 || response.status === 403) {
      throw new ShopifyAuthError("Token expired or access denied", response.status);
    }

    if (!response.ok) {
      const text = await response.text();
      throw new ShopifyApiError(`Shopify API error (${response.status}): ${text}`);
    }

    const json = (await response.json()) as ShopifyGraphqlResponse<T>;
    const cost = parseShopifyGraphqlCost(json.extensions?.cost);

    if (json.errors && json.errors.length > 0) {
      const code = json.errors.find(
        (error) => typeof error.extensions?.code === "string",
      )?.extensions?.code;
      throw new ShopifyApiError(
        json.errors.map((error) => error.message).join("; "),
        typeof code === "string" ? code : undefined,
        cost,
      );
    }

    if (!json.data) {
      throw new ShopifyApiError("No data in Shopify response", undefined, cost);
    }

    return { data: json.data, cost };
  }

  /**
   * Get shop info — used for connection test
   */
  async getShop(): Promise<ShopInfo> {
    const query = `
      query {
        shop {
          id
          name
          email
          myshopifyDomain
          plan {
            displayName
          }
          currencyCode
        }
      }
    `;

    const data = await this.graphql<{ shop: ShopInfo }>(query);
    return data.shop;
  }

  /**
   * Test connection — lightweight check
   */
  async testConnection(): Promise<{ ok: boolean; shopName?: string; error?: string }> {
    try {
      const shop = await this.getShop();
      return { ok: true, shopName: shop.name };
    } catch (error) {
      if (error instanceof ShopifyAuthError) {
        return { ok: false, error: "Token expired or invalid" };
      }
      return { ok: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }
}

// Error classes
export class ShopifyAuthError extends Error {
  constructor(message: string, public readonly status: 401 | 403) {
    super(message);
    this.name = "ShopifyAuthError";
  }
}

export class ShopifyApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly cost?: ShopifyGraphqlCost | null,
  ) {
    super(message);
    this.name = "ShopifyApiError";
  }
}

function parseShopifyGraphqlCost(value: unknown): ShopifyGraphqlCost | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cost = value as Record<string, unknown>;
  const throttleStatus = cost.throttleStatus;
  if (
    !throttleStatus ||
    typeof throttleStatus !== "object" ||
    Array.isArray(throttleStatus)
  ) {
    return null;
  }

  const status = throttleStatus as Record<string, unknown>;
  const requestedQueryCost = cost.requestedQueryCost;
  const actualQueryCost = cost.actualQueryCost;
  const maximumAvailable = status.maximumAvailable;
  const currentlyAvailable = status.currentlyAvailable;
  const restoreRate = status.restoreRate;

  if (
    !isFiniteNumber(requestedQueryCost) ||
    !(actualQueryCost === null || isFiniteNumber(actualQueryCost)) ||
    !isFiniteNumber(maximumAvailable) ||
    !isFiniteNumber(currentlyAvailable) ||
    !isFiniteNumber(restoreRate)
  ) {
    return null;
  }

  return {
    requestedQueryCost,
    actualQueryCost,
    throttleStatus: {
      maximumAvailable,
      currentlyAvailable,
      restoreRate,
    },
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

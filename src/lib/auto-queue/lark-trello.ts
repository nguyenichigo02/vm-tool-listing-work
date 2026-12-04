/**
 * Lark Bitable (Wiki) + Trello Card Attachment Connector for Auto Queue
 *
 * Maps directly to "Tracking Listing Mẫu SPF" columns:
 * - Idea Title
 * - Link Design (Trello card URL: https://trello.com/c/...)
 * - Design Status ("Done")
 * - Note
 * - Collection
 * - Listing Status ("Cần list" -> "Đã list")
 * - Store title name (optional color notes like "no Black")
 */

const LARK_API_BASE = "https://open.larksuite.com/open-apis";
const TRELLO_API_BASE = "https://api.trello.com/1";

export interface LarkPendingRow {
  recordId: string;
  ideaTitle: string;
  linkDesign: string | null;
  designStatus: string;
  note: string | null;
  collection: string | null;
  listingStatus: string;
  storeTitleNote: string | null;
}

export interface TrelloImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  url: string;
  buffer: Buffer;
}

export function extractLarkText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => extractLarkText(item))
      .filter(Boolean)
      .join(", ")
      .trim();
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.link === "string" && obj.link.trim()) return obj.link.trim();
    if (typeof obj.text === "string" && obj.text.trim()) return obj.text.trim();
    if (typeof obj.name === "string" && obj.name.trim()) return obj.name.trim();
  }
  return "";
}

export function parseTrelloShortLink(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = url.match(/trello\.com\/c\/([a-zA-Z0-9]+)/i);
  return match ? match[1] : null;
}

/**
 * Parse negative color instructions like "no Black" or "no Black, no Navy"
 * from Lark Note / Store title name columns.
 */
export function parseExcludedColorsFromNote(...notes: Array<string | null | undefined>): string[] {
  const combined = notes.filter(Boolean).join(" ; ");
  if (!combined) return [];
  const excluded: string[] = [];
  const regex = /\bno\s+([a-zA-Z][a-zA-Z\s]{1,24}?)(?=[,;.|/]|$)/gi;
  for (const match of combined.matchAll(regex)) {
    const color = match[1]?.trim().toLowerCase();
    if (color) excluded.push(color);
  }
  return [...new Set(excluded)];
}

export async function getLarkTenantAccessToken(appId: string, appSecret: string): Promise<string> {
  const res = await fetch(`${LARK_API_BASE}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const json = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
  if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`Lark auth failed: ${json.msg || res.status}`);
  }
  return json.tenant_access_token;
}

export async function resolveLarkWikiBitableToken(
  wikiToken: string,
  accessToken: string,
): Promise<string> {
  const res = await fetch(
    `${LARK_API_BASE}/wiki/v2/spaces/get_node?token=${encodeURIComponent(wikiToken)}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  const json = (await res.json()) as {
    code?: number;
    msg?: string;
    data?: { node?: { obj_token?: string; obj_type?: string } };
  };
  if (!res.ok || json.code !== 0 || !json.data?.node?.obj_token) {
    throw new Error(`Lark wiki resolve failed: ${json.msg || res.status}`);
  }
  return json.data.node.obj_token;
}

export async function fetchLarkPendingRows(params: {
  wikiToken: string;
  tableId: string;
  appId: string;
  appSecret: string;
  limit?: number;
}): Promise<LarkPendingRow[]> {
  const accessToken = await getLarkTenantAccessToken(params.appId, params.appSecret);
  const appToken = await resolveLarkWikiBitableToken(params.wikiToken, accessToken);
  const maxMatches = Math.min(100, Math.max(1, params.limit ?? 50));
  const pending: LarkPendingRow[] = [];

  let pageToken: string | undefined;
  let pagesFetched = 0;
  const MAX_PAGES = 25; // up to 12,500 rows at 500/page

  while (pagesFetched < MAX_PAGES && pending.length < maxMatches) {
    pagesFetched += 1;
    const qs = new URLSearchParams({ page_size: "500" });
    if (pageToken) qs.set("page_token", pageToken);

    const res = await fetch(
      `${LARK_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(params.tableId)}/records?${qs.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: {
        has_more?: boolean;
        page_token?: string;
        items?: Array<{ record_id: string; fields: Record<string, unknown> }>;
      };
    };
    if (!res.ok || json.code !== 0) {
      throw new Error(`Lark bitable read failed: ${json.msg || res.status}`);
    }

    const items = json.data?.items ?? [];
    for (const item of items) {
      const f = item.fields || {};
      const ideaTitle = extractLarkText(f["Idea Title"]);
      const linkDesign = extractLarkText(f["Link Design"]) || null;
      const designStatus = extractLarkText(f["Design Status"]);
      const listingStatus = extractLarkText(f["Listing Status"]);
      const note = extractLarkText(f["Note"]) || null;
      const collection = extractLarkText(f["Collection"]) || null;

      // Match optional "Store title name..." column by prefix
      const storeTitleKey = Object.keys(f).find((k) => k.toLowerCase().startsWith("store title"));
      const storeTitleNote = storeTitleKey ? extractLarkText(f[storeTitleKey]) || null : null;

      const isDesignDone = designStatus.toLowerCase() === "done";
      const needsListing = listingStatus.toLowerCase() === "cần list";

      if (ideaTitle && isDesignDone && needsListing) {
        pending.push({
          recordId: item.record_id,
          ideaTitle,
          linkDesign,
          designStatus,
          note,
          collection,
          listingStatus,
          storeTitleNote,
        });
        if (pending.length >= maxMatches) break;
      }
    }

    if (!json.data?.has_more || !json.data?.page_token) break;
    pageToken = json.data.page_token;
  }

  return pending;
}

export async function markLarkRecordListed(params: {
  wikiToken: string;
  tableId: string;
  recordId: string;
  appId: string;
  appSecret: string;
}): Promise<void> {
  const accessToken = await getLarkTenantAccessToken(params.appId, params.appSecret);
  const appToken = await resolveLarkWikiBitableToken(params.wikiToken, accessToken);

  const res = await fetch(
    `${LARK_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(params.tableId)}/records/${encodeURIComponent(params.recordId)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          "Listing Status": "Đã list",
        },
      }),
    },
  );
  const json = (await res.json()) as { code?: number; msg?: string };
  if (!res.ok || json.code !== 0) {
    throw new Error(`Lark update record failed: ${json.msg || res.status}`);
  }
}

export async function fetchTrelloCardImageAttachments(params: {
  shortLink: string;
  apiKey: string;
  token: string;
}): Promise<TrelloImageAttachment[]> {
  const authHeader = `OAuth oauth_consumer_key="${params.apiKey}", oauth_token="${params.token}"`;
  const res = await fetch(
    `${TRELLO_API_BASE}/cards/${encodeURIComponent(params.shortLink)}/attachments?fields=id,name,mimeType,url`,
    {
      headers: { Authorization: authHeader },
    },
  );
  if (!res.ok) {
    throw new Error(`Trello attachments fetch failed (${res.status}) for card ${params.shortLink}`);
  }

  const attachments = (await res.json()) as Array<{
    id: string;
    name: string;
    mimeType?: string;
    url: string;
  }>;

  const imageAtts = attachments.filter((att) => {
    const mime = (att.mimeType || "").toLowerCase();
    const lowerName = (att.name || "").toLowerCase();
    return (
      mime === "image/png" ||
      mime === "image/jpeg" ||
      lowerName.endsWith(".png") ||
      lowerName.endsWith(".jpg") ||
      lowerName.endsWith(".jpeg")
    );
  });

  const downloaded: TrelloImageAttachment[] = [];
  for (const att of imageAtts.slice(0, 2)) {
    const dlRes = await fetch(att.url, {
      headers: { Authorization: authHeader },
    });
    if (!dlRes.ok) continue;
    const arrayBuf = await dlRes.arrayBuffer();
    downloaded.push({
      id: att.id,
      name: att.name,
      mimeType: att.mimeType || (att.name.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg"),
      url: att.url,
      buffer: Buffer.from(arrayBuf),
    });
  }

  return downloaded;
}

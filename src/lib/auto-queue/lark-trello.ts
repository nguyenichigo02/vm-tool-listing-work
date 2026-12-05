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

import sharp from "sharp";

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
  /** True when the file name marks it as the dark-shirt version (ver_toi / dark / tối). */
  isDark: boolean;
}

/**
 * Collections that are NOT 2D T-shirts (all-over-print blouses, totes...) and are
 * currently listed manually — Auto Queue skips them.
 */
const NON_TSHIRT_COLLECTION_PATTERN = /all\s*-?\s*over|\baop\b|blouse|tote/i;

export function isNonTshirtCollection(collection: string | null | undefined): boolean {
  if (!collection) return false;
  return NON_TSHIRT_COLLECTION_PATTERN.test(collection);
}

/** Product title = Idea Title + " T-shirt" (no duplicate suffix). */
export function buildTshirtTitle(ideaTitle: string): string {
  const base = ideaTitle.trim().replace(/\s+/g, " ");
  if (/\bt-?shirt$/i.test(base)) return base;
  return `${base} T-shirt`;
}

export function isDarkVariantFileName(name: string): boolean {
  return /ver[\s_-]*t[oố]i|\bdark\b|\bt[oố]i\b/i.test(name);
}

function normalizeForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-z0-9]+/g, "");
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

      // Focus on 2D T-shirts: skip all-over blouses, totes... (listed manually for now)
      if (ideaTitle && isDesignDone && needsListing && !isNonTshirtCollection(collection)) {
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
  ideaTitle?: string;
}): Promise<TrelloImageAttachment[]> {
  const authHeader = `OAuth oauth_consumer_key="${params.apiKey}", oauth_token="${params.token}"`;
  const res = await fetch(
    `${TRELLO_API_BASE}/cards/${encodeURIComponent(params.shortLink)}/attachments?fields=id,name,mimeType,url,date`,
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
    date?: string;
  }>;

  // Only PNG files can carry a transparent background (print-ready artwork).
  const pngAtts = attachments.filter((att) => {
    const mime = (att.mimeType || "").toLowerCase();
    const lowerName = (att.name || "").toLowerCase();
    return mime === "image/png" || lowerName.endsWith(".png");
  });

  // Prefer files named like the idea title, then the newest upload.
  const titleKey = params.ideaTitle ? normalizeForMatch(params.ideaTitle) : "";
  const scored = pngAtts
    .map((att) => {
      const nameKey = normalizeForMatch(att.name || "");
      const titleMatch = Boolean(titleKey && nameKey && (nameKey.includes(titleKey) || titleKey.includes(nameKey)));
      return { att, titleMatch, time: att.date ? Date.parse(att.date) || 0 : 0 };
    })
    .sort((a, b) => {
      if (a.titleMatch !== b.titleMatch) return a.titleMatch ? -1 : 1;
      return b.time - a.time;
    });

  const transparent: TrelloImageAttachment[] = [];
  for (const { att } of scored.slice(0, 8)) {
    const dlRes = await fetch(att.url, {
      headers: { Authorization: authHeader },
    });
    if (!dlRes.ok) continue;
    const buffer = Buffer.from(await dlRes.arrayBuffer());

    // Skip screenshots / mockup previews that have a solid background.
    let hasTransparency = false;
    try {
      const stats = await sharp(buffer, { limitInputPixels: false }).stats();
      hasTransparency = !stats.isOpaque;
    } catch {
      hasTransparency = false;
    }
    if (!hasTransparency) continue;

    transparent.push({
      id: att.id,
      name: att.name,
      mimeType: "image/png",
      url: att.url,
      buffer,
      isDark: isDarkVariantFileName(att.name || ""),
    });

    // One light + one dark version is all we need.
    const hasLight = transparent.some((t) => !t.isDark);
    const hasDark = transparent.some((t) => t.isDark);
    if (hasLight && hasDark) break;
  }

  // Primary (light / single) artwork first, dark version second.
  transparent.sort((a, b) => Number(a.isDark) - Number(b.isDark));
  return transparent;
}

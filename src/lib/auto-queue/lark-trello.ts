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
import { extractGoogleDriveRefs, fetchGoogleDriveTransparentPngs } from "./google-drive";

const LARK_API_BASE = "https://open.larksuite.com/open-apis";
const TRELLO_API_BASE = "https://api.trello.com/1";

export interface LarkPendingRow {
  recordId: string;
  ideaTitle: string;
  /** False when Store Title Name / Idea Title is blank (so sync falls back to PNG filename). */
  hasExplicitTitle: boolean;
  linkDesign: string | null;
  designStatus: string;
  note: string | null;
  collection: string | null;
  listingStatus: string;
  storeTitleNote: string | null;
  /** Raw text from dedicated AI/Flow column if present (e.g. "AI", "Mẫu AI", "Standard"). */
  designFlowTag: string | null;
  /** True when the row is explicitly flagged as an AI design via column or note. */
  isAiDesign: boolean;
}

export interface LarkBitableTable {
  tableId: string;
  name: string;
  revision: number;
}

export interface TrelloImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  url: string;
  buffer: Buffer;
  width?: number;
  height?: number;
  /** True when the file name marks it as the dark-shirt version (ver_toi / dark / tối). */
  isDark: boolean;
  source?: "trello" | "drive";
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
  const normalized = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return /ver[\s_-]*toi|\bdark\b|\btoi\b/i.test(normalized);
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
    signal: AbortSignal.timeout(25_000),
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
      signal: AbortSignal.timeout(25_000),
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

function findLarkFieldKey(
  fields: Record<string, unknown>,
  candidates: string[],
): string | undefined {
  const keys = Object.keys(fields);
  for (const cand of candidates) {
    const target = cand.toLowerCase();
    const hit = keys.find((k) => k.trim().toLowerCase() === target);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function getLarkFieldText(fields: Record<string, unknown>, candidates: string[]): string {
  const key = findLarkFieldKey(fields, candidates);
  return key ? extractLarkText(fields[key]) : "";
}

const AI_FLOW_COLUMN_CANDIDATES = [
  "track ai des",
  "track ai design",
  "track ai",
  "design flow",
  "flow",
  "design type",
  "loại design",
  "loai design",
  "loại mẫu",
  "loai mau",
  "mẫu ai",
  "mau ai",
  "ai design",
  "ai",
  "nguồn design",
  "nguon design",
  "source",
  "type",
  "phân loại",
  "phan loai",
];

const AI_MARKER_RE =
  /(?:^|\b)(?:ai(?:[\s_-]*(?:design|gen|upscale|scale|flow))?|m[aẫ]u[\s_-]*ai|need[\s_-]*upscale|1000x1200)(?:\b|$)/i;

function detectLarkAiFlow(
  fields: Record<string, unknown>,
  note: string | null,
  storeTitleNote: string | null,
): { designFlowTag: string | null; isAiDesign: boolean } {
  const flowKey = findLarkFieldKey(fields, AI_FLOW_COLUMN_CANDIDATES);
  let designFlowTag: string | null = null;
  let isAiFromCol = false;

  if (flowKey) {
    const raw = fields[flowKey];
    if (typeof raw === "boolean") {
      if (raw) {
        designFlowTag = "AI";
        isAiFromCol = true;
      }
    } else {
      const text = extractLarkText(raw);
      if (text) {
        designFlowTag = text;
        if (
          AI_MARKER_RE.test(text) ||
          /^(?:yes|true|có|co|x|1)$/i.test(text.trim())
        ) {
          isAiFromCol = true;
        }
      }
    }
  }

  const isAiFromNote = Boolean(
    (note && AI_MARKER_RE.test(note)) || (storeTitleNote && AI_MARKER_RE.test(storeTitleNote)),
  );

  return {
    designFlowTag,
    isAiDesign: isAiFromCol || isAiFromNote,
  };
}

/**
 * Parse a single Lark Bitable record into a pending Auto Queue row.
 * Supports both legacy Tracking tables (`Idea Title` + `Design Status = Done` + `Note`)
 * and per-store `* Listing` tables (`Store Title Name` + `NOTE` + `Link Design`, no `Design Status`).
 * Also detects AI Design rows via a dedicated column (e.g. `Mẫu AI`, `Loại Design`, `Design Flow`, `AI`)
 * or Note, and allows empty titles when `Link Design` is provided (falling back to PNG filename).
 */
export function parseLarkPendingRow(
  recordId: string,
  fields: Record<string, unknown>,
  options?: { requireDesignStatus?: boolean },
): LarkPendingRow | null {
  const f = fields || {};
  const explicitIdeaTitle = getLarkFieldText(f, ["idea title", "product title", "title"]);
  const storeTitleKey = Object.keys(f).find((k) => k.trim().toLowerCase().startsWith("store title"));
  const storeTitleVal = storeTitleKey ? extractLarkText(f[storeTitleKey]) : "";
  const ideaCodeVal = getLarkFieldText(f, ["idea"]);

  const hasExplicitTitle = Boolean(explicitIdeaTitle || storeTitleVal);
  const ideaTitle = explicitIdeaTitle || storeTitleVal || ideaCodeVal;
  const storeTitleNote = explicitIdeaTitle && storeTitleVal ? storeTitleVal : null;

  const linkDesign =
    getLarkFieldText(f, ["link design", "design link", "link trello", "trello"]) || null;
  const designStatusKey = findLarkFieldKey(f, ["design status"]);
  const designStatus = designStatusKey ? extractLarkText(f[designStatusKey]) : "";
  const listingStatus = getLarkFieldText(f, ["listing status", "status"]);
  const note = getLarkFieldText(f, ["note", "notes", "ghi chú"]) || null;
  const collection = getLarkFieldText(f, ["collection", "collections"]) || null;
  const { designFlowTag, isAiDesign } = detectLarkAiFlow(f, note, storeTitleNote);

  const mustCheckDesignStatus =
    options?.requireDesignStatus !== undefined
      ? options.requireDesignStatus
      : Boolean(designStatusKey);
  const trimmedDesignStatus = designStatus.trim().toLowerCase();
  const isDesignDone = mustCheckDesignStatus
    ? trimmedDesignStatus === "done" || (!trimmedDesignStatus && Boolean(linkDesign))
    : Boolean(linkDesign);
  const needsListing = listingStatus.normalize("NFC").trim().toLowerCase() === "cần list";

  // Allow rows without explicit title when Link Design exists (filename will be used as title)
  if ((!ideaTitle && !linkDesign) || !isDesignDone || !needsListing || isNonTshirtCollection(collection)) {
    return null;
  }

  return {
    recordId,
    ideaTitle: ideaTitle || recordId,
    hasExplicitTitle,
    linkDesign,
    designStatus,
    note,
    collection,
    listingStatus,
    storeTitleNote,
    designFlowTag,
    isAiDesign,
  };
}

/**
 * Derive uppercase initials from a store name, handling both spaces and CamelCase.
 * Examples: "GardenisTee" -> "GT", "BirderyTees" -> "BT", "Nine Lives Left" -> "NLL".
 */
export function deriveStoreInitials(storeName: string): string {
  const words = storeName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length <= 1) return "";
  return words.map((w) => w[0]!.toUpperCase()).join("");
}

/**
 * Match a store name to its corresponding Lark Bitable `* Listing` table.
 * Never matches `Tracking *` tables.
 */
export function matchLarkTableForStore(
  storeName: string,
  tables: LarkBitableTable[],
): LarkBitableTable | null {
  const cleanStore = storeName.trim().toLowerCase();
  const initials = deriveStoreInitials(storeName).toLowerCase();
  const nonTracking = tables.filter((t) => !/\btracking\b/i.test(t.name));

  // Priority 1: exact "<INITIALS> Listing" (e.g. "NLL Listing", "GT Listing", "TM Listing")
  if (initials.length >= 2) {
    const exactInitials = nonTracking.find(
      (t) => t.name.trim().toLowerCase() === `${initials} listing`,
    );
    if (exactInitials) return exactInitials;
  }

  // Priority 2: exact "<StoreName> Listing" or "<StoreName>"
  const exactStore = nonTracking.find((t) => {
    const lower = t.name.trim().toLowerCase();
    return lower === `${cleanStore} listing` || lower === cleanStore;
  });
  if (exactStore) return exactStore;

  // Priority 3: contains "<INITIALS>" as whole word AND "listing"
  if (initials.length >= 2) {
    const wordRe = new RegExp(`\\b${initials}\\b`, "i");
    const fuzzy = nonTracking.find((t) => wordRe.test(t.name) && /\blisting\b/i.test(t.name));
    if (fuzzy) return fuzzy;
  }

  return null;
}

export async function listLarkBitableTables(params: {
  wikiToken: string;
  appId: string;
  appSecret: string;
}): Promise<LarkBitableTable[]> {
  const accessToken = await getLarkTenantAccessToken(params.appId, params.appSecret);
  const appToken = await resolveLarkWikiBitableToken(params.wikiToken, accessToken);
  const tables: LarkBitableTable[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ page_size: "100" });
    if (pageToken) qs.set("page_token", pageToken);

    const res = await fetch(
      `${LARK_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?${qs.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(25_000),
      },
    );
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: {
        has_more?: boolean;
        page_token?: string;
        items?: Array<{ table_id: string; name: string; revision?: number }>;
      };
    };
    if (!res.ok || json.code !== 0) {
      throw new Error(`Lark list tables failed: ${json.msg || res.status}`);
    }

    for (const item of json.data?.items ?? []) {
      if (item.table_id && item.name) {
        tables.push({
          tableId: item.table_id,
          name: item.name,
          revision: item.revision ?? 0,
        });
      }
    }

    if (!json.data?.has_more || !json.data?.page_token) break;
    pageToken = json.data.page_token;
  }

  return tables;
}

async function detectTableHasDesignStatusField(
  appToken: string,
  tableId: string,
  accessToken: string,
): Promise<boolean | undefined> {
  try {
    const res = await fetch(
      `${LARK_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields?page_size=100`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    const json = (await res.json()) as {
      code?: number;
      data?: { items?: Array<{ field_name?: string }> };
    };
    if (!res.ok || json.code !== 0 || !Array.isArray(json.data?.items)) {
      return undefined;
    }
    return json.data.items.some(
      (field) => (field.field_name ?? "").trim().toLowerCase() === "design status",
    );
  } catch {
    return undefined;
  }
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
  const requireDesignStatus = await detectTableHasDesignStatusField(
    appToken,
    params.tableId,
    accessToken,
  );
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
        signal: AbortSignal.timeout(25_000),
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
      const row = parseLarkPendingRow(item.record_id, item.fields || {}, {
        requireDesignStatus,
      });
      if (row) {
        pending.push(row);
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
      signal: AbortSignal.timeout(25_000),
    },
  );
  const json = (await res.json()) as { code?: number; msg?: string };
  if (!res.ok || json.code !== 0) {
    throw new Error(`Lark update record failed: ${json.msg || res.status}`);
  }
}

/**
 * Batch-update multiple Lark Bitable records to "Đã list" in 1 token + 1 wiki resolve
 * + 1 batch_update call (instead of 3×N HTTP calls).
 */
export async function markLarkRecordsListedBatch(params: {
  wikiToken: string;
  tableId: string;
  recordIds: string[];
  appId: string;
  appSecret: string;
}): Promise<{ updatedCount: number; failedRecordIds: string[]; error?: string }> {
  const uniqueIds = [...new Set(params.recordIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return { updatedCount: 0, failedRecordIds: [] };
  }
  const accessToken = await getLarkTenantAccessToken(params.appId, params.appSecret);
  const appToken = await resolveLarkWikiBitableToken(params.wikiToken, accessToken);

  const CHUNK_SIZE = 500;
  let updatedCount = 0;
  const failedRecordIds: string[] = [];
  let lastError: string | undefined;

  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    try {
      const res = await fetch(
        `${LARK_API_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(params.tableId)}/records/batch_update`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            records: chunk.map((recordId) => ({
              record_id: recordId,
              fields: {
                "Listing Status": "Đã list",
              },
            })),
          }),
          signal: AbortSignal.timeout(25_000),
        },
      );
      const json = (await res.json()) as { code?: number; msg?: string };
      if (!res.ok || json.code !== 0) {
        lastError = `Lark batch_update failed: ${json.msg || res.status}`;
        failedRecordIds.push(...chunk);
      } else {
        updatedCount += chunk.length;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      failedRecordIds.push(...chunk);
    }
  }

  return { updatedCount, failedRecordIds, error: lastError };
}

export async function fetchTrelloCardImageAttachments(params: {
  shortLink: string;
  apiKey: string;
  token: string;
  ideaTitle?: string;
  extraDriveTexts?: Array<string | null | undefined>;
  /** When true, only inspect dark-named PNG attachments (fast metadata-first check for backfilling ver_toi). */
  onlyDark?: boolean;
}): Promise<TrelloImageAttachment[]> {
  const authHeader = `OAuth oauth_consumer_key="${params.apiKey}", oauth_token="${params.token}"`;
  const [attRes, cardRes, commentsRes] = await Promise.all([
    fetch(
      `${TRELLO_API_BASE}/cards/${encodeURIComponent(params.shortLink)}/attachments?fields=id,name,mimeType,url,date`,
      { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(25_000) },
    ),
    params.onlyDark
      ? Promise.resolve(null)
      : fetch(
          `${TRELLO_API_BASE}/cards/${encodeURIComponent(params.shortLink)}?fields=desc`,
          { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(25_000) },
        ).catch(() => null),
    params.onlyDark
      ? Promise.resolve(null)
      : fetch(
          `${TRELLO_API_BASE}/cards/${encodeURIComponent(params.shortLink)}/actions?filter=commentCard&limit=20`,
          { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(25_000) },
        ).catch(() => null),
  ]);
  if (!attRes.ok) {
    throw new Error(`Trello attachments fetch failed (${attRes.status}) for card ${params.shortLink}`);
  }

  const attachments = (await attRes.json()) as Array<{
    id: string;
    name: string;
    mimeType?: string;
    url: string;
    date?: string;
  }>;
  const cardDesc =
    cardRes && cardRes.ok
      ? (((await cardRes.json()) as { desc?: string }).desc ?? "")
      : "";
  const commentTexts =
    commentsRes && commentsRes.ok
      ? (((await commentsRes.json()) as Array<{ data?: { text?: string } }>).map(
          (a) => a.data?.text ?? "",
        ))
      : [];

  // Only PNG files can carry a transparent background (print-ready artwork).
  const pngAtts = attachments.filter((att) => {
    const mime = (att.mimeType || "").toLowerCase();
    const lowerName = (att.name || "").toLowerCase();
    if (!(mime === "image/png" || lowerName.endsWith(".png"))) return false;
    if (params.onlyDark && !isDarkVariantFileName(att.name || "")) return false;
    return true;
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
  const candidateSlice = scored.slice(0, params.onlyDark ? 4 : 16);
  const BATCH_SIZE = 4;

  for (let i = 0; i < candidateSlice.length; i += BATCH_SIZE) {
    const chunk = candidateSlice.slice(i, i + BATCH_SIZE);
    const settled = await Promise.all(
      chunk.map(async ({ att }) => {
        try {
          const dlRes = await fetch(att.url, {
            headers: { Authorization: authHeader },
            signal: AbortSignal.timeout(20_000),
          });
          if (!dlRes.ok) return null;
          const buffer = Buffer.from(await dlRes.arrayBuffer());

          const img = sharp(buffer, { limitInputPixels: false });
          const [stats, meta] = await Promise.all([img.stats(), img.metadata()]);
          if (stats.isOpaque) return null;

          return {
            id: att.id,
            name: att.name,
            mimeType: "image/png",
            url: att.url,
            buffer,
            width: meta.width || 0,
            height: meta.height || 0,
            isDark: isDarkVariantFileName(att.name || ""),
            source: "trello" as const,
          };
        } catch {
          return null;
        }
      }),
    );

    for (const item of settled) {
      if (item) transparent.push(item);
    }

    if (params.onlyDark && transparent.length > 0) break;
    const hasLight = transparent.some((t) => !t.isDark);
    const hasDark = transparent.some((t) => t.isDark);
    if (hasLight && hasDark) break;
  }

  if (params.onlyDark && transparent.length > 0) {
    return transparent;
  }

  // Check Google Drive links (in attachments, card description, comments, or Lark fields) whenever:
  // 1) Trello has NO transparent PNGs, OR
  // 2) Trello PNG(s) are not exact 4200x4800 print size, OR
  // 3) Trello only has one polarity (missing light or dark counterpart that may live on Drive).
  const hasLightOnTrello = transparent.some((t) => !t.isDark);
  const hasDarkOnTrello = transparent.some((t) => t.isDark);
  const hasExact4200x4800OnTrello =
    transparent.length > 0 &&
    transparent.every((t) => t.width === 4200 && t.height === 4800);

  const driveRefs = extractGoogleDriveRefs([
    ...attachments.map((a) => a.url),
    cardDesc,
    ...commentTexts,
    ...(params.extraDriveTexts ?? []),
  ]);

  if (driveRefs.length > 0 && (params.onlyDark || !hasExact4200x4800OnTrello || !(hasLightOnTrello && hasDarkOnTrello))) {
    const driveRes = await fetchGoogleDriveTransparentPngs({
      refs: driveRefs,
      ideaTitle: params.ideaTitle,
    });

    const driveCandidates = params.onlyDark
      ? driveRes.images.filter((img) => img.isDark)
      : driveRes.images;

    if (driveCandidates.length > 0) {
      if (params.onlyDark || transparent.length === 0) {
        driveCandidates.sort((a, b) => Number(a.isDark) - Number(b.isDark));
        return driveCandidates;
      }
      const driveHasExact4200x4800 = driveCandidates.some(
        (img) => img.width === 4200 && img.height === 4800,
      );
      const driveBestArea = Math.max(...driveCandidates.map((img) => img.width * img.height));
      const trelloBestArea = Math.max(
        ...transparent.map((img) => (img.width ?? 0) * (img.height ?? 0)),
      );
      if (driveHasExact4200x4800 || driveBestArea > trelloBestArea || driveCandidates.length > transparent.length) {
        driveCandidates.sort((a, b) => Number(a.isDark) - Number(b.isDark));
        return driveCandidates;
      }
      // Keep Trello primary and merge missing polarity from Drive if available
      if (!hasDarkOnTrello) {
        const driveDark = driveCandidates.find((img) => img.isDark);
        if (driveDark) transparent.push(driveDark);
      }
      if (!hasLightOnTrello) {
        const driveLight = driveCandidates.find((img) => !img.isDark);
        if (driveLight) transparent.push(driveLight);
      }
    } else if (transparent.length === 0 && driveRes.privateLinksDetected > 0) {
      throw new Error(
        `Card ${params.shortLink} có link Google Drive nhưng chưa bật chia sẻ công khai ("Bất kỳ ai có liên kết")`,
      );
    }
  }

  // Primary (light / single) artwork first, dark version second.
  transparent.sort((a, b) => Number(a.isDark) - Number(b.isDark));
  return transparent;
}

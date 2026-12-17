import sharp from "sharp";

export interface GoogleDriveRef {
  kind: "folder" | "file";
  id: string;
  url: string;
}

export interface DriveTransparentPng {
  id: string;
  name: string;
  mimeType: string;
  url: string;
  buffer: Buffer;
  width: number;
  height: number;
  isDark: boolean;
  source: "drive";
}

export interface DriveFetchResult {
  images: DriveTransparentPng[];
  privateLinksDetected: number;
}

const DRIVE_FOLDER_RE =
  /https?:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|folderview\?[^"'\s<>]*id=)([a-zA-Z0-9_-]{10,})/gi;
const DRIVE_FILE_RE =
  /https?:\/\/drive\.google\.com\/(?:file\/d\/|open\?[^"'\s<>]*id=|uc\?[^"'\s<>]*id=)([a-zA-Z0-9_-]{10,})/gi;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

function normalizeForMatch(value: string): string {
  return value
    .replace(/\.(?:png|jpe?g|webp)$/i, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/(?:^|[\s_\-.(\[])ver[\s_-]*(?:sang|toi)(?:$|[\s_\-.)\]])/gi, " ")
    .replace(/(?:^|[\s_\-.(\[])(?:sang|toi|light|dark)(?:$|[\s_\-.)\]])/gi, " ")
    .replace(/\b(?:unisex\s+)?(?:graphic\s+)?(?:t[\s-]?shirts?|tees?)\b/gi, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isDarkVariantFileName(name: string): boolean {
  const withoutExt = name.replace(/\.(?:png|jpe?g|webp)$/i, "");
  const norm = withoutExt
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase();
  return /ver[\s_-]*toi|(?:^|[^a-z0-9])(?:toi|dark)(?:$|[^a-z0-9])/.test(norm);
}

function isPngBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

/**
 * Extract all unique Google Drive folder & file references from arbitrary text / URLs
 * (Trello attachments, card description, card comments, Lark fields).
 */
export function extractGoogleDriveRefs(texts: Array<string | null | undefined>): GoogleDriveRef[] {
  const seen = new Set<string>();
  const refs: GoogleDriveRef[] = [];

  for (const raw of texts) {
    if (!raw) continue;

    for (const match of raw.matchAll(DRIVE_FOLDER_RE)) {
      const id = match[1];
      if (!id || seen.has(`folder:${id}`)) continue;
      seen.add(`folder:${id}`);
      refs.push({
        kind: "folder",
        id,
        url: `https://drive.google.com/drive/folders/${id}`,
      });
    }

    for (const match of raw.matchAll(DRIVE_FILE_RE)) {
      const id = match[1];
      if (!id || seen.has(`folder:${id}`) || seen.has(`file:${id}`)) continue;
      seen.add(`file:${id}`);
      refs.push({
        kind: "file",
        id,
        url: `https://drive.google.com/file/d/${id}/view`,
      });
    }
  }

  return refs;
}

/**
 * Parse file entries from Google Drive's public `embeddedfolderview` HTML.
 */
export function parseEmbeddedFolderHtml(html: string): Array<{ id: string; name: string }> {
  const results: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();

  // Pattern 1: <div class="flip-entry" id="entry-FILE_ID" ...>...<div class="flip-entry-title">NAME</div>
  const entryRe =
    /id="entry-([a-zA-Z0-9_-]{10,})"[\s\S]{0,1200}?class="flip-entry-title"[^>]*>([^<]+)</gi;
  for (const match of html.matchAll(entryRe)) {
    const id = match[1];
    const name = decodeHtmlEntities((match[2] || "").trim());
    if (id && name && !seen.has(id)) {
      seen.add(id);
      results.push({ id, name });
    }
  }

  // Pattern 2 fallback: direct file/d/<id> links with nearby title
  if (results.length === 0) {
    const linkRe =
      /https?:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})[^"'<>]*["'][^>]*>([^<]+)</gi;
    for (const match of html.matchAll(linkRe)) {
      const id = match[1];
      const name = decodeHtmlEntities((match[2] || "").trim());
      if (id && name && !seen.has(id)) {
        seen.add(id);
        results.push({ id, name });
      }
    }
  }

  return results;
}

async function listDriveFolderFiles(
  folderId: string,
): Promise<{ files: Array<{ id: string; name: string }>; isPrivate: boolean }> {
  const apiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
  if (apiKey) {
    try {
      const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
      const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=200&key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const json = (await res.json()) as {
          files?: Array<{ id: string; name: string; mimeType?: string }>;
        };
        return {
          files: (json.files ?? []).map((f) => ({ id: f.id, name: f.name })),
          isPrivate: false,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return { files: [], isPrivate: true };
      }
    } catch {
      // Fall through to embeddedfolderview
    }
  }

  try {
    const embedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
    const res = await fetch(embedUrl, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; VMGToolListing/1.0)" },
      signal: AbortSignal.timeout(15_000),
    });
    const finalUrl = res.url || "";
    if (
      res.status === 401 ||
      res.status === 403 ||
      finalUrl.includes("accounts.google.com")
    ) {
      return { files: [], isPrivate: true };
    }
    if (!res.ok) return { files: [], isPrivate: false };
    const html = await res.text();
    if (html.includes("accounts.google.com/ServiceLogin")) {
      return { files: [], isPrivate: true };
    }
    return { files: parseEmbeddedFolderHtml(html), isPrivate: false };
  } catch {
    return { files: [], isPrivate: false };
  }
}

export function decodeContentDispositionFilename(
  disp: string,
  fallbackName: string,
  fileId?: string,
): string {
  const utf8Match = disp.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim());
      if (decoded) return decoded;
    } catch {
      // fall through
    }
  }

  // Prefer known folder/API filename over raw Content-Disposition filename="...",
  // because Google Drive sends UTF-8 bytes as ISO-8859-1 mojibake (e.g. "ver tá»‘i")
  // when filename*=UTF-8'' is omitted.
  const hasRealFallback =
    Boolean(fallbackName.trim()) && (!fileId || fallbackName !== `${fileId}.png`);
  if (hasRealFallback) {
    return fallbackName;
  }

  const plainMatch = disp.match(/filename="?([^";]+)"?/i);
  if (plainMatch?.[1]) {
    const raw = plainMatch[1].trim();
    if (/[\u0080-\u00ff]/.test(raw) && !/[\u0100-\uffff]/.test(raw)) {
      const utf8 = Buffer.from(raw, "latin1").toString("utf8");
      if (utf8 && !utf8.includes("\ufffd")) return utf8;
    }
    try {
      return decodeURIComponent(raw) || fallbackName;
    } catch {
      return raw || fallbackName;
    }
  }

  return fallbackName;
}

async function downloadDriveFile(
  fileId: string,
  fallbackName: string,
): Promise<{ buffer: Buffer; name: string; isPrivate: boolean } | null> {
  const apiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
  const urls = [
    ...(apiKey
      ? [
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`,
        ]
      : []),
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`,
  ];

  let sawPrivate = false;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; VMGToolListing/1.0)" },
        signal: AbortSignal.timeout(25_000),
      });
      const finalUrl = res.url || "";
      if (res.status === 401 || res.status === 403 || finalUrl.includes("accounts.google.com")) {
        sawPrivate = true;
        continue;
      }
      if (!res.ok) continue;

      const buf = Buffer.from(await res.arrayBuffer());
      if (!isPngBuffer(buf)) continue;

      const disp = res.headers.get("content-disposition") || "";
      const parsedName = decodeContentDispositionFilename(disp, fallbackName, fileId);

      return { buffer: buf, name: parsedName || fallbackName, isPrivate: false };
    } catch {
      continue;
    }
  }

  return sawPrivate ? { buffer: Buffer.alloc(0), name: fallbackName, isPrivate: true } : null;
}

export interface DriveFolderImageEntry {
  id: string;
  name: string;
  url: string;
}

export interface DriveDownloadedImage {
  id: string;
  name: string;
  url: string;
  buffer: Buffer;
  width: number;
  height: number;
  dpi: number | null;
  mimeType: string;
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const BARE_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{15,}$/;

/**
 * Parse a Google Drive folder ID from either a full URL (including /u/1/folders/...)
 * or a bare folder ID string.
 */
export function extractDriveFolderId(input: string | null | undefined): string | null {
  const trimmed = (input || "").trim();
  if (!trimmed) return null;
  if (BARE_DRIVE_ID_RE.test(trimmed)) return trimmed;
  const refs = extractGoogleDriveRefs([trimmed]);
  const folder = refs.find((r) => r.kind === "folder");
  return folder?.id ?? null;
}

/**
 * List all image files (.png, .webp, .jpg, .jpeg) in a Google Drive folder
 * using GOOGLE_DRIVE_API_KEY (if set) or public embeddedfolderview.
 */
export async function listDriveFolderImages(
  folderId: string,
): Promise<{ files: DriveFolderImageEntry[]; isPrivate: boolean }> {
  const listed = await listDriveFolderFiles(folderId);
  if (listed.isPrivate) {
    return { files: [], isPrivate: true };
  }
  const seen = new Set<string>();
  const files: DriveFolderImageEntry[] = [];
  for (const f of listed.files) {
    if (!IMAGE_FILE_EXT_RE.test(f.name)) continue;
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    files.push({
      id: f.id,
      name: f.name,
      url: `https://drive.google.com/file/d/${f.id}/view`,
    });
  }
  return { files, isPrivate: false };
}

/**
 * Download any image file (PNG, WebP, JPEG) from Google Drive and inspect its dimensions with sharp.
 */
export async function downloadDriveImage(
  fileId: string,
  fallbackName: string,
): Promise<{ image: DriveDownloadedImage | null; isPrivate: boolean }> {
  const apiKey = process.env.GOOGLE_DRIVE_API_KEY?.trim();
  const urls = [
    ...(apiKey
      ? [
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`,
        ]
      : []),
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`,
  ];

  let sawPrivate = false;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": "Mozilla/5.0 (compatible; VMGToolListing/1.0)" },
        signal: AbortSignal.timeout(30_000),
      });
      const finalUrl = res.url || "";
      if (res.status === 401 || res.status === 403 || finalUrl.includes("accounts.google.com")) {
        sawPrivate = true;
        continue;
      }
      if (!res.ok) continue;

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 32) continue;

      // Reject HTML login/interstitial pages cleanly
      const head = buf.subarray(0, 64).toString("utf8").trimStart().toLowerCase();
      if (head.startsWith("<!doctype") || head.startsWith("<html")) {
        if (head.includes("accounts.google.com")) sawPrivate = true;
        continue;
      }

      const meta = await sharp(buf, { limitInputPixels: false }).metadata();
      const width = meta.width || 0;
      const height = meta.height || 0;
      if (width === 0 || height === 0) continue;

      const disp = res.headers.get("content-disposition") || "";
      const filenameMatch =
        disp.match(/filename\*=UTF-8''([^;]+)/i) ?? disp.match(/filename="?([^";]+)"?/i);
      const parsedName = filenameMatch?.[1]
        ? decodeURIComponent(filenameMatch[1].trim())
        : fallbackName;

      const fmt = (meta.format || "png").toLowerCase();
      const mimeType =
        fmt === "jpeg" || fmt === "jpg"
          ? "image/jpeg"
          : fmt === "webp"
            ? "image/webp"
            : "image/png";

      return {
        isPrivate: false,
        image: {
          id: fileId,
          name: parsedName || fallbackName,
          url: `https://drive.google.com/file/d/${fileId}/view`,
          buffer: buf,
          width,
          height,
          dpi: meta.density ?? null,
          mimeType,
        },
      };
    } catch {
      continue;
    }
  }

  return { image: null, isPrivate: sawPrivate };
}

/**
 * Fetch transparent PNG artwork(s) from Google Drive folder/file links.
 * Prefers exact 4200x4800 transparent PNGs and collects up to 1 light + 1 dark variant.
 */
export async function fetchGoogleDriveTransparentPngs(params: {
  refs: GoogleDriveRef[];
  ideaTitle?: string;
}): Promise<DriveFetchResult> {
  const titleKey = params.ideaTitle ? normalizeForMatch(params.ideaTitle) : "";
  const candidates: Array<{ id: string; name: string; url: string }> = [];
  const seenIds = new Set<string>();
  let privateLinksDetected = 0;

  for (const ref of params.refs.slice(0, 5)) {
    if (ref.kind === "folder") {
      const listed = await listDriveFolderFiles(ref.id);
      if (listed.isPrivate) {
        privateLinksDetected++;
        continue;
      }
      for (const f of listed.files) {
        if (!f.name.toLowerCase().endsWith(".png")) continue;
        if (seenIds.has(f.id)) continue;
        seenIds.add(f.id);
        candidates.push({
          id: f.id,
          name: f.name,
          url: `https://drive.google.com/file/d/${f.id}/view`,
        });
      }
    } else if (!seenIds.has(ref.id)) {
      seenIds.add(ref.id);
      candidates.push({
        id: ref.id,
        name: `${params.ideaTitle || ref.id}.png`,
        url: ref.url,
      });
    }
  }

  // Prefer filenames matching the idea title; if any files in a multi-design folder match,
  // restrict downloads to those matched files so we never mix light/dark variants across designs.
  const matchedCandidates = titleKey
    ? candidates.filter((c) => {
        const key = normalizeForMatch(c.name);
        return Boolean(key && (key === titleKey || key.includes(titleKey) || titleKey.includes(key)));
      })
    : [];
  const sorted =
    matchedCandidates.length > 0
      ? matchedCandidates
      : candidates.sort((a, b) => a.name.localeCompare(b.name));

  const valid: DriveTransparentPng[] = [];
  const batchList = sorted.slice(0, 12);
  const BATCH_SIZE = 4;

  for (let i = 0; i < batchList.length; i += BATCH_SIZE) {
    const chunk = batchList.slice(i, i + BATCH_SIZE);
    const settled = await Promise.all(
      chunk.map(async (cand) => {
        const dl = await downloadDriveFile(cand.id, cand.name);
        if (!dl) return null;
        if (dl.isPrivate) {
          privateLinksDetected++;
          return null;
        }
        if (!isPngBuffer(dl.buffer)) return null;

        try {
          const img = sharp(dl.buffer, { limitInputPixels: false });
          const [stats, meta] = await Promise.all([img.stats(), img.metadata()]);
          const width = meta.width || 0;
          const height = meta.height || 0;
          if (stats.isOpaque || width === 0 || height === 0) return null;

          return {
            id: `drive-${cand.id}`,
            name: dl.name,
            mimeType: "image/png",
            url: cand.url,
            buffer: dl.buffer,
            width,
            height,
            isDark: isDarkVariantFileName(dl.name),
            source: "drive" as const,
          };
        } catch {
          return null;
        }
      }),
    );

    for (const item of settled) {
      if (item) valid.push(item);
    }

    const hasExactLight = valid.some((v) => !v.isDark && v.width === 4200 && v.height === 4800);
    const hasExactDark = valid.some((v) => v.isDark && v.width === 4200 && v.height === 4800);
    if (hasExactLight && hasExactDark) break;
  }

  // Sort valid transparent PNGs: exact 4200x4800 first, then highest pixel area
  valid.sort((a, b) => {
    const aExact = a.width === 4200 && a.height === 4800 ? 1 : 0;
    const bExact = b.width === 4200 && b.height === 4800 ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return b.width * b.height - a.width * a.height;
  });

  // Pick best light + best dark (or up to 1 primary if all share same polarity)
  const bestLight = valid.find((v) => !v.isDark);
  const bestDark = valid.find((v) => v.isDark);
  const selected: DriveTransparentPng[] = [];
  if (bestLight) selected.push(bestLight);
  if (bestDark) selected.push(bestDark);
  if (selected.length === 0 && valid[0]) selected.push(valid[0]);

  return { images: selected, privateLinksDetected };
}

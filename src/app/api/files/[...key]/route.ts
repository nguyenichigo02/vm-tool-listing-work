/**
 * GET /api/files/[...key]
 * Serve uploaded files from local storage (dev mode)
 * In production, Nginx handles this via X-Accel-Redirect
 */

import { readFile, stat } from "node:fs/promises";
import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { validateSession } from "@/lib/auth/session";
import { getStorage } from "@/lib/storage/local-disk";

export const runtime = "nodejs";

const MIME_MAP: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const PRIVATE_PREFIXES = ["mailboxes/"];

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ key: string[] }> },
) {
  const { key } = await params;
  if (
    !Array.isArray(key) ||
    key.length === 0 ||
    key.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0"))
  ) {
    return NextResponse.json({ error: "Invalid file path" }, { status: 400 });
  }

  const filePath = key.join("/");
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  const isImage = ext in MIME_MAP;
  const isPrivatePrefix = PRIVATE_PREFIXES.some((prefix) => filePath.startsWith(prefix));

  // Private files (e.g. mailbox attachments) require mailbox RBAC + tenant ownership
  if (isPrivatePrefix) {
    const { session, response } = await requireFeature("mailboxes");
    if (response) return response;
    if (key[1] !== session.tenantId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  } else if (!isImage) {
    const session = await validateSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const storage = getStorage();
  let absPath: string;
  try {
    absPath = storage.resolvePath(filePath);
  } catch {
    return NextResponse.json({ error: "Invalid file path" }, { status: 400 });
  }

  try {
    const fileStat = await stat(absPath);
    if (!fileStat.isFile()) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const contentType = MIME_MAP[ext] || "application/octet-stream";

    // Read file and return as response
    const buffer = await readFile(absPath);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(fileStat.size),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": isPrivatePrefix ? "private, no-store" : "public, max-age=604800, immutable",
    };

    if (!isImage) {
      headers["Content-Disposition"] = "attachment";
    }

    return new NextResponse(buffer, {
      status: 200,
      headers,
    });
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
}

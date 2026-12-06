import type { NextRequest } from "next/server";
import {
  buildCodexUpstreamUrl,
  filterCodexRequestHeaders,
  filterCodexResponseHeaders,
  isAiHubTextContent,
  rewriteCodexAbsolutePaths,
  rewriteCodexLocationHeader,
  rewriteCodexProxyPaths,
} from "@/lib/ai-hub/proxy";
import { ensureAiHubWorkspaces } from "@/lib/ai-hub/workspaces";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";

async function handler(
  request: NextRequest,
  { params }: { params: Promise<{ path?: string[] }> },
) {
  const session = await validateSession();
  if (!session) return new Response("Unauthorized", { status: 401 });

  const ok = await hasFeature(session.tenantId, session.role, "ai_hub");
  if (!ok) return new Response("Forbidden", { status: 403 });

  const { path } = await params;
  if (!path?.length) {
    await ensureAiHubWorkspaces({ id: session.id, tenantId: session.tenantId });
  }

  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(buildCodexUpstreamUrl(path, request.nextUrl.search), {
      method,
      headers: filterCodexRequestHeaders(request.headers, session.id),
      body: hasBody ? request.body : undefined,
      redirect: "manual",
      duplex: hasBody ? "half" : undefined,
      signal: AbortSignal.timeout(15_000),
    } as RequestInit & { duplex?: "half" });
  } catch {
    const wantsHtml = (request.headers.get("accept") ?? "").includes("text/html");
    if (wantsHtml) {
      return new Response(
        `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>AI Hub chưa sẵn sàng</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;"><div style="max-width:460px;padding:24px;border-radius:12px;border:1px solid #e2e8f0;background:#fff;text-align:center;"><h2 style="margin:0 0 8px;font-size:18px;">AI Hub hiện chưa khởi động</h2><p style="margin:0;font-size:14px;color:#475569;line-height:1.5;">Dịch vụ AI Hub sidecar trên VPS đang tạm dừng hoặc chưa kết nối. Quản trị viên có thể kiểm tra và khởi động lại tại mục <strong>Quản trị → AI Hub</strong>.</p></div></body></html>`,
        { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
      );
    }
    return Response.json(
      { error: "AI Hub sidecar hiện chưa khởi động trên VPS" },
      { status: 503 },
    );
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  const responseHeaders = filterCodexResponseHeaders(upstream.headers);
  const location = rewriteCodexLocationHeader(upstream.headers.get("location"));
  if (location) responseHeaders.set("location", location);

  if (!isAiHubTextContent(contentType)) {
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }

  let body = await upstream.text();
  if (contentType.includes("text/html")) {
    body = rewriteCodexAbsolutePaths(body);
  }
  body = rewriteCodexProxyPaths(body);
  responseHeaders.delete("etag");
  responseHeaders.set("cache-control", "no-store");

  return new Response(body, { status: upstream.status, headers: responseHeaders });
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;

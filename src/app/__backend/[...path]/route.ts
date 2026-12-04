import type { NextRequest } from "next/server";
import { filterCodexRequestHeaders, filterCodexResponseHeaders } from "@/lib/ai-hub/proxy";
import { requireFeature } from "@/lib/auth/guards";

function getAiHubGatewayOrigin(): string {
  const port = process.env.AI_HUB_GATEWAY_PORT || "8215";
  return (process.env.AI_HUB_GATEWAY_ORIGIN || `http://127.0.0.1:${port}`).replace(/\/$/, "");
}

async function handler(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { session, response } = await requireFeature("ai_hub");
  if (response) return response;

  const { path } = await params;
  if (!path?.length || path.some((seg) => !seg || seg === "." || seg === "..")) {
    return new Response("Bad Request", { status: 400 });
  }

  const encodedPath = path.map((seg) => encodeURIComponent(seg)).join("/");
  const upstreamUrl = `${getAiHubGatewayOrigin()}/__backend/${encodedPath}${request.nextUrl.search}`;
  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";

  const upstream = await fetch(upstreamUrl, {
    method,
    headers: filterCodexRequestHeaders(request.headers, session.id),
    body: hasBody ? request.body : undefined,
    redirect: "manual",
    duplex: hasBody ? "half" : undefined,
  } as RequestInit & { duplex?: "half" });

  const responseHeaders = filterCodexResponseHeaders(upstream.headers);
  responseHeaders.set("cache-control", "no-store");

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;

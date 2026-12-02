import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { normalizeCodexLocalFilePath } from "@/lib/ai-hub/proxy";

const PUBLIC_PATHS = ["/login", "/api/auth/login", "/api/health", "/api/shopify", "/api/webhooks", "/api/files"];
const INTERNAL_BEARER_PATHS = ["/api/internal/ai-hub"];
const STATIC_ASSET_EXT_RE = /\.(?:ico|png|jpe?g|gif|svg|webp|woff2?|ttf|eot|otf|css|js|map|webmanifest)$/i;

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith("/@fs/")) {
    const url = request.nextUrl.clone();
    url.pathname = `/api/codex-proxy${normalizeCodexLocalFilePath(pathname)}`;
    return NextResponse.redirect(url);
  }

  // Allow public paths
  if (PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  if (INTERNAL_BEARER_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  // Allow Next.js internals and static public assets (never bypass /api/ or /__backend/)
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/favicon") ||
    (!pathname.startsWith("/api/") &&
      !pathname.startsWith("/__backend") &&
      STATIC_ASSET_EXT_RE.test(pathname))
  ) {
    return NextResponse.next();
  }

  // Check session cookie
  const sessionToken = request.cookies.get("mockupai_session")?.value;
  if (!sessionToken) {
    // API and backend proxy routes return 401
    if (pathname.startsWith("/api/") || pathname.startsWith("/__backend")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    // Pages redirect to login
    return NextResponse.redirect(new URL("/login", request.url));
  }

  // Note: Full session + RBAC verification happens in API route handlers
  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};

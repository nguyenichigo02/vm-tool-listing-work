import { timingSafeEqual } from "node:crypto";

export function getAiHubInternalToken(): string | undefined {
  return process.env.AI_HUB_INTERNAL_TOKEN || undefined;
}

export function hasValidAiHubInternalAuth(authHeader: string): boolean {
  const expected = getAiHubInternalToken();
  if (!expected) return false;
  const expectedHeader = `Bearer ${expected}`;
  const a = Buffer.from(authHeader, "utf8");
  const b = Buffer.from(expectedHeader, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

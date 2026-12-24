import { redirect } from "next/navigation";

import { FEATURES, getPermissionSet } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { DEFAULT_TRIPLE_WHALE_TIMEZONE } from "@/lib/triple-whale/timezone";
import DashboardClient from "./DashboardClient";

export const metadata = {
  title: "Dashboard — VMG Tool Listing",
  description: "Tổng quan hoạt động kinh doanh POD",
};

/**
 * Dashboard — Server Component.
 * Loads the tenant timezone and allowed features for dashboard rendering.
 */
export default async function DashboardPage() {
  const session = await validateSession();
  if (!session) redirect("/login");

  const [tenant, permSet] = await Promise.all([
    prisma.tenant.findUnique({
      where: { id: session.tenantId },
      select: { twTimezone: true },
    }),
    session.role === "SUPER_ADMIN"
      ? Promise.resolve(new Set<string>(FEATURES))
      : getPermissionSet(session.tenantId, session.role),
  ]);

  const allowedFeatures = Array.from(permSet);
  const canViewStoreAnalytics = permSet.has("stores");

  return (
    <DashboardClient
      allowedFeatures={allowedFeatures}
      canViewStoreAnalytics={canViewStoreAnalytics}
      twTimezone={tenant?.twTimezone ?? DEFAULT_TRIPLE_WHALE_TIMEZONE}
    />
  );
}

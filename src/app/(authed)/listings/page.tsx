import { redirect } from "next/navigation";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import ListingsClient from "./ListingsClient";

export const metadata = {
  title: "Listings — VMG Tool Listing",
  description: "Quản lý sản phẩm đã publish",
};

/**
 * Listings — Server Component.
 * Fetches initial listings for instant SSR render.
 */
export default async function ListingsPage() {
  const session = await validateSession();
  if (!session) redirect("/login");

  const [listings, total, stores] = await Promise.all([
    prisma.listing.findMany({
      where: { tenantId: session.tenantId, archivedAt: null },
      include: {
        variants: { select: { id: true, colorName: true, colorHex: true } },
        publishJobs: { select: { id: true, stage: true, status: true } },
        _count: { select: { revisions: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
    prisma.listing.count({
      where: { tenantId: session.tenantId, archivedAt: null },
    }),
    prisma.store.findMany({
      where: { tenantId: session.tenantId, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);

  const designIds = Array.from(
    new Set(listings.map((l) => l.designId).filter((id): id is string => Boolean(id))),
  );
  const linkedDesigns =
    designIds.length > 0
      ? await prisma.design.findMany({
          where: { id: { in: designIds }, tenantId: session.tenantId },
          select: { id: true, name: true, currentVersion: true },
        })
      : [];
  const designMap = new Map(linkedDesigns.map((d) => [d.id, d]));

  // Serialize dates for client
  const serialized = listings.map((l) => {
    const linked = l.designId ? designMap.get(l.designId) : undefined;
    return {
      ...l,
      currentDesignVersion: linked?.currentVersion ?? null,
      designName: linked?.name ?? null,
      revisionCount: l._count.revisions,
      createdAt: l.createdAt.toISOString(),
      archivedAt: l.archivedAt?.toISOString() ?? null,
    };
  });

  return <ListingsClient initialListings={serialized} initialTotal={total} stores={stores} />;
}

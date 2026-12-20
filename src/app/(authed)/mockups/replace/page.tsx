import { redirect } from "next/navigation";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import ReplaceMockupsClient from "./ReplaceMockupsClient";

export const metadata = {
  title: "Thay Mockup (Shopify) - VMG Tool Listing",
};

export default async function ReplaceMockupsPage({
  searchParams,
}: {
  searchParams: Promise<{ storeId?: string }>;
}) {
  const session = await validateSession();
  if (!session) redirect("/login");
  const canUseMockups = await hasFeature(session.tenantId, session.role, "mockup_library");
  if (!canUseMockups) redirect("/dashboard");

  const { storeId } = await searchParams;
  const stores = await prisma.store.findMany({
    where: { tenantId: session.tenantId, status: "ACTIVE", deletedAt: null },
    select: { id: true, name: true, shopifyDomain: true },
    orderBy: { name: "asc" },
  });

  const initialStoreId =
    storeId && stores.some((s) => s.id === storeId) ? storeId : (stores[0]?.id ?? null);

  return (
    <ReplaceMockupsClient
      stores={stores.map((s) => ({
        id: s.id,
        name: s.name,
        domain: s.shopifyDomain,
      }))}
      initialStoreId={initialStoreId}
    />
  );
}

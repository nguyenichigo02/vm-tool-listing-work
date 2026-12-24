import { redirect } from "next/navigation";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";

export default async function IntegrationsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await validateSession();
  if (!session) redirect("/login");

  const allowed = await hasFeature(session.tenantId, session.role, "integrations");
  if (!allowed) redirect("/dashboard");

  return <>{children}</>;
}

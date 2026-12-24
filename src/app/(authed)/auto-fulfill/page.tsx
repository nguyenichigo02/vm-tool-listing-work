import Link from "next/link";
import { redirect } from "next/navigation";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";

export default async function AutoFulfillPage() {
  const session = await validateSession();
  if (!session) redirect("/login");

  const allowed = await hasFeature(session.tenantId, session.role, "auto_fulfill");
  if (!allowed) redirect("/dashboard");

  // Check if InkHub credentials are configured
  const row = await prisma.inkhubCredential.findUnique({ where: { tenantId: session.tenantId } });
  const isConfigured = !!row;

  if (!isConfigured) {
    const canConfig = await hasFeature(session.tenantId, session.role, "inkhub_config");

    return (
      <div
        className="flex items-center justify-center h-full"
        style={{ backgroundColor: "var(--bg-primary)" }}
      >
        <div className="text-center" style={{ maxWidth: 400, padding: "40px" }}>
          <div style={{ fontSize: "3rem", marginBottom: "16px", opacity: 0.3 }}>🔌</div>
          <p className="text-body" style={{ color: "var(--text-secondary)", marginBottom: "16px" }}>
            Vui lòng liên hệ admin để config account
          </p>
          {canConfig && (
            <Link href="/admin/inkhub" className="btn btn-primary">
              Cấu hình ngay
            </Link>
          )}
        </div>
      </div>
    );
  }

  return (
    <iframe
      src="/api/inkhub-proxy"
      title="Auto Fulfill"
      className="w-full h-full border-0 block"
    />
  );
}

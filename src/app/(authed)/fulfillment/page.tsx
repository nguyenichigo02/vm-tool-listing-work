import { redirect } from "next/navigation";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";
import FulfillmentHubClient from "./FulfillmentHubClient";

export default async function FulfillmentHubPage() {
  const session = await validateSession();
  if (!session) {
    redirect("/login");
  }

  const canAccess = await hasFeature(session.tenantId, session.role, "fulfillment_hub");
  if (!canAccess) {
    return (
      <div className="flex items-center justify-center h-full p-8">
        <div className="text-center max-w-md">
          <h1 className="text-xl font-semibold mb-2">Không có quyền truy cập</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Tài khoản của bạn chưa được cấp quyền <code>fulfillment_hub</code>. Vui lòng liên hệ
            Admin để mở quyền trong mục Quản trị vai trò.
          </p>
        </div>
      </div>
    );
  }

  await ensureFulfillmentDefaults(session.tenantId);
  const canConfig = await hasFeature(session.tenantId, session.role, "fulfillment_config");

  return <FulfillmentHubClient canConfig={canConfig} userEmail={session.email} />;
}

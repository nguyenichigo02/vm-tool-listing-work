import { redirect } from "next/navigation";
import { hasFeature } from "@/lib/auth/roles";
import { validateSession } from "@/lib/auth/session";
import AutoQueueClient from "./AutoQueueClient";

export const metadata = {
  title: "Auto Queue — VMG Tool Listing",
  description: "Hàng đợi duyệt lô tự động từ Google Sheet, tùy chỉnh bộ màu & nhân bản Winner",
};

export default async function AutoQueuePage() {
  const session = await validateSession();
  if (!session) redirect("/login");

  const allowed = await hasFeature(session.tenantId, session.role, "wizard");
  if (!allowed) redirect("/dashboard");

  return <AutoQueueClient />;
}

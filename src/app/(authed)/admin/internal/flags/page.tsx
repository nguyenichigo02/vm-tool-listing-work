import { notFound, redirect } from "next/navigation";
import { validateSession } from "@/lib/auth/session";
import { getAppLocale, isInternalControlsDebugEnabled } from "@/lib/config/runtime-controls";
import { getCopy } from "@/lib/i18n/copy";
import InternalFlagsClient from "./InternalFlagsClient";

export default async function InternalFlagsPage() {
  if (!isInternalControlsDebugEnabled()) {
    notFound();
  }

  const session = await validateSession();
  if (!session) redirect("/login");
  if (session.role !== "SUPER_ADMIN") redirect("/dashboard");

  const text = getCopy(getAppLocale()).controls;
  return <InternalFlagsClient text={text} />;
}

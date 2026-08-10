import { redirect } from "next/navigation";
import { validateSession } from "@/lib/auth/session";
import TripleWhaleClient from "./TripleWhaleClient";

export const metadata = { title: "Triple Whale — VMG Tool Listing" };

export default async function TripleWhalePage() {
  const session = await validateSession();
  if (!session) redirect("/login");

  return <TripleWhaleClient />;
}

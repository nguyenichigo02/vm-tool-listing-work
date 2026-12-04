import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { PLACEMENT_PRESETS } from "@/lib/placement/presets";

export async function GET() {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ presets: PLACEMENT_PRESETS });
}

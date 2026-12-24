/**
 * POST /api/wizard/drafts — Create new draft
 * GET  /api/wizard/drafts — List user drafts
 */

import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { createDraft, listDrafts } from "@/lib/wizard/state";

export async function POST() {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const draft = await createDraft(session.tenantId);

  return NextResponse.json(draft, { status: 201 });
}

export async function GET() {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const drafts = await listDrafts(session.tenantId);

  return NextResponse.json({ drafts });
}

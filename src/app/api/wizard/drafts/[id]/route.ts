/**
 * GET    /api/wizard/drafts/:id — Get draft + readiness checklist
 *        ?expand=sizes — Bundle size data for step-5
 * PATCH  /api/wizard/drafts/:id — Update draft (auto-save) + trigger regen if stale
 * DELETE /api/wizard/drafts/:id — Delete draft
 */

import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { hasActiveMockupJob, regenerateMockupsForDraft } from "@/lib/mockup/regenerate";
import { groupSizes } from "@/lib/printify/variant-catalog";
import { countVariantsToPublish, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";
import {
  evaluateStoreVariantQuota,
  loadStoreVariantQuotaSnapshot,
} from "@/lib/publish/shopify-variant-quota-source";
import { loadDraftVariantPreflight } from "@/lib/publish/variant-preflight";
import {
  loadTemplateDefaultCollections,
  loadTemplateDefaultTags,
} from "@/lib/stores/store-service";
import { WizardDraftLockedError } from "@/lib/wizard/publish-lock";
import { deleteDraft, getDraft, updateDraft } from "@/lib/wizard/state";
import { buildChecklist } from "./checklist";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const draft = await getDraft(id, session.tenantId);

  if (!draft) {
    return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  }
  if (draft.assetRetentionState !== "RETAINED") {
    // Archived history has no variant preflight or mockup generation inputs.
    return NextResponse.json({ ...draft, checklist: null, sizes: null });
  }

  // Parse ?expand=sizes for step-5 data bundling
  const url = new URL(request.url);
  const expandParam = url.searchParams.get("expand") ?? "";
  const expandSet = new Set(
    expandParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  let variantPreflight: Awaited<ReturnType<typeof loadDraftVariantPreflight>> | null = null;
  try {
    variantPreflight = await loadDraftVariantPreflight(draft);
  } catch (error) {
    console.error(`[GET drafts/${id}] variant preflight failed:`, {
      draftId: id,
      storeId: draft.storeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const checklist = await buildChecklist(draft, { variantLimit: variantPreflight });
  const sizesData = expandSet.has("sizes")
    ? variantPreflight
      ? { sizes: groupSizes(variantPreflight.variants) }
      : null
    : undefined;

  let variantQuota: VariantQuotaView | undefined;
  if (expandSet.has("quota") && draft.storeId && variantPreflight) {
    const now = new Date();
    const snapshot = await loadStoreVariantQuotaSnapshot(draft.storeId, now);
    variantQuota = await evaluateStoreVariantQuota({
      db: prisma,
      storeId: draft.storeId,
      needed: countVariantsToPublish(variantPreflight.unitResults, draft.listings),
      now,
      snapshot,
    });
  }

  const defaultTagsByTemplateId = await loadTemplateDefaultTags([
    ...(draft.template ? [draft.template.id] : []),
    ...(draft.store?.templates?.map((template) => template.id) ?? []),
  ]);
  const defaultCollectionsByTemplateId = await loadTemplateDefaultCollections([
    ...(draft.template ? [draft.template.id] : []),
    ...(draft.store?.templates?.map((template) => template.id) ?? []),
  ]);
  const response: Record<string, unknown> = {
    ...draft,
    template: draft.template
      ? {
          ...draft.template,
          defaultTags: defaultTagsByTemplateId.get(draft.template.id) ?? [],
          defaultCollections: defaultCollectionsByTemplateId.get(draft.template.id) ?? [],
        }
      : null,
    store: draft.store
      ? {
          ...draft.store,
          templates: draft.store.templates.map((template) => ({
            ...template,
            defaultTags: defaultTagsByTemplateId.get(template.id) ?? [],
            defaultCollections: defaultCollectionsByTemplateId.get(template.id) ?? [],
          })),
        }
      : null,
    checklist,
  };
  if (sizesData !== undefined) response.sizes = sizesData;
  if (variantQuota) response.variantQuota = variantQuota;

  return NextResponse.json(response);
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const body = await request.json();

  try {
    const updated = await updateDraft(id, session.tenantId, body);

    // DB trigger sets mockupsStale if colors/design/placement changed.
    // After PATCH, check flag and enqueue regeneration if not already running.
    const freshDraft = await prisma.wizardDraft.findUnique({
      where: { id },
      select: { mockupsStale: true },
    });

    if (freshDraft?.mockupsStale) {
      const active = await hasActiveMockupJob(id);
      if (!active) {
        // Fire-and-forget — same pattern as initial generation
        regenerateMockupsForDraft(id).catch((err) =>
          console.error(`[PATCH] Regen failed for draft ${id}:`, err),
        );
      }
    }

    return NextResponse.json(updated);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error(`[PATCH /api/wizard/drafts/${id}] Error:`, message, err);
    if (err instanceof WizardDraftLockedError) {
      return NextResponse.json(
        { error: message, code: err.code, state: err.state },
        { status: 409 },
      );
    }
    if (message === "Draft not found") {
      return NextResponse.json({ error: message }, { status: 404 });
    }
    return NextResponse.json({ error: message, code: "UPDATE_FAILED" }, { status: 422 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  try {
    await deleteDraft(id, session.tenantId);
    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof WizardDraftLockedError) {
      return NextResponse.json(
        { error: err.message, code: err.code, state: err.state },
        { status: 409 },
      );
    }
    if (err instanceof Error && err.message !== "Draft not found") {
      console.error(`[DELETE /api/wizard/drafts/${id}] Error:`, err);
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  }
}

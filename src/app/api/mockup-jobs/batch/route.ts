import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { enqueueBatchMockupsForDraft } from "@/lib/mockup/batch-enqueue";
import { MockupGenerationError } from "@/lib/mockup/generation";
import { getDraftAccessState } from "@/lib/wizard/state";

export async function POST(request: Request) {
  const session = await validateSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json();
  const { draftId, mode = "auto", requestId } = body;
  if (!draftId) return NextResponse.json({ error: "Missing draftId" }, { status: 400 });
  if (mode !== "auto" && mode !== "manual") {
    return NextResponse.json({ error: "Invalid generation mode" }, { status: 400 });
  }
  if (
    mode === "manual" &&
    (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
  ) {
    return NextResponse.json(
      { error: "Manual generation requires a valid requestId" },
      { status: 400 },
    );
  }

  try {
    const access = await getDraftAccessState(draftId, session.tenantId);
    if (!access) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
    if (!access.canGenerateMockups) {
      return NextResponse.json(
        {
          error: "Wizard đã khóa; không thể tạo lại mockup ngoài Step 5",
          code: "WIZARD_LOCKED",
          state: access.state,
        },
        { status: 409 },
      );
    }

    const result = await enqueueBatchMockupsForDraft({
      draftId,
      tenantId: session.tenantId,
      mode,
      requestId,
    });

    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof MockupGenerationError) {
      return NextResponse.json(
        { error: error.message, code: error.code, ...error.details },
        { status: error.status },
      );
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Batch mockup generation failed:", error);
    return NextResponse.json(
      {
        error: `Không tạo được mockup: ${message}`,
        code: "MOCKUP_GENERATION_FAILED",
      },
      { status: 502 },
    );
  }
}

import { getDraftAccessState } from "./state";

export async function getDraftMutationGuard(draftId: string, tenantId: string) {
  const access = await getDraftAccessState(draftId, tenantId);
  if (!access) {
    return { status: 404 as const, body: { error: "Draft not found" } };
  }
  if (!access.canEdit) {
    return {
      status: 409 as const,
      body: {
        error: "Wizard đã khóa; các bước cũ chỉ còn xem ở Step 5",
        code: "WIZARD_LOCKED",
        state: access.state,
      },
    };
  }
  return null;
}

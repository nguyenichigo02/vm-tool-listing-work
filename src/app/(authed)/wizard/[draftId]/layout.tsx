"use client";

import {
  Store,
  Image as ImageIcon,
  Sparkles,
  PenTool,
  Rocket,
  Check,
  Loader2,
  ArrowLeft,
  Save,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { shouldShowWizardBlockingLoader } from "@/lib/wizard/layout-loading";
import { getWizardAccessState } from "@/lib/wizard/publish-lock";
import { getDraftDesignIdsFromDraft, useWizardStore } from "@/lib/wizard/use-wizard-store";

const STEPS = [
  { num: 1, label: "Store",     icon: Store,          path: "step-1" },
  { num: 2, label: "Design",    icon: ImageIcon,      path: "step-2" },
  { num: 3, label: "Preview",   icon: Sparkles,       path: "step-3" },
  { num: 4, label: "Content",   icon: PenTool,        path: "step-4" },
  { num: 5, label: "Review",    icon: Rocket,         path: "step-5" },
];

export default function WizardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { draftId } = useParams<{ draftId: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const { draft, loading, saving, loadDraft } = useWizardStore();

  useEffect(() => {
    if (!draftId) return;
    // When on step-5, bundle size data into the draft response.
    const isStep5 = pathname.includes("step-5");
    loadDraft(draftId, isStep5 ? "sizes" : undefined);
  }, [draftId, loadDraft, pathname]);

  // Determine current step from URL
  const currentStepMatch = pathname.match(/step-(\d)/);
  const currentStep = currentStepMatch ? parseInt(currentStepMatch[1], 10) : 1;
  const selectedDesignCount = getDraftDesignIdsFromDraft(draft).length;
  const access = getWizardAccessState({
    draftStatus: draft?.status,
    listings: draft?.listings,
  });

  useEffect(() => {
    if (draft && access.onlyStep5 && currentStep !== 5) {
      router.replace(`/wizard/${draftId}/step-5`);
    }
  }, [access.onlyStep5, currentStep, draft, draftId, router]);

  if (shouldShowWizardBlockingLoader({ loading, hasDraft: Boolean(draft) })) {
    return (
      <div className="flex items-center justify-center" style={{ padding: 64 }}>
        <Loader2 size={24} className="animate-spin" style={{ opacity: 0.5 }} />
      </div>
    );
  }

  return (
    <div>
      {/* Header */}
      <div className="flex items-center justify-between" style={{ marginBottom: 24 }}>
        <div className="flex items-center gap-3">
          <Link
            href="/wizard"
            style={{ color: "inherit", opacity: 0.5, display: "flex" }}
          >
            <ArrowLeft size={20} />
          </Link>
          <div>
            <h1 className="page-title" style={{ margin: 0 }}>
              Wizard
            </h1>
            <p className="page-subtitle" style={{ margin: 0 }}>
              Draft #{draftId?.slice(-6)}
            </p>
          </div>
        </div>

        {saving && (
          <div className="flex items-center gap-2" style={{ fontSize: "0.8rem", opacity: 0.5 }}>
            <Save size={14} />
            Đang lưu...
          </div>
        )}
      </div>

      {access.onlyStep5 && (
        <div
          aria-live="polite"
          style={{
            marginBottom: 20,
            padding: "12px 16px",
            borderRadius: "var(--radius-md)",
            border: "1px solid rgba(59,130,246,0.25)",
            background: "rgba(59,130,246,0.08)",
            color: "var(--text-secondary)",
            fontSize: "0.85rem",
          }}
        >
          {access.readOnly
            ? "Listing đã publish thành công. Wizard được khóa để giữ nguyên tracking; chỉ xem ở Step 5."
            : "Listing đang publish hoặc publish một phần. Chỉ thao tác theo dõi và retry ở Step 5; các bước cũ đang khóa."}
        </div>
      )}

      {/* Stepper */}
      <div
        style={{
          display: "flex",
          gap: 0,
          marginBottom: 32,
          borderRadius: "var(--radius-md)",
          overflow: "hidden",
          border: "1px solid var(--border-default)",
        }}
      >
        {STEPS.map((step) => {
          const isActive = currentStep === step.num;
          const isCompleted = draft ? draft.currentStep > step.num : false;
          const hasDesignSelection = selectedDesignCount > 0;
          const isAccessible = access.onlyStep5
            ? step.num === 5
            : draft
              ? step.num <= draft.currentStep + 1 && (step.num <= 2 || hasDesignSelection)
              : step.num === 1;
          const Icon = step.icon;

          return (
            <button
              key={step.num}
              type="button"
              onClick={async () => {
                if (isAccessible) {
                  const store = useWizardStore.getState();
                  if (store.step4SaveHandler) {
                    try {
                      await store.step4SaveHandler();
                    } catch (_err) {
                      return;
                    }
                  }
                  router.push(`/wizard/${draftId}/${step.path}`);
                }
              }}
              disabled={!isAccessible}
              style={{
                flex: 1,
                padding: "12px 16px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                border: "none",
                cursor: isAccessible ? "pointer" : "default",
                fontSize: "0.7rem",
                fontWeight: isActive ? 700 : 500,
                color: isActive
                  ? "var(--color-wise-green-dark)"
                  : isCompleted
                    ? "var(--text-primary)"
                    : "var(--text-tertiary)",
                backgroundColor: isActive
                  ? "rgba(146, 198, 72, 0.12)"
                  : "transparent",
                borderRight: step.num < STEPS.length ? "1px solid var(--border-default)" : "none",
                transition: "all 0.15s",
                opacity: isAccessible ? 1 : 0.4,
              }}
            >
              {isCompleted ? (
                <Check size={16} style={{ color: "var(--color-wise-green)" }} />
              ) : (
                <Icon size={16} />
              )}
              <span style={{ display: "none" }} className="stepper-label">
                {step.label}
              </span>
              {step.label}
            </button>
          );
        })}
      </div>

      {/* Content */}
      {children}

      {/* Navigation */}
      <div
        className="flex items-center justify-between"
        style={{ marginTop: 32, paddingTop: 20, borderTop: "1px solid var(--border-default)" }}
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={async () => {
            if (access.onlyStep5) {
              router.push("/wizard");
              return;
            }
            const store = useWizardStore.getState();
            if (store.step4SaveHandler) {
              try {
                await store.step4SaveHandler();
              } catch (_err) {
                return;
              }
            }
            if (currentStep > 1) {
              router.push(`/wizard/${draftId}/step-${currentStep - 1}`);
            } else {
              router.push("/wizard");
            }
          }}
        >
          ← {access.onlyStep5 ? "Danh sách" : currentStep > 1 ? "Quay lại" : "Danh sách"}
        </button>

        {!access.onlyStep5 && currentStep < STEPS.length && currentStep !== 3 && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              const store = useWizardStore.getState();
              if (store.step4SaveHandler) {
                try {
                  await store.step4SaveHandler();
                } catch (_err) {
                  return;
                }
              }
              if (currentStep === 2) {
                const selectedDesignCount = getDraftDesignIdsFromDraft(store.draft).length;
                if (selectedDesignCount === 0) return;

                await store.saveDraftImmediately();
              }
              if (draft) {
                store.updateDraft({
                  currentStep: Math.max(draft.currentStep, currentStep + 1),
                });
                await store.saveDraftImmediately();
              }
              router.push(`/wizard/${draftId}/step-${currentStep + 1}`);
            }}
          >
            Tiếp theo →
          </button>
        )}
      </div>
    </div>
  );
}

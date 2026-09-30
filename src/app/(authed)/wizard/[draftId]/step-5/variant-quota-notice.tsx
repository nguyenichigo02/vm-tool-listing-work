"use client";

import { AlertTriangle, Clock } from "lucide-react";
import { formatQuotaTime, type VariantQuotaView } from "@/lib/publish/shopify-variant-quota";

export function VariantQuotaNotice({ quota }: { quota: VariantQuotaView | null | undefined }) {
  if (!quota || quota.needed === 0) return null;
  if (quota.checkFailed) {
    return (
      <p style={{ fontSize: "0.75rem", opacity: 0.7, marginTop: 10 }}>
        Không kiểm tra được quota Shopify — vẫn có thể publish.
      </p>
    );
  }
  if (!quota.applies) return null;

  if (quota.decision === "NOW") {
    return (
      <p style={{ fontSize: "0.75rem", opacity: 0.75, marginTop: 10 }}>
        Quota Shopify hôm nay: còn ~{quota.remaining}/{quota.budget} variant, draft cần{" "}
        {quota.needed}.
      </p>
    );
  }

  const isTooLarge = quota.decision === "TOO_LARGE";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        gap: 8,
        alignItems: "flex-start",
        marginTop: 12,
        padding: "10px 12px",
        borderRadius: 10,
        fontSize: "0.8rem",
        background: isTooLarge ? "rgba(239,68,68,0.10)" : "rgba(245,158,11,0.12)",
        color: isTooLarge ? "var(--color-error)" : "#b45309",
      }}
    >
      {isTooLarge ? <AlertTriangle size={16} /> : <Clock size={16} />}
      <span>
        {isTooLarge
          ? `Draft cần ${quota.needed} variant, vượt quota ${quota.budget} variant/ngày của Shopify. Hãy bớt màu/size hoặc tách draft.`
          : `Store đã gần hết quota tạo variant của Shopify (còn ~${quota.remaining}/${quota.budget}, draft cần ${quota.needed}). Mở lại lúc ${
              quota.scheduledFor ? formatQuotaTime(quota.scheduledFor) : "khi quota reset"
            } — bấm "Hẹn publish" để hệ thống tự chạy.`}
      </span>
    </div>
  );
}

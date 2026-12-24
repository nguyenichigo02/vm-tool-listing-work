import { ArrowRight, Palette, Store, Wand2 } from "lucide-react";
import Link from "next/link";

import TripleWhaleDashboard from "./TripleWhaleDashboard";

const QUICK_STEPS = [
  {
    step: "Bước 1",
    title: "Kết nối Cửa hàng",
    desc: "Liên kết Shopify & Printify và đặt giá bán mặc định",
    href: "/stores",
    feature: "stores",
    icon: Store,
  },
  {
    step: "Bước 2",
    title: "Tải lên Thiết kế",
    desc: "Upload file PNG/JPG vào thư viện Design theo store",
    href: "/designs",
    feature: "designs",
    icon: Palette,
  },
  {
    step: "Bước 3",
    title: "Tạo Listing nhanh",
    desc: "Chọn mockup, tối ưu SEO & đẩy lên Shopify + Printify",
    href: "/wizard",
    feature: "wizard",
    icon: Wand2,
  },
];

interface DashboardClientProps {
  twTimezone: string;
  canViewStoreAnalytics?: boolean;
  allowedFeatures?: string[];
}

export default function DashboardClient({
  twTimezone,
  canViewStoreAnalytics = true,
  allowedFeatures,
}: DashboardClientProps) {
  const visibleSteps = allowedFeatures
    ? QUICK_STEPS.filter((step) => allowedFeatures.includes(step.feature))
    : QUICK_STEPS;

  return (
    <div className="space-y-6">
      {canViewStoreAnalytics ? (
        <TripleWhaleDashboard timezone={twTimezone} />
      ) : (
        <section className="card">
          <h2 style={{ fontSize: "1.05rem", fontWeight: 700, color: "var(--text-primary)" }}>
            Chào mừng đến với VMG Tool Listing
          </h2>
          <p style={{ fontSize: "0.85rem", color: "var(--text-secondary)", marginTop: 4 }}>
            Tài khoản của bạn hiện không có quyền xem thống kê doanh thu cửa hàng. Vui lòng chọn
            các khu vực làm việc bên dưới hoặc trên thanh điều hướng.
          </p>
        </section>
      )}

      {visibleSteps.length > 0 && (
        <section className="card">
          <div className="flex items-center justify-between gap-2 mb-3.5">
            <div>
              <h2 style={{ fontSize: "1rem", fontWeight: 700, color: "var(--text-primary)" }}>
                Quy trình bắt đầu nhanh
              </h2>
              <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: 2 }}>
                Các bước cơ bản để tạo và đăng bán sản phẩm mới
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {visibleSteps.map((action) => {
            const Icon = action.icon;
            return (
              <Link
                className="group flex items-start gap-3 transition-all duration-150 hover:border-[var(--border-hover)]"
                href={action.href}
                key={action.href}
                style={{
                  border: "1px solid var(--border-default)",
                  borderRadius: "var(--radius-md)",
                  backgroundColor: "var(--bg-secondary)",
                  color: "inherit",
                  padding: "14px 16px",
                  textDecoration: "none",
                }}
              >
                <div
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
                  style={{
                    backgroundColor: "var(--color-wise-light-mint)",
                    color: "var(--color-wise-dark-green)",
                  }}
                >
                  <Icon size={17} />
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    style={{
                      fontSize: "0.6875rem",
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      textTransform: "uppercase",
                      letterSpacing: "0.04em",
                    }}
                  >
                    {action.step}
                  </div>
                  <div style={{ fontSize: "0.9rem", fontWeight: 600, marginTop: 1 }}>
                    {action.title}
                  </div>
                  <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", marginTop: 3 }}>
                    {action.desc}
                  </div>
                </div>
                <ArrowRight
                  className="mt-1 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5"
                  size={15}
                  style={{ color: "var(--text-muted)" }}
                />
              </Link>
            );
          })}
          </div>
        </section>
      )}
    </div>
  );
}

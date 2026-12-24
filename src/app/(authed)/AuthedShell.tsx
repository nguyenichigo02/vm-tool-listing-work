"use client";

import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  Image,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  Moon,
  Palette,
  Plus,
  Puzzle,
  RefreshCw,
  Settings,
  Shield,
  ShoppingBag,
  Sparkles,
  Store,
  Sun,
  Truck,
  Users,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import TokenExpiredBanner from "@/components/TokenExpiredBanner";
import { AuthedUserProvider } from "@/lib/auth/user-context";

interface NavItemConfig {
  label: string;
  href: string;
  icon: React.ReactNode;
  adminOnly?: boolean;
  superAdminOnly?: boolean;
  badge?: string;
  feature?: string;
  hint?: string;
}

const CORE_OVERVIEW_ITEMS: NavItemConfig[] = [
  {
    label: "Tổng quan",
    href: "/dashboard",
    icon: <LayoutDashboard size={17} />,
    hint: "Doanh số, đơn hàng & mục tiêu",
  },
];

const PRODUCTION_ITEMS: NavItemConfig[] = [
  {
    label: "Thiết kế (Designs)",
    href: "/designs",
    icon: <Palette size={17} />,
    feature: "designs",
    hint: "Thư viện file in PNG/JPG theo store",
  },
  {
    label: "Thư viện Mockup",
    href: "/mockups",
    icon: <Image size={17} />,
    feature: "mockup_library",
    hint: "Phôi áo, màu sắc & vùng in",
  },
  {
    label: "Thay Mockup (Shopify)",
    href: "/mockups/replace",
    icon: <RefreshCw size={17} />,
    feature: "mockup_library",
    hint: "Đổi ảnh mockup trực tiếp lên Shopify, không đụng Printify",
  },
  {
    label: "Tạo Listing (Wizard)",
    href: "/wizard",
    icon: <Wand2 size={17} />,
    feature: "wizard",
    hint: "Ghép design → mockup → đăng Shopify & Printify",
  },
  {
    label: "Auto Queue",
    href: "/auto-queue",
    icon: <Zap size={17} />,
    feature: "wizard",
    hint: "Hàng đợi duyệt lô tự động & đồng bộ Lark/Trello",
  },
  {
    label: "Sản phẩm (Listings)",
    href: "/listings",
    icon: <ShoppingBag size={17} />,
    feature: "listings",
    hint: "Quản lý sản phẩm đã đăng & đồng bộ design",
  },
];

const OPERATIONS_ITEMS: NavItemConfig[] = [
  {
    label: "Cửa hàng (Stores)",
    href: "/stores",
    icon: <Store size={17} />,
    feature: "stores",
    hint: "Kết nối Shopify, Printify & cấu hình giá",
  },
  {
    label: "Auto Fulfill",
    href: "/auto-fulfill",
    icon: <Truck size={17} />,
    feature: "auto_fulfill",
    hint: "Xử lý đơn hàng tự động",
  },
  {
    label: "Fulfillment Hub",
    href: "/fulfillment",
    icon: <Truck size={17} />,
    feature: "fulfillment_hub",
    hint: "Quản lý đơn FFM, đẩy xưởng CKF/Merchize, InkHub & Tracking",
  },
  {
    label: "Hộp thư (Mailboxes)",
    href: "/mailboxes",
    icon: <Mail size={17} />,
    feature: "mailboxes",
    hint: "Hỗ trợ khách hàng tập trung",
  },
  {
    label: "AI Hub",
    href: "/ai-hub",
    icon: <Bot size={17} />,
    feature: "ai_hub",
    hint: "Trợ lý AI viết nội dung & phân tích",
  },
];

const INTEGRATION_ITEMS: NavItemConfig[] = [
  {
    label: "Printify",
    href: "/integrations/printify",
    icon: <Puzzle size={16} />,
    adminOnly: true,
    feature: "integrations",
  },
  {
    label: "Triple Whale",
    href: "/integrations/triple-whale",
    icon: <span style={{ fontSize: 15, lineHeight: 1 }}>🐋</span>,
    adminOnly: true,
    feature: "integrations",
  },
  {
    label: "InkHub Config",
    href: "/admin/inkhub",
    icon: <Settings size={16} />,
    adminOnly: true,
    feature: "inkhub_config",
  },
];

const ADMIN_ITEMS: NavItemConfig[] = [
  {
    label: "Nhân sự (Users)",
    href: "/admin/users",
    icon: <Users size={16} />,
    adminOnly: true,
    feature: "users",
  },
  {
    label: "Cài đặt AI",
    href: "/admin/ai-settings",
    icon: <Bot size={16} />,
    adminOnly: true,
    feature: "ai_settings",
  },
  {
    label: "Nhóm màu (Colors)",
    href: "/admin/color-groups",
    icon: <Palette size={16} />,
    adminOnly: true,
    feature: "stores",
  },
  {
    label: "Quản trị AI Hub",
    href: "/admin/ai-hub",
    icon: <Bot size={16} />,
    adminOnly: true,
    feature: "ai_hub",
  },
  {
    label: "Phân quyền (ACL)",
    href: "/admin/acl",
    icon: <Shield size={16} />,
    superAdminOnly: true,
  },
  {
    label: "Cấu hình Mailbox",
    href: "/admin/mailboxes",
    icon: <Mail size={16} />,
    adminOnly: true,
    feature: "mailboxes",
  },
];

const PAGE_META: Array<{ prefix: string; title: string; subtitle: string }> = [
  {
    prefix: "/dashboard",
    title: "Tổng quan",
    subtitle: "Theo dõi doanh số, đơn hàng & mục tiêu bán hàng",
  },
  {
    prefix: "/designs",
    title: "Thiết kế (Designs)",
    subtitle: "Quản lý thư viện file thiết kế theo từng cửa hàng",
  },
  {
    prefix: "/mockups/replace",
    title: "Thay Mockup (Shopify)",
    subtitle: "Đổi ảnh mockup trực tiếp lên Shopify, không ảnh hưởng Printify",
  },
  {
    prefix: "/mockups",
    title: "Thư viện Mockup",
    subtitle: "Quản lý phôi sản phẩm, màu sắc & vùng đặt design",
  },
  {
    prefix: "/wizard",
    title: "Tạo Listing (Wizard)",
    subtitle: "Quy trình chọn design, ghép mockup, viết SEO & đăng bán",
  },
  {
    prefix: "/auto-queue",
    title: "Auto Queue",
    subtitle: "Hàng đợi duyệt lô tự động, preflight & đồng bộ Lark/Trello",
  },
  {
    prefix: "/listings",
    title: "Sản phẩm (Listings)",
    subtitle: "Theo dõi trạng thái đăng bán, đồng bộ design & đơn hàng",
  },
  {
    prefix: "/stores",
    title: "Cửa hàng (Stores)",
    subtitle: "Kết nối Shopify, Printify và thiết lập mặc định cho từng store",
  },
  {
    prefix: "/fulfillment",
    title: "Fulfillment Hub",
    subtitle: "Điều phối đơn hàng, chọn xưởng, tracking & đối soát chi phí",
  },
  {
    prefix: "/auto-fulfill",
    title: "Auto Fulfill",
    subtitle: "Tự động đẩy đơn và đồng bộ InkHub",
  },
  {
    prefix: "/mailboxes",
    title: "Hộp thư (Mailboxes)",
    subtitle: "Quản lý hội thoại CSKH Gmail & theo dõi phản hồi",
  },
  {
    prefix: "/ai-hub",
    title: "AI Hub",
    subtitle: "Không gian làm việc trợ lý AI nội bộ",
  },
  {
    prefix: "/docs",
    title: "Tài liệu hướng dẫn",
    subtitle: "Hướng dẫn thiết lập ứng dụng & kết nối nền tảng",
  },
  {
    prefix: "/integrations",
    title: "Kết nối nền tảng",
    subtitle: "Quản lý tài khoản Printify, Triple Whale & InkHub",
  },
  {
    prefix: "/admin",
    title: "Quản trị hệ thống",
    subtitle: "Phân quyền, tài khoản nhân sự và cấu hình nâng cao",
  },
];

function resolvePageMeta(pathname: string) {
  return (
    PAGE_META.find((m) => pathname === m.prefix || pathname.startsWith(`${m.prefix}/`)) ?? {
      title: "VMG Tool Listing",
      subtitle: "Nền tảng tự động hóa Print-on-Demand",
    }
  );
}

function NavSectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-4 pt-4 pb-1.5">
      <span
        style={{
          fontSize: "0.6875rem",
          color: "rgba(255,255,255,0.4)",
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.08em",
        }}
      >
        {children}
      </span>
    </div>
  );
}

function NavItem({
  item,
  pathname,
  onNavigate,
}: {
  item: NavItemConfig;
  pathname: string;
  onNavigate: () => void;
}) {
  const isActive =
    pathname === item.href ||
    (pathname.startsWith(`${item.href}/`) &&
      !(item.href === "/mockups" && pathname.startsWith("/mockups/replace")));
  return (
    <Link
      href={item.href}
      title={item.hint || item.label}
      className={`nav-item ${isActive ? "active" : ""}`}
      onClick={onNavigate}
    >
      {item.icon}
      <span className="flex-1 truncate">{item.label}</span>
      {item.badge && (
        <span
          style={{
            fontSize: "0.625rem",
            padding: "1px 6px",
            borderRadius: "var(--radius-pill)",
            backgroundColor: isActive ? "rgba(22,51,0,0.15)" : "rgba(255,255,255,0.12)",
            fontWeight: 600,
            lineHeight: 1.6,
          }}
        >
          {item.badge}
        </span>
      )}
      {isActive && <ChevronRight size={14} style={{ opacity: 0.55 }} />}
    </Link>
  );
}

export default function AuthedShell({
  children,
  userRole,
  permissions,
}: {
  children: React.ReactNode;
  userRole: string;
  permissions: string[];
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [darkMode, setDarkMode] = useState(false);

  const isOnSystemRoute = pathname.startsWith("/admin") || pathname.startsWith("/integrations");
  const [systemMenuOpen, setSystemMenuOpen] = useState(isOnSystemRoute);

  const isMailboxRoute = pathname.startsWith("/mailboxes");
  const isAiHubRoute = pathname.startsWith("/ai-hub");

  const isSuperAdmin = userRole === "SUPER_ADMIN";
  const isAdminOrAbove = userRole === "ADMIN" || isSuperAdmin;
  const pageMeta = resolvePageMeta(pathname);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("vmg_theme");
      const isDark = saved === "dark";
      setDarkMode(isDark);
      document.documentElement.classList.toggle("dark", isDark);
    } catch {
      // ignore storage errors
    }
  }, []);

  function toggleTheme() {
    const next = !darkMode;
    setDarkMode(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      window.localStorage.setItem("vmg_theme", next ? "dark" : "light");
    } catch {
      // ignore
    }
  }

  function canSee(item: NavItemConfig): boolean {
    if (item.superAdminOnly && !isSuperAdmin) return false;
    if (item.adminOnly && !isAdminOrAbove) return false;
    if (item.href === "/stores" && permissions.includes("mockup_library")) return true;
    if (item.feature && !isSuperAdmin && !permissions.includes(item.feature)) return false;
    return true;
  }

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      toast.success("Đã đăng xuất");
      router.push("/login");
      router.refresh();
    } catch {
      toast.error("Có lỗi khi đăng xuất");
    } finally {
      setLoggingOut(false);
    }
  }

  if (pathname.startsWith("/auto-fulfill") || isAiHubRoute || isMailboxRoute) {
    return (
      <div
        className="flex h-screen overflow-hidden"
        style={{ backgroundColor: "var(--bg-primary)" }}
      >
        <aside
          className="w-14 flex-shrink-0 flex flex-col items-center pt-4 pb-4 gap-3"
          style={{
            backgroundColor: "var(--bg-sidebar)",
            borderRight: "1px solid var(--border-default)",
          }}
        >
          <div
            className="w-9 h-9 rounded-full flex items-center justify-center"
            style={{ backgroundColor: "var(--color-wise-green)" }}
          >
            <Sparkles size={16} style={{ color: "var(--color-wise-dark-green)" }} />
          </div>
          <Link
            href="/dashboard"
            className="w-9 h-9 rounded-full flex items-center justify-center transition-opacity hover:opacity-90"
            style={{ backgroundColor: "var(--color-wise-green)" }}
            aria-label="Quay về Dashboard"
            title="Quay về Dashboard"
          >
            <ArrowLeft size={16} style={{ color: "var(--color-wise-dark-green)" }} />
          </Link>
        </aside>
        <main className="flex-1 min-w-0 h-full">
          <AuthedUserProvider role={userRole}>{children}</AuthedUserProvider>
        </main>
      </div>
    );
  }

  const visibleProduction = PRODUCTION_ITEMS.filter(canSee);
  const visibleOperations = OPERATIONS_ITEMS.filter(canSee);
  const visibleIntegrations = isAdminOrAbove ? INTEGRATION_ITEMS.filter(canSee) : [];
  const visibleAdmin = isAdminOrAbove ? ADMIN_ITEMS.filter(canSee) : [];
  const hasSystemItems = visibleIntegrations.length > 0 || visibleAdmin.length > 0;
  const canCreateListing = isSuperAdmin || permissions.includes("wizard");

  return (
    <div className="flex min-h-screen" style={{ backgroundColor: "var(--bg-primary)" }}>
      {/* Mobile overlay */}
      {sidebarOpen && (
        <button
          aria-label="Đóng menu"
          className="fixed inset-0 z-40 lg:hidden"
          onClick={() => setSidebarOpen(false)}
          style={{ backgroundColor: "rgba(0,0,0,0.45)", border: 0, padding: 0 }}
          type="button"
        />
      )}

      {/* Sidebar */}
      <aside
        className={`sidebar fixed lg:sticky top-0 h-screen shrink-0 z-50 transition-transform duration-200 ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"
        }`}
      >
        {/* Brand */}
        <div className="flex items-center gap-2.5 px-4 mb-3">
          <div
            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
            style={{ backgroundColor: "var(--color-wise-green)" }}
          >
            <Sparkles size={16} style={{ color: "var(--color-wise-dark-green)" }} />
          </div>
          <div className="min-w-0">
            <div
              style={{
                fontWeight: 800,
                fontSize: "0.95rem",
                letterSpacing: "-0.02em",
                lineHeight: 1.2,
              }}
            >
              VMG Listing
            </div>
            <div style={{ fontSize: "0.6875rem", color: "rgba(255,255,255,0.45)" }}>
              POD Automation Suite
            </div>
          </div>
          <button
            aria-label="Đóng menu"
            className="lg:hidden ml-auto p-1 text-white/70 hover:text-white"
            onClick={() => setSidebarOpen(false)}
            type="button"
          >
            <X size={18} />
          </button>
        </div>

        {/* Navigation grouped by workflow */}
        <nav className="flex-1 overflow-y-auto space-y-0.5 pb-4">
          {CORE_OVERVIEW_ITEMS.map((item) => (
            <NavItem
              key={item.href}
              item={item}
              onNavigate={() => setSidebarOpen(false)}
              pathname={pathname}
            />
          ))}

          {visibleProduction.length > 0 && (
            <>
              <NavSectionLabel>Sản xuất &amp; Listing</NavSectionLabel>
              {visibleProduction.map((item) => (
                <NavItem
                  key={item.href}
                  item={item}
                  onNavigate={() => setSidebarOpen(false)}
                  pathname={pathname}
                />
              ))}
            </>
          )}

          {visibleOperations.length > 0 && (
            <>
              <NavSectionLabel>Vận hành &amp; CSKH</NavSectionLabel>
              {visibleOperations.map((item) => (
                <NavItem
                  key={item.href}
                  item={item}
                  onNavigate={() => setSidebarOpen(false)}
                  pathname={pathname}
                />
              ))}
            </>
          )}

          {/* Collapsible System / Admin section to keep daily workspace uncluttered */}
          {hasSystemItems && (
            <div className="pt-3">
              <button
                type="button"
                onClick={() => setSystemMenuOpen((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-1.5 text-left transition-colors hover:text-white/80"
                style={{
                  fontSize: "0.6875rem",
                  color: "rgba(255,255,255,0.45)",
                  fontWeight: 600,
                  textTransform: "uppercase",
                  letterSpacing: "0.08em",
                  background: "transparent",
                  border: 0,
                  cursor: "pointer",
                }}
              >
                <span>Kết nối &amp; Quản trị</span>
                {systemMenuOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>

              {systemMenuOpen && (
                <div className="mt-1 space-y-0.5">
                  {visibleIntegrations.map((item) => (
                    <NavItem
                      key={item.href}
                      item={item}
                      onNavigate={() => setSidebarOpen(false)}
                      pathname={pathname}
                    />
                  ))}
                  {visibleAdmin.map((item) => (
                    <NavItem
                      key={item.href}
                      item={item}
                      onNavigate={() => setSidebarOpen(false)}
                      pathname={pathname}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </nav>

        {/* Footer: Role + Logout */}
        <div
          className="mt-auto pt-3 px-2.5 space-y-1.5"
          style={{ borderTop: "1px solid rgba(255,255,255,0.08)" }}
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[11px] text-white/45">
            <span>Vai trò</span>
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-white/80">
              {userRole}
            </span>
          </div>
          <button
            className="nav-item w-full"
            disabled={loggingOut}
            onClick={handleLogout}
            style={{ color: "rgba(255,255,255,0.58)", margin: 0 }}
            type="button"
          >
            <LogOut size={16} />
            <span>{loggingOut ? "Đang xuất..." : "Đăng xuất"}</span>
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 min-w-0 flex flex-col">
        {/* Clean Contextual Glass Topbar (Desktop + Mobile) */}
        <header
          className="sticky top-0 z-30 flex items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 py-3 backdrop-blur-md"
          style={{
            backgroundColor: "color-mix(in srgb, var(--bg-surface) 84%, transparent)",
            borderBottom: "1px solid var(--border-default)",
          }}
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              aria-label="Mở menu"
              className="p-1.5 lg:hidden"
              onClick={() => setSidebarOpen(true)}
              style={{
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-default)",
                background: "var(--bg-surface)",
                color: "var(--text-primary)",
              }}
              type="button"
            >
              <Menu size={18} />
            </button>
            <div className="min-w-0">
              <div
                className="truncate"
                style={{
                  fontWeight: 700,
                  fontSize: "0.95rem",
                  color: "var(--text-primary)",
                  lineHeight: 1.25,
                }}
              >
                {pageMeta.title}
              </div>
              <div
                className="hidden sm:block truncate"
                style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}
              >
                {pageMeta.subtitle}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {canCreateListing && !pathname.startsWith("/wizard") && (
              <Link
                href="/wizard"
                className="btn-primary btn-sm"
                style={{ textDecoration: "none" }}
              >
                <Plus size={14} />
                <span className="hidden sm:inline">Tạo Listing</span>
              </Link>
            )}
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={darkMode ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"}
              title={darkMode ? "Giao diện sáng" : "Giao diện tối"}
              className="btn-secondary btn-sm"
              style={{ padding: "0.4rem 0.55rem" }}
            >
              {darkMode ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </header>

        {/* Page content */}
        <div
          className={
            isMailboxRoute
              ? "p-5 lg:p-7 w-full max-w-none min-w-0"
              : "p-5 lg:p-7 w-full max-w-7xl mx-auto"
          }
        >
          <TokenExpiredBanner />
          <AuthedUserProvider role={userRole}>{children}</AuthedUserProvider>
        </div>
      </main>
    </div>
  );
}

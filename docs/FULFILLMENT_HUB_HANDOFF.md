# Fulfillment Hub (`/fulfillment`) — Handoff & Dev Guide

Tài liệu đóng gói toàn bộ kiến trúc, cấu trúc file, DB schema, cấu hình kết nối và roadmap tiếp theo để tiếp tục phát triển module **Fulfillment Hub** trên máy tính khác.

---

## 1. Tổng quan đã hoàn thành (đã merge vào `main` & deploy VPS)

Module `/fulfillment` thay thế **Tool FF** (`1J4kIJu3KGoISKTYYrQqPB3UAnKrt1e5YYuaRjBB8Ktw`) và **VMG SHOPIFY FFM 2026** (`1gT-ANPNZvNiFMWTAUHwfj8vVjS93VPt0Yxzo4K6NxXc`) trên nền Web (Next.js + PostgreSQL/Prisma + Redis lock), giữ nguyên Designer làm việc trên `Sheet Custom` qua `CustomDesignAdapter`.

### Các tính năng đã live:
1. **FFM Master (`/fulfillment`, tab `Đơn hàng`)**:
   - Giao diện **Grouped Order Cards** (Đơn cha → Các dòng item con), mặc định mở hàng đợi **Cần FF (Chưa Done)** (`NEW`, `ROUTED`, `PENDING`, `HAS_ISSUE`), sắp xếp ưu tiên đơn chưa Done lên đầu.
   - Hiển thị **ảnh thumbnail 48×48 từ Shopify CDN** (`?width=120`, `loading="lazy"`), tiến độ item (`X/Y item đã FF`), badge **`Chia N xưởng`**, badge **`Thiếu item Printify/InkHub`**, và **Tổng Cost đơn**.
   - **Tách dòng (`✂ Tách dòng`)** cho item có `quantity >= 2` để đẩy từng cái sang xưởng tối ưu giá, giữ nguyên đối soát tổng SL với `shopifyTotalQty`.
   - Sửa inline có Optimistic Locking (`version`) cho Xưởng FF, Trạng thái, Cost (`$`), Issue Tag, Ghi chú xưởng + Bulk Update nhiều dòng.
   - **Preview & Commit kéo đơn mới từ Shopify** + **Tạo đơn Reship / Manual / Sample**.
2. **Đồng bộ Live & Cost (`src/lib/fulfillment/cost-sync.ts`)**:
   - **Sync InkHub Live**: Gọi thẳng API live InkHub (`src/lib/inkhub/orders-client.ts` + `normalizeInkhubOrderCosts`), tự cập nhật Xưởng FF, Trạng thái (`FF_DONE` / `TRACKING_UPDATED`), Tracking, Cost (`baseCost`, `shippingCost`, `totalCost`) và tự gắn tag `MISSING_ITEM_SYNC` nếu InkHub nhận ít item hơn Shopify.
   - **Sync Cost CKF (Cột Y — `Total amount`)**: Đọc trực tiếp từ tab CKF của từng store (`1A. TM`, `1B. YM`, `1C. TLL`).
   - **Sync Cost Merchize Direct API**: Kéo cost các đơn FF trực tiếp trên Merchize (không qua InkHub) bằng `Merchize Access Token` lưu mã hóa trong DB.
3. **Báo cáo Cost theo tháng (tab `Báo cáo Cost`)**:
   - Tổng hợp Cost theo **Store** và theo **Xưởng FF**, KPI hoàn thiện dữ liệu, bảng **Các dòng thiếu Cost cần check lại** (nhập `$` + Enter để lưu ngay), và nút **Export CSV** cho kế toán.
4. **4 luồng Tool FF giữ nguyên logic chuẩn**:
   - **CKF Push** (preview phiên riêng theo user + đẩy sang Sheet CKF + tự đổi `FF_DONE`).
   - **Merchize & Custom** (B1 đẩy `Sheet Custom` cho Designer qua `GoogleSheetCustomAdapter`, B2 đẩy `FF Merchize`, B3 đồng bộ `Whole Order → FF_DONE`).
   - **InkHub Sync** (đọc DB hoặc paste TSV).
   - **Tracking Sync** (Yanwen / 17TRACK + duyệt đẩy tracking lên Shopify).
5. **Tab Cấu hình (`SettingsTab.tsx`)**:
   - Kết nối Google Service Account JSON (mã hóa DB) + Test 4 Sheet + cấu hình 17TRACK & Merchize Access Token.
   - **Import 1 chạm từ Sheet `VMG SHOPIFY FFM 2026`** (idempotent, chạy lại không trùng, tự gom continuation rows, chuẩn hóa tên xưởng).
   - **Cấu hình 7 Store** (`BT`, `GT`, `MC`, `NLL`, `TLL`, `TM`, `YM`): liên kết trực tiếp Store có sẵn từ `/stores` hoặc nhập Domain/Client ID/Secret/Static Token + nút Test Shopify.
   - Danh mục **Xưởng FF chuẩn hóa** (`BEEFUL`, `MERCHIZE`, `PRINTIFY`, `CKF`, `DREAMSHIP`, `CJDROPSHIPPING`) + **Bảng Mapping Merchize SKU**.

---

## 2. Cấu trúc Database & Migrations (Additive-only, 0 conflict)

- `prisma/migrations/20261210135000_add_fulfillment_hub/migration.sql`
- `prisma/migrations/20261210171500_add_ffm_costs_audit_images/migration.sql`

9 bảng `ffm_*` trong `prisma/schema.prisma`:
- `ffm_factories` — Danh mục xưởng chuẩn + aliases tự nhận diện
- `ffm_store_configs` — Cấu hình 7 store (Shopify link/token, tab CKF/Custom/Merchize, InkHub aliases)
- `ffm_google_credentials` — Service Account JSON, 17TRACK key, Merchize API token (đều mã hóa AES-GCM) + 4 Sheet IDs
- `ffm_orders` — Đơn cha (có `shopifyTotalQty`, `orderMonth`, `orderKind`: `NORMAL|RESHIP|MANUAL|SAMPLE`)
- `ffm_order_items` — Dòng con (có `imageUrl`, `baseCost`, `shippingCost`, `totalCost`, `costSource`, `splitFromItemId`, `issueTag`, `version`)
- `ffm_preview_batches` — Phiên preview riêng theo user (không ghi đè nhau)
- `ffm_tracking_queue` — Hàng đợi Yanwen / 17TRACK
- `ffm_merchize_sku_rules` — Quy tắc map Merchize SKU theo Store / Loại SP / Personalized / Size
- `ffm_sync_logs` — Nhật ký đồng bộ

---

## 3. Bản đồ Source Code chính

### Core Logic (`src/lib/fulfillment/`)
- `constants.ts` — Danh sách 6 xưởng chuẩn, 7 store mặc định, labels trạng thái & issue tag
- `normalize.ts` & `normalize.test.ts` — Chuẩn hóa mã đơn, parse variant/size/color, resolve factory aliases, phân loại Reship
- `lock.ts` — Redis distributed lock (fallback in-memory)
- `google-sheets.ts` — Zero-dep Google Service Account RS256 JWT client
- `bootstrap.ts` — Auto-seed defaults + lấy tenant Sheets client
- `auth.ts` — Guard quyền `fulfillment_hub` / `fulfillment_config` + audit log
- `shopify.ts` & `shopify-sync.ts` — Client Shopify (tái sử dụng token từ `/stores` hoặc OAuth/Static riêng) + kéo đơn kèm `image { url }` & `shopifyTotalQty`
- `legacy-import.ts` & `legacy-import.test.ts` — Importer đọc `VMG SHOPIFY FFM 2026` (gộp continuation rows, idempotent)
- `cost-sync.ts` — Sync InkHub Live + Sync Cost CKF (cột Y) + Sync Cost Merchize API + Monthly Cost Report
- `custom-adapter.ts` — Interface `CustomDesignAdapter` (`GoogleSheetCustomAdapter`, sẵn sàng đổi sang DB sau này)
- `ckf-push.ts`, `merchize-push.ts`, `inkhub-sync.ts`, `tracking-sync.ts` — 4 workflow Tool FF

### API Routes (`src/app/api/fulfillment/`)
- `orders/route.ts` (`GET`, `POST`)
- `items/[id]/route.ts` (`PATCH` optimistic lock + inline cost)
- `items/[id]/split/route.ts` (`POST` tách dòng SL >= 2)
- `items/bulk-update/route.ts` (`POST`)
- `costs/route.ts` (`GET` báo cáo tháng, `POST` sync `inkhub_live` | `ckf_sheet` | `merchize_api`)
- `sync/shopify/route.ts`, `import-legacy/route.ts`
- `ckf/route.ts`, `merchize/route.ts`, `inkhub/route.ts`, `tracking/route.ts`
- `factories/route.ts`, `stores/route.ts`, `merchize-skus/route.ts`, `google-config/route.ts`, `logs/route.ts`

### UI (`src/app/(authed)/fulfillment/`)
- `page.tsx`, `types.ts`
- `FulfillmentHubClient.tsx` — Shell + Tab Đơn hàng (Grouped Order Cards)
- `CostReportTab.tsx` — Tab Báo cáo Cost tháng + kiểm tra thiếu cost
- `WorkflowTabs.tsx` — Tabs CKF Push, Merchize & Custom, InkHub Sync, Tracking Sync
- `SettingsTab.tsx` — Tab Cấu hình (Google Bridge, Merchize Token, Import Legacy, Xưởng, 7 Store, Merchize SKUs)

---

## 4. Setup nhanh trên máy tính ở nhà

```bash
# 1. Kéo code mới nhất (từ origin hoặc company)
git fetch --all
git checkout main
git pull --ff-only

# (Nếu muốn làm trên nhánh feature riêng)
git checkout -b feat/fulfillment-next

# 2. Cài dependencies & generate Prisma Client
pnpm install
pnpm prisma generate

# 3. Chạy migration DB local (nếu dùng DB local)
pnpm prisma migrate deploy

# 4. Chạy dev server
pnpm dev
```

### Lệnh verify trước khi commit/deploy (bắt buộc theo `AGENTS.md`)
```bash
pnpm exec vitest run src/lib/fulfillment
pnpm exec biome check --write src/lib/fulfillment src/app/api/fulfillment "src/app/(authed)/fulfillment"
pnpm exec next build
```

> **Lưu ý bảo mật**: Các bí mật (Google Service Account JSON `vmg-fulfillment-hub@vietminhglobal.iam.gserviceaccount.com`, Shopify tokens, Merchize token) **đã được lưu mã hóa trực tiếp trong PostgreSQL trên Production** — không lưu file key vào git.

---

## 5. Backlog gợi ý phát triển tiếp ở nhà

1. **Cron tự động nền (BullMQ / Worker)**: Tự chạy `syncInkhubLiveToFfm` mỗi 15–30 phút và `syncCkfCostsFromSheet` mỗi vài giờ để nhân viên không cần bấm tay.
2. **Backfill ảnh Shopify & `shopifyTotalQty` cho đơn cũ import từ Sheet**: Thêm nút "Làm giàu ảnh & SL từ Shopify" cho các đơn tháng 12 đã import từ Sheet (vì Sheet cũ không có URL ảnh Shopify).
3. **Tinh chỉnh payload Merchize Direct API**: Kiểm tra response thực tế của endpoint Merchize sau khi nhập token để map chính xác 100% trường `base_cost` / `shipping_cost` / `fulfillment_cost` theo tài khoản của bạn.
4. **Sửa nhanh các đơn đã import trước đó bị gắn nhầm `Reship`** (nhóm mã `RN-xxxxx-xxxxx` trước khi fix regex `RESHIP_ORDER_RE` — có thể chạy 1 câu SQL update nhẹ `order_kind = 'NORMAL'` cho các mã dạng `R[A-Z0-9]-\d+-\d{4,}`).
5. **Phase 2 (sau này)**: Chuyển Designer từ `Sheet Custom` lên Web bằng cách viết `DbCustomAdapter` thay cho `GoogleSheetCustomAdapter` (không cần sửa logic Merchize).

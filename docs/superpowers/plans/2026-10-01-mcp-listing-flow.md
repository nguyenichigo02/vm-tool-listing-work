# Plan: MCP Listing Flow cho ChatGPT + Google Sheets + Printify/Shopify

**Trạng thái:** v2 — đã chốt quyết định, chờ duyệt trước khi code
**Phạm vi:** Flow mới, chạy song song với flow Wizard hiện tại
**Mục tiêu:** ChatGPT đọc Google Sheet, map từng dòng về contract chuẩn, gọi Listing MCP của repo để tạo listing đầy đủ trên Printify + Shopify, theo lô.

---

## 0. Quyết định đã chốt

| # | Vấn đề | Quyết định |
|---|---|---|
| D1 | Ảnh design/mockup lấy từ đâu | Link Google Drive **public** ("anyone with link"). Backend tự tải. |
| D2 | Chạy lại một dòng đã list | **Không list lại, không update.** Dòng đã DONE thì skip. Sheet có cột "done" để người xem; backend là nguồn sự thật. |
| D3 | Khóa định danh một dòng | **Title** (chuẩn hóa) trong phạm vi `tenant + store`. ChatGPT tự map header → contract. |
| D4 | Cấu hình Printify (blueprint, provider, variants, placement, giá) | MCP **tự tìm template có sẵn** trong store theo loại sản phẩm Sheet ghi. Không có template khớp → lỗi "tạo template trên web trước". Sheet không cần cột template. |
| D5 | Auth | MCP auth dựa trên account login web; user tự xác thực khi connect từ ChatGPT (OAuth). |
| D6 | Batch | Có. Preview + confirm + publish theo lô. |
| D7 | Giá | Cột giá trong Sheet (nếu có) áp **một giá cho mọi size**; không có thì dùng giá mặc định của template. |
| D8 | Agent | Chỉ ChatGPT. |
| D9 | Tái dùng publish worker | **Cách 2:** MCP tạo `WizardDraft` + `Listing` nội bộ đánh dấu `source = MCP`. `src/lib/publish/worker.ts` giữ nguyên. |
| D10 | Nhiều loại sản phẩm, không chỉ áo | Template phải được **bật cho MCP** (`mcpEnabled`) mới dùng được. Matcher chỉ tìm trong template đã bật. Mỗi template có thêm `mcpAliases` để map tên loại sản phẩm trong Sheet. |
| D11 | Sản phẩm thêu (embroidery) | **Không hỗ trợ ở v1.** Repo chưa có xử lý riêng cho thêu; template thêu không được bật `mcpEnabled`. |
| D12 | Media Shopify | Mặc định: ảnh từ Sheet đứng đầu, sau đó là mockup của template (giống store đang làm). Có tùy chọn chỉ dùng ảnh Sheet. |
| D13 | Bật dần theo nhóm sản phẩm | Mỗi nhóm sản phẩm phải chạy pass một listing end-to-end trên store test rồi mới bật `mcpEnabled` cho store thật. |

### Khảo sát store thật: thefaithwithin.store (2026-10-01)

Dữ liệu từ `/products.json` công khai: **147 sản phẩm**, vendor đều là Printify.

| Shopify product type | Số SP | Option | Variant tối đa | Ghi chú |
|---|---|---|---|---|
| T-Shirt | 116 | Size × Color (có SP xếp Color × Size) | 100 | Gồm **2 blueprint khác nhau**: tee thường (XS–2XL) và Oversized/Boxy (XS–3XL, bảng màu khác). Cùng product type nên **không** dùng product type của Shopify để chọn template được. |
| Hoodie | 18 | Size × Color | 100 | S–3XL |
| Bags | 9 | Color × Size | **1** | Tote, 1 variant (Natural, 15"×16") |
| Hats | 4 | Color × Size | 6 | Có **thêu** (Embroidered Hat, Embroidered Bucket Hat), màu 2 tông "White / Black", One size |

Các điểm khác rút ra:
- **Giá:** có SP một giá (29.99) và có SP giá theo size (16.47 → 25.03). Khớp D7: Sheet có giá → một giá; không có → giá theo size của template.
- **Media:** SP trộn mockup của Printify (`.png`) với ảnh custom (`_custom.jpg`); số ảnh mỗi SP từ 1 đến 85. → D12.
- **Collections:** `t-shirt`, `hoodies`, `oversized-boxy`, `accessories`, `best-seller`. Collection từ Sheet phải map vào collection có sẵn; MCP không tự gán `best-seller`.
- Size không phải size áo (tote `15" x 16"`, `One size`) được code xử lý bằng fallback xếp cuối (`SIZE_ORDER` trong `src/lib/printify/variant-catalog.ts`, `APPAREL_SIZE_ORDER` trong `src/lib/publish/shopify-post-sync.ts`). Cần test thật cho từng nhóm (D13).
- Chưa kiểm tra được DB production xem store này đã có template cho từng nhóm chưa → **điều kiện tiên quyết** ở Phase 0.

---

## 1. Kiến trúc

```text
ChatGPT ── Google Sheets connector (đọc Sheet, map header)
   │
   └── Listing MCP (HTTPS, OAuth theo account web)
          │
          ├─ validate / preview (read-only)
          │     ├─ Drive resolver: tải + kiểm tra ảnh
          │     ├─ Template matcher: loại sản phẩm → StoreMockupTemplate
          │     └─ Done-check: Title đã list chưa
          │
          └─ publish (cần confirm token)
                ├─ tạo WizardDraft(source=MCP) + design + media
                ├─ enqueueDraftPublish()  ← service tách từ route Wizard
                │     ├─ variant preflight
                │     ├─ Shopify variant quota gate + advisory lock
                │     └─ tạo Listing + PublishAttempt + PublishJob
                └─ publish worker hiện có (KHÔNG sửa)
                      → Printify → Shopify sync → post-sync media/verify
```

### Vai trò

- **ChatGPT:** đọc Sheet, hiểu header, map mỗi dòng về contract, gọi tool, báo kết quả cho user, đánh dấu cột done (nếu connector ghi được; không thì đưa danh sách để user tự tick).
- **Listing MCP:** auth, validate, preview, confirm, tạo draft nội bộ, enqueue, trả trạng thái.
- **Backend hiện có:** template, variant catalog, quota gate, publish worker, Shopify post-sync.

---

## 2. Bắt buộc không ảnh hưởng flow cũ

### Giữ nguyên

- UI Wizard, `/api/wizard/...` (behavior), mockup worker, `src/lib/publish/worker.ts`.
- Retry, idempotency, quota gate, post-publish verification của flow cũ.
- Listing/mockup đã tồn tại.

### Thay đổi chạm vào code cũ (tối thiểu, có test)

| Thay đổi | Lý do | Rủi ro |
|---|---|---|
| Thêm `WizardDraft.source` (enum `WIZARD` \| `MCP`, default `WIZARD`) | Phân biệt draft MCP | Thấp — cột mới có default |
| Thêm `Listing.source`, `sourceRunItemId` (nullable) | Audit truy ngược về Sheet | Thấp |
| Thêm `StoreMockupTemplate.mcpEnabled` (default `false`), `mcpAliases` + công tắc trong trang sửa template | Chỉ template đã kiểm mới dùng cho MCP; phân biệt tee thường / oversized | Thấp — cột mới có default, Wizard không đọc |
| Lọc `source = WIZARD` ở danh sách draft Wizard (`src/lib/wizard/state.ts:667`) và các query liệt kê draft khác (analytics, cleanup) | Draft MCP không lộ ra UI Wizard | Thấp — cần rà hết query `wizardDraft.findMany/count` |
| Tách thân route `src/app/api/wizard/drafts/[id]/publish/route.ts` (714 dòng: preflight, quota, advisory lock, tạo Listing/Attempt/Job) thành service `enqueueDraftPublish()` dùng chung | MCP phải đi **cùng** quota gate + lock, không được đi đường riêng | Trung bình — refactor thuần, route gọi lại service, test hiện có phải pass nguyên |

Không có thay đổi nào khác vào code Wizard.

---

## 3. Input contract (một dòng)

ChatGPT map header Sheet về contract này. MCP không phụ thuộc tên cột.

```json
{
  "row_ref": "Tab1!12",
  "product": {
    "title": "Faithful Teacher, Favored by God",
    "description": "...",
    "tags": ["teacher", "faith"],
    "collections": [],
    "price_usd": 24.99
  },
  "product_type": "Gildan 18000 Crewneck Sweatshirt",
  "colors": ["Black", "White"],
  "sizes": ["S", "M", "L", "XL"],
  "assets": [
    { "url": "https://drive.google.com/file/d/<id>/view", "role": "design", "view": "front" },
    { "url": "https://drive.google.com/file/d/<id>/view", "role": "design", "view": "back" },
    { "url": "https://drive.google.com/file/d/<id>/view", "role": "shopify_media" }
  ]
}
```

Batch: `{ "store_id": "...", "spreadsheet_ref": "<spreadsheet-id>:<tab>", "rows": [ ... ] }`.

### Quy tắc từng field

- **`title`** — bắt buộc, là khóa (D3). Chuẩn hóa: trim, gộp khoảng trắng, lowercase → `titleKey`.
- **`product_type`** — dùng để tìm template (D4, D10). Matcher chỉ xét template có `mcpEnabled = true` của store, so (đã chuẩn hóa) với `mcpAliases`, `name`, `blueprintTitle`. Ưu tiên khớp chính xác alias. 0 kết quả → lỗi `TEMPLATE_NOT_FOUND`; >1 kết quả → lỗi `TEMPLATE_AMBIGUOUS` kèm danh sách để ChatGPT/user chọn lại. Ví dụ: alias `T-Shirt`, `Tee` → template tee thường; alias `Oversized`, `Boxy` → template Oversized; không có alias chung cho cả hai.
- **`colors`, `sizes`** — tùy chọn. Bỏ trống → dùng preset của template (`enabledSizesByColor`, `enabledVariantIds`). Có giá trị → phải là tập con của template; tên không khớp → lỗi, không đoán.
- **`price_usd`** — tùy chọn. Có → áp cho mọi size (ghi vào `priceBySizeOverride`). Không có → `priceBySizeDefault` / `basePriceUsd` của template.
- **`description`, `tags`, `collections`** — tùy chọn; trống → mặc định template (`defaultTags`, `defaultCollections`).
- **`row_ref`** — chỉ để audit/báo lỗi theo dòng, **không** dùng làm khóa.

### Asset roles

- `design` — artwork gốc gửi Printify; `view` = `front` | `back` | ... theo print area của template. Bắt buộc ít nhất một.
- `shopify_media` — ảnh final upload lên Shopify, giữ đúng thứ tự truyền vào, không composite lại.
- `reference` — bỏ qua, không upload.

Thứ tự media trên Shopify (D12), chọn ở cấp batch bằng `media_mode`:
- `sheet_then_template` (mặc định): ảnh `shopify_media` đúng thứ tự Sheet, sau đó mockup do template tạo.
- `sheet_only`: chỉ ảnh từ Sheet; dòng không có `shopify_media` → lỗi.
- Dòng không có `shopify_media` (ở `sheet_then_template`) → chỉ dùng mockup của template, giống Wizard.

Việc worker có ghép được ảnh custom + mockup template trong một listing hay không phải chốt ở Phase 1. Nếu không được mà không sửa worker → v1 chỉ hỗ trợ `sheet_only` và "chỉ template".

Ảnh "mockup trắng" tùy ý từ Sheet **không hỗ trợ ở v1** (không có thông tin vùng đặt design) → trả `needs_review`.

`view` của design phải là print area mà template có (`printAreasByView`). Template chỉ có front (tote, hat) mà Sheet gửi back → lỗi `VIEW_NOT_SUPPORTED`, không bỏ qua im lặng.

---

## 4. Drive resolver (D1)

- Chấp nhận các dạng link: `/file/d/<id>/...`, `open?id=<id>`, `uc?id=<id>`; trích `fileId` → tải qua URL download trực tiếp.
- **Allowlist host:** `drive.google.com`, `drive.usercontent.google.com`, `docs.google.com`. Redirect chỉ được theo trong allowlist. Mọi host khác → từ chối (chống SSRF).
- Kiểm tra: HTTP 200, magic bytes PNG/JPEG/WebP, **không phải HTML** (file private/bị chặn trả HTML đăng nhập), kích thước ≤ giới hạn cấu hình (đề xuất 50MB), đọc được kích thước pixel.
- Lỗi phân loại rõ để ChatGPT báo user: `DRIVE_NOT_PUBLIC`, `DRIVE_NOT_IMAGE`, `DRIVE_TOO_LARGE`, `DRIVE_RATE_LIMITED`.
- Cache theo `fileId + sha256` vào storage hiện có (`getStorage()`): tải ở bước preview, publish dùng lại, không tải lần hai.
- Batch tải tuần tự/giới hạn song song nhỏ để tránh Drive giới hạn lượt tải.
- Cảnh báo (không chặn): design độ phân giải thấp so với print area của template; cùng một `fileId` dùng cho cả design và shopify_media.

---

## 5. Done / skip / retry (D2, D3)

Bảng mới `McpListingItem`, unique `(tenantId, storeId, titleKey)`:

| Trạng thái item | Gọi lại cùng Title |
|---|---|
| `DONE` | Skip, trả `already_listed` + link product |
| `PUBLISHING` / `SCHEDULED` (quota) | Không tạo mới, trả trạng thái hiện tại |
| `FAILED` / `PARTIAL_FAILURE` | Retry trên **cùng** listing/draft (retry hiện có của worker), không tạo product mới |
| Chưa có | Tạo mới |

Thêm:
- Title trùng nhau **trong cùng một batch** → từ chối các dòng trùng, báo `DUPLICATE_TITLE_IN_BATCH`.
- Title trùng với listing đã có trong store do **Wizard** tạo → `needs_review` (tránh list trùng sản phẩm đã đăng tay).
- Đổi Title của dòng đã DONE = sản phẩm mới. Ghi rõ trong hướng dẫn cho user.
- MCP trả về danh sách dòng DONE sau mỗi lần publish để ChatGPT tick cột done (hoặc đưa user tự tick nếu connector chỉ đọc).

---

## 6. MCP tools

| Tool | Loại | Mô tả |
|---|---|---|
| `listing_list_stores` | read | Store user có quyền (theo token) |
| `listing_list_templates` | read | Template của store: tên, blueprint, màu/size preset, giá mặc định — để ChatGPT map `product_type` |
| `listing_batch_preview` | read | Validate + resolve Drive + match template + done-check cho tối đa N dòng (đề xuất 50). Trả kết quả từng dòng (`ok` / `skip` / `error` / `needs_review`), tổng variant dự kiến, ảnh hưởng quota, và **`confirm_token`** |
| `listing_batch_publish` | write | Nhận `batch_id` + `confirm_token`. Chỉ publish các dòng `ok`. **Bất đồng bộ:** enqueue rồi trả ngay |
| `listing_batch_status` | read | Trạng thái từng dòng: `queued` / `scheduled` (quota, kèm giờ dự kiến) / `publishing` / `done` / `failed` + lý do |
| `listing_retry` | write | Retry các dòng `failed` trong batch, idempotent theo mục 5 |

Không có tool single-row riêng: một dòng = batch 1 phần tử.

### Confirm token

- Gắn với `tenant + user + batch_id + fingerprint` của toàn bộ payload các dòng `ok`, hết hạn sau 30 phút.
- Payload thay đổi sau preview → token không khớp → từ chối, buộc preview lại.
- Đảm bảo không có external write nào xảy ra nếu chưa qua preview, kể cả khi ChatGPT tự gọi publish.

---

## 7. Luồng publish một dòng (bên trong `listing_batch_publish`)

1. Khóa item theo `(tenantId, storeId, titleKey)`; kiểm tra lại trạng thái (mục 5).
2. Tạo `Design` từ ảnh design đã cache.
3. Tạo `WizardDraft(source=MCP)`: `storeId`, `templateId` (từ matcher), `aiContent` (title/description/tags), `enabledSizesByColor`/màu, `priceBySizeOverride`, collections, draft designs theo view.
4. Media:
   - có `shopify_media` → tạo mockup job + images ở trạng thái hoàn tất từ ảnh đã cache, đúng thứ tự;
   - không có → chạy pipeline mockup của template như Wizard, chờ xong mới sang bước 5 (item ở trạng thái `rendering`).
5. Gọi `enqueueDraftPublish()`: preflight variant → quota gate (`NOW` / `SCHEDULE` / `TOO_LARGE`) → tạo Listing (`source=MCP`) + PublishAttempt + PublishJob.
6. Worker hiện có chạy: Printify → Shopify sync → `repairAndVerifyShopifyPostSync` (media, variants, SKU).
7. Cập nhật item `DONE` / `FAILED` theo trạng thái listing; ghi audit.

`TOO_LARGE` (vượt quota ngày) → dòng `error`, không enqueue.

---

## 8. Auth (D5)

- ChatGPT connector dùng OAuth → web cần thêm vai trò **OAuth authorization server** tối thiểu:
  - metadata `.well-known` (authorization server + protected resource),
  - trang `/oauth/authorize` dùng session login hiện có (`src/lib/auth/session.ts`), màn hình đồng ý chọn store được phép,
  - endpoint token (authorization code + PKCE, refresh token),
  - đăng ký client (dynamic client registration nếu ChatGPT yêu cầu).
- Token mang `tenantId`, `userId` (để ghi `createdBy`), danh sách `storeId` được phép, scope `listing:read` / `listing:write`.
- Trang settings: xem và thu hồi kết nối MCP.
- Secret Printify/Shopify không bao giờ trả về ChatGPT; log chỉ ghi ID an toàn.
- **Cần xác minh khi bắt đầu Phase 5:** yêu cầu OAuth hiện tại của ChatGPT connector (DCR, scope, redirect URI), timeout một tool call, cách ChatGPT hỏi xác nhận với tool write.

---

## 9. Schema mới

- `WizardDraft.source` (enum, default `WIZARD`).
- `StoreMockupTemplate.mcpEnabled` (boolean, default `false`), `StoreMockupTemplate.mcpAliases` (string[], default `[]`). Thêm cột có default → Wizard không bị ảnh hưởng. UI: một công tắc + ô alias trong trang sửa template.
- `Listing.source` (nullable/enum), `Listing.sourceRunItemId` (nullable).
- `McpListingBatch`: id, tenantId, userId, storeId, spreadsheetRef, confirmTokenHash, fingerprint, expiresAt, createdAt.
- `McpListingItem`: id, batchId, tenantId, storeId, titleKey, title, rowRef, status, normalizedInput (JSON), errorCode, errorDetail, wizardDraftId, listingId, timestamps. Unique `(tenantId, storeId, titleKey)`.
- `McpAssetCache`: driveFileId, sha256, storageKey, mime, width, height, bytes.
- Bảng OAuth: client, authorization code, access/refresh token (hash).

---

## 10. Phases

### Phase 0 — Boundary & schema
- **Tiên quyết:** liệt kê template hiện có của store thefaithwithin trên production; tạo template còn thiếu cho từng nhóm: tee thường, Oversized/Boxy, Hoodie, Tote (Hats thêu để sau — D11).
- Migration các field/bảng ở mục 9 (kể cả `mcpEnabled`, `mcpAliases`).
- Lọc `source = WIZARD` ở mọi query liệt kê draft (rà `wizardDraft.findMany/count/...`).
- Test: draft MCP không xuất hiện trong UI Wizard, analytics, cleanup.

### Phase 1 — Tách `enqueueDraftPublish()` + chốt "draft shape"
- Tách thân route publish Wizard thành service; route gọi lại service. **Toàn bộ test hiện có phải pass, không đổi behavior.** Deploy riêng PR này và theo dõi trước khi làm tiếp.
- Ghi tài liệu "draft shape tối thiểu" mà route + worker cần (aiContent, design, draft designs, mockup job/images, template, store) — dựa trên code và test hiện có, kiểm chứng bằng test tạo draft headless rồi chạy qua worker với client Printify/Shopify giả.
- Chốt khả năng ghép ảnh custom + mockup template trong một listing (D12) với `mockupSourceMode` hiện có (`AUTO` / `TEMPLATE_PRINTIFY` / `DRAFT_CUSTOM`).

### Phase 2 — Read-only tools
- Drive resolver + cache, template matcher, done-check.
- `listing_list_stores`, `listing_list_templates`, `listing_batch_preview` (+ confirm token).
- Chạy MCP cục bộ với token dev (chưa OAuth), test bằng MCP inspector.

### Phase 3 — Publish với media final
- `listing_batch_publish`, `listing_batch_status`, `listing_retry`.
- Chỉ hỗ trợ dòng có `shopify_media`.
- Test end-to-end trên **store test** theo ma trận nhóm sản phẩm (D13), mỗi ô một listing:

  | Nhóm | Điểm cần kiểm |
  |---|---|
  | Tee thường | front + back, nhiều màu × size, một giá |
  | Oversized/Boxy | match đúng template Oversized (không nhầm tee thường), XS–3XL |
  | Hoodie | giá theo size của template khi Sheet không có giá |
  | Tote | 1 variant, size không phải size áo, chỉ front; gửi back → `VIEW_NOT_SUPPORTED` |

- Sau đó: batch 5 dòng trộn nhóm; kiểm tra quota `SCHEDULE`, retry không tạo product trùng. Nhóm nào pass mới bật `mcpEnabled` cho store thật.

### Phase 4 — Publish không có media final
- Dòng không có `shopify_media` → chạy pipeline mockup của template, trạng thái `rendering` → publish.

### Phase 5 — OAuth + remote deploy + ChatGPT
- OAuth server (mục 8), expose MCP qua HTTPS trên VPS.
- Connect từ ChatGPT, chạy Sheet thật: 1 dòng trên store test → batch nhỏ → bật cho store thật.

---

## 11. Acceptance criteria

- ChatGPT đọc Sheet, map đúng contract, gọi preview rồi publish theo lô.
- Không có external write nào khi chưa qua preview + confirm token hợp lệ.
- Link Drive không public / không phải ảnh / host lạ bị từ chối với lỗi rõ theo từng dòng.
- `product_type` match đúng một template; không khớp hoặc mơ hồ → lỗi, không dùng template mặc định của store.
- Template chưa bật `mcpEnabled` (kể cả template thêu) không bao giờ được MCP dùng.
- Mỗi nhóm trong ma trận Phase 3 (tee, oversized, hoodie, tote) pass end-to-end trên store test.
- Printify đúng blueprint, provider, màu/size, placement, artwork từng view như khi làm bằng Wizard với cùng template.
- Shopify đúng title, description, giá (một giá mọi size hoặc giá template), variants, SKU, media đúng thứ tự.
- Title đã DONE → skip; FAILED → retry không tạo product trùng; Title trùng trong batch → từ chối.
- MCP đi qua cùng Shopify variant quota gate; dòng vượt quota được lên lịch, `listing_batch_status` báo giờ dự kiến.
- Draft MCP không xuất hiện ở UI Wizard; toàn bộ test Wizard/publish hiện có pass.
- Mọi listing MCP truy ngược được về batch, dòng Sheet và user đã chạy.

---

## 12. Rủi ro còn mở

| Rủi ro | Xử lý |
|---|---|
| Draft shape tối thiểu cho worker phức tạp hơn dự kiến (mockup job/images) | Phase 1 chốt bằng test trước khi viết tool publish |
| Refactor route publish làm lệch behavior Wizard | PR riêng, test hiện có pass nguyên, deploy và theo dõi trước |
| ChatGPT connector chỉ đọc Sheet → không tự tick done | Backend vẫn skip đúng; MCP trả danh sách DONE để user tick |
| Drive giới hạn lượt tải khi batch lớn | Cache, giới hạn song song, lỗi `DRIVE_RATE_LIMITED` có retry |
| Yêu cầu OAuth/timeout của ChatGPT khác giả định | Xác minh đầu Phase 5; publish đã bất đồng bộ nên không phụ thuộc timeout dài |
| Matcher `product_type` sai template | Chỉ match khi duy nhất, chỉ trong template `mcpEnabled`; preview hiển thị tên template đã chọn cho từng dòng |
| Tee thường và Oversized cùng product type "T-Shirt" trên Shopify | Phân biệt bằng `mcpAliases` riêng; Sheet phải ghi rõ "Oversized/Boxy" cho dòng oversized |
| Sản phẩm thêu (hat) | Ngoài v1 (D11); cần nghiên cứu ràng buộc thêu của Printify trước khi bật |
| Store chưa có đủ template trên production | Tiên quyết Phase 0 |

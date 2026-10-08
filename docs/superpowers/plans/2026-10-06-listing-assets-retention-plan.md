# Plan and implementation: dọn ảnh listing mỗi tuần, chỉ giữ thumbnail

Ngày lập plan: 2026-10-06. Implementation branch: `codex/listing-asset-retention`, tạo từ `origin/main`.

Trạng thái: **đã có implementation local; chưa deploy, chưa migrate DB và chưa xóa file/provider asset nào**.

### Implementation v1

- Worker hiện tại có queue riêng và scheduler Chủ nhật 03:00 Asia/Ho_Chi_Minh. Trong PM2, scheduler mặc định bật nhưng delete mode mặc định tắt; job chỉ ghi dry-run summary vào log đến khi `LISTING_ASSET_RETENTION_DELETE_ENABLED=true` được cấu hình.
- Delete pass giới hạn 25 design mỗi lượt, tự enqueue continuation khi còn candidate; manifest theo từng design giúp tiếp tục sau lỗi và checkpoint từng storage key.
- Manifest giữ trạng thái/lease và danh sách file, còn thumbnail được lưu qua `MockupImage.thumbnailPath`; Step 5 đọc thumbnail, Design Library và các API chọn design ẩn design đã PURGED. Publish/retry/generate bị chặn với design đang purge hoặc đã purge.
- Printify readback so sánh chính xác artwork image ID trong print areas, gồm cả hai artwork của design pair. Shopify readback yêu cầu media ảnh READY và có URL. Cả hai chỉ được gọi trong delete mode; dry-run không tạo thumbnail, ghi DB/queue hay xóa file.
- Implementation chưa có global orphan sweep, CLI hay bảng lịch sử run riêng; mỗi lượt chỉ log summary và chỉ xóa assets phân loại được theo design/mockup job. File không xác định owner tiếp tục được giữ.

Checklist ở các mục sau ghi lại phạm vi/đề xuất ban đầu; ô chưa đánh dấu là phần chưa triển khai trong v1.

## 1. Phạm vi đã chốt

- Design không dùng lại sau khi publish thành công.
- Job của ứng dụng chạy **mỗi tuần một lần**, dọn ảnh sau **30 ngày tính từ lần publish thành công cuối cùng** của tất cả listing liên quan.
- Trên VPS chỉ giữ thumbnail của listing đã dọn. Không giữ ảnh gốc design, preview design, PNG chuẩn hóa Printify hoặc mockup render lớn.
- Giữ metadata design/draft/listing, variant, publish history, provider ID và liên kết đơn hàng. Không hard-delete bản ghi design/draft.
- Design đã dọn được ẩn khỏi thư viện và không thể chọn cho wizard mới hoặc republish.
- Không xóa/archiving ảnh hoặc sản phẩm trên Printify/Shopify.
- Không đụng attachment mailbox, ảnh template/thư viện dùng chung, Docker hoặc log hệ thống.

Đây là backend job chạy trong worker hiện có, không phải automation của Codex hay cron shell xóa thư mục.

## 2. Bằng chứng và giới hạn

- Snapshot VPS trong phiên audit ngày 06/10: uploads khoảng 75 GiB, chủ yếu render ~34 GiB, originals ~20 GiB và PNG normalized ~17 GiB. Số đo có thể thay đổi khi app tiếp tục chạy.
- Đối chiếu filesystem/DB: 3.996 render (~2,22 GiB) không được `mockup_images.composite_url` tham chiếu; 1.779 file (~1,55 GiB) có mtime hơn 30 ngày. Đây mới là ứng viên orphan, chưa chứng minh không có consumer khác.
- `printify-poll-worker.ts` có luồng xóa rồi tạo lại bản ghi mockup image; không xóa file render tương ứng tại đoạn đó. Vì vậy cleanup chỉ theo hàng DB hiện tại sẽ bỏ sót file cũ.
- Step 5 hiện dùng `compositeUrl` cho ảnh lớn và thumbnail; CSS thu nhỏ không giảm file được giữ trên VPS.
- `cleanupExpiredAssets()` hiện chỉ xử lý design soft-deleted hơn 7 ngày, xóa originals/preview và hard-delete design. Không tái sử dụng nguyên trạng cho chính sách này; chưa tìm thấy lịch gọi hàm trong phạm vi audit.
- `force-republish` hiện có thể xóa listing và reset draft, không kiểm tra việc ảnh nguồn đã bị dọn.
- `getWizardAccessState()` trả SUCCESS khi tất cả listing ACTIVE trước khi xét active attempt/job. Cleanup phải kiểm tra công việc còn chạy riêng, không chỉ sử dụng trạng thái UI.
- Draft `cmuwhj5dn02sevrzsbm38h4z3`: 2 listing ACTIVE, Shopify/Printify jobs và attempts SUCCEEDED, không có active attempt, 16 mockup local. Publish ngày 06/10 nên **chưa đủ tuổi để dọn**. Đã kiểm tra DB; chưa readback media của sản phẩm trên provider.
- Source local tại thời điểm audit: `b84ebb1fe599b71f82782ff21d95e0b0a64de73e` cần đối chiếu lại bằng Git khi triển khai; deployed source đã đọc: `4070f7fdf229e62d89f02dbfbc05700f472d082f`. Không mặc định hai checkout giống nhau.
- Working tree đang có thay đổi của người dùng tại `ecosystem.config.js` và `pnpm-lock.yaml`; giữ nguyên.

## 3. Quy tắc chọn design/listing

Một design chỉ được dọn khi đồng thời thỏa:

1. Có listing publish thật; không phải dry-run, design chưa dùng hoặc chỉ có draft bỏ dở.
2. Tất cả listing dùng design đều ACTIVE, có `publishedAt` hợp lệ và có product/image ID thực của provider cần thiết.
3. Thời điểm publish thành công cuối cùng của toàn bộ listing liên quan đã qua ít nhất 30 x 24 giờ. Không lấy riêng `design.createdAt` hoặc mtime làm điều kiện.
4. Không có active attempt, publish job chưa kết thúc, delayed retry, waiting external reconciliation, outbox chưa hoàn tất hoặc mockup generation đang chạy/chờ.
5. Không còn draft khác có thể chỉnh sửa hoặc consumer khác cần file nguồn. Dù người dùng không tái sử dụng design, dữ liệu legacy vẫn phải được kiểm tra.
6. Readback provider thành công theo mục 4; thumbnail đã lưu và đọc được theo mục 5.

Điều kiện này áp dụng cả design legacy đơn, nhiều design và cặp artwork sáng/tối. Nếu một design còn được nhánh khác dùng, chưa dọn design đó; có thể xử lý nhánh độc lập khác nếu chứng minh không chia sẻ file.

Listing đã archive không tự làm design đủ điều kiện: vẫn kiểm tra kết quả publish và các consumer. Listing lỗi, partial success, DRAFT, chưa publish hoặc thiếu ngày success sẽ được bỏ qua và ghi rõ lý do. Design quá 30 ngày nhưng chưa success **không tự bị xóa**.

Source MCP/luồng mới trong checkout local: audit quan hệ và asset cache trước khi cho phép dọn. Consumer không nhận diện được => bỏ qua, không đoán rằng file không dùng.

## 4. Kiểm tra ảnh đã được provider lưu

- Printify: đọc product và uploaded artwork qua image ID, xác nhận artwork đầy đủ đang gắn với print areas/variants của sản phẩm. Kiểm tra mọi artwork của cặp sáng/tối, không chỉ một ID trên draft.
- Shopify: đọc media của product, xác nhận các ảnh listing mong đợi đã READY, có URL do Shopify lưu và gắn đúng sản phẩm/màu. Có product ID hoặc mutation trả thành công chưa đủ.
- Lưu kết quả xác minh, thời gian, các ID và số media trong manifest; không lưu credentials.
- Thiếu scope, token hết hạn, rate limit, provider mất kết nối, media processing/failed hoặc sản phẩm không còn tồn tại => skip/retry; không xóa file dựa trên kết quả chưa xác định.
- Chỉ dùng GET/query cho xác minh. Không republish, sửa product, archive artwork hay thay đổi fulfillment.

Printify xác nhận file upload được lưu trong Media Library: [Uploads reference](https://developers.printify.com/#uploads). Shopify xử lý media bất đồng bộ và có trạng thái READY: [Manage media](https://shopify.dev/docs/apps/build/product-merchandising/products-and-collections/manage-media).

## 5. Thumbnail và thay đổi UI/API

- Tạo thumbnail WebP từ các mockup được dùng trong listing thành công, giữ đủ màu/view/sort order và default image. Không tạo thumbnail cho render lỗi, không được chọn hoặc render đã bị thay thế.
- Mặc định đề xuất: cạnh dài tối đa 384 px, quality 70, không phóng to nguồn nhỏ, không crop mất nội dung. Kiểm tra chất lượng bằng ảnh thật trước khi chốt thông số.
- Lưu tại prefix riêng `listing-thumbnails/<tenant>/<listing>/...`, tách khỏi thư mục sẽ dọn. Khóa tên xác định để retry không tạo nhiều bản.
- Thumbnail là ảnh nhỏ phục vụ lịch sử listing. Không giữ thêm preview lớn 960–1200 px hoặc ảnh thiết kế; không yêu cầu giữ khả năng zoom chất lượng gốc.
- Listing thumbnail có bản ghi riêng, không phụ thuộc sự tồn tại của hàng `MockupImage` hoặc file `compositeUrl`. Mapping lưu design/pair, màu, view và thứ tự để Step 5 vẫn chọn đúng nhóm.
- API draft/Step 5 trả thumbnail của listing cho nhóm đã dọn; nhóm chưa dọn vẫn dùng đường dẫn đầy đủ như hiện tại. Không ghi đè `compositeUrl` bằng thumbnail vì publisher coi đó là nguồn upload đầy đủ.
- UI ảnh lớn của nhóm đã dọn dùng thumbnail hiện có; ghi rõ ảnh xem lại, không cung cấp download/zoom bản gốc. Không fallback sang đường dẫn original/render đã xóa.
- API/Design Library loại design đã dọn khỏi nguồn lựa chọn; design detail không trả `originalUrl`/`previewUrl` đã mất. Metadata và thống kê vẫn truy cập được nếu cần.
- `/listings` hiện không có thumbnail riêng trong contract đã đọc. Nếu thêm hiển thị thumbnail ở danh sách/detail, đọc cùng bản ghi thumbnail; không xây cơ chế lưu ảnh thứ hai.

## 6. Dữ liệu và quy trình dọn có thể tiếp tục sau lỗi

Schema dự kiến; tên/cấu trúc cuối cùng chốt khi implementation:

| Dữ liệu | Nội dung |
|---|---|
| Design asset retention | RETAINED / PURGING / PURGED, thời gian dọn, cleanup item đang sở hữu |
| ListingThumbnail | Listing ID, storage key, source image ID để audit, design/pair mapping, màu/view/thứ tự/default, kích thước và bytes |
| AssetCleanupRun | Mode dry-run/delete, cutoff, started/completed, số item/file/bytes, skip/error summary |
| AssetCleanupItem + manifest | Design/listing IDs, eligibility snapshot, provider receipts, thumbnail mapping, từng source key/bytes/trạng thái xóa, lease/ownership token |

Không dùng `Design.status=DELETED` làm marker duy nhất: worker cleanup cũ có thể hard-delete sau 7 ngày. Cần tách trạng thái asset và bổ sung guard trong cleanup cũ để không phá metadata của listing.

Thứ tự một item:

1. Thu thập candidate và lập danh sách file chính xác, deduplicate storage key; chưa xóa gì.
2. Claim quyền xử lý theo design/draft trong DB; kiểm tra lại eligibility và chặn consumer mới. Publish/generate/select-design/force-republish cùng kiểm tra trạng thái PURGING/PURGED.
3. Xác minh provider, tạo thumbnail, kiểm tra tồn tại/giải mã được/kích thước hợp lệ. File thumbnail được ghi qua file tạm và rename trước khi công bố URL.
4. Lưu manifest và thumbnail mapping; API/UI phải có nguồn thumbnail bền vững trước bước unlink đầu tiên.
5. Kiểm tra lại ownership token, trạng thái và tập references, rồi xóa các file nằm trong manifest. Xử lý từng file để có checkpoint; file đã mất là kết quả idempotent.
6. Khi tất cả source key xử lý xong, đánh dấu PURGED/`assetsPurgedAt`, ẩn design khỏi thư viện và ghi audit số bytes thực tế.

Nếu bị ngắt trước khi xóa: có thể bỏ claim và sử dụng nguồn cũ. Nếu đã xóa một phần: giữ PURGING và tiếp tục theo manifest; không mở lại publish hoặc trả trạng thái RETAINED giả. Ownership/lease hết hạn phải có cơ chế tiếp quản, và worker cũ mất quyền không được tiếp tục unlink. Không giữ DB transaction qua network/image processing.

Các file của design đủ điều kiện được dọn: original, design preview, normalized PNG các version liên quan, render của tất cả generation cũ của design/draft đã được xác minh không còn dùng. Không dùng `rm -rf uploads` hoặc xóa cả thư mục theo tuổi.

Path phải được kiểm tra prefix/realpath trong UPLOAD_DIR; không đi theo symlink ra ngoài, không nhận URL remote là local file. Chỉ xóa thư mục rỗng đã kiểm tra sau khi xử lý file.

## 7. Dọn ảnh mồ côi

- Scan phân trang/stream trong các prefix asset riêng; v1 ưu tiên `custom-mockups/renders`. File original/normalized mất owner chỉ xử lý khi lookup đầy đủ chứng minh không còn consumer; không xóa vì không thấy trong một bảng.
- Xây reference index từ design original/preview, mockup composite/source local, thumbnail, library/template, draft/pair, job/outbox còn sống và asset cache của các luồng được hỗ trợ.
- File orphan cần mtime ít nhất 30 ngày, không nằm trong generation/cleanup đang chạy và không xuất hiện trong bất kỳ reference được kiểm tra.
- Nếu còn owner design/draft nhưng owner chưa đủ điều kiện success, giữ lại. File bị DB bỏ tham chiếu nhưng không xác định được owner chỉ dọn sau khi hoàn tất reference audit; phần không phân loại được sẽ skip.
- Kiểm tra lại references và file identity/mtime ngay trước unlink để tránh xóa file vừa được sử dụng lại hoặc ghi lại sau scan. Dùng cùng cơ chế ownership tại phạm vi owner khi có owner.
- Thumbnail prefix và thư viện/mailbox luôn nằm ngoài orphan sweep này.

## 8. Scheduler, giới hạn và vận hành

- Queue riêng `listing-asset-cleanup`, tích hợp lazy queue và worker hiện có; không thêm Redis/server/PM2 app riêng.
- Scheduler ID ổn định; đề xuất **Chủ nhật 03:00, Asia/Ho_Chi_Minh**. 30 ngày được tính bằng UTC instant, độc lập timezone hiển thị.
- BullMQ 5.x hiện có trong project. Dùng `upsertJobScheduler` của bản cài đặt để tránh tạo scheduler trùng khi worker restart; xem [Job Schedulers](https://docs.bullmq.io/guide/job-schedulers) và [repeat options](https://docs.bullmq.io/guide/job-schedulers/repeat-options). Trước implementation phải kiểm tra docs/type của đúng version; không nâng dependency chỉ để thêm job.
- Một cleanup run toàn hệ thống tại một thời điểm, item xử lý tuần tự ban đầu. Dispatcher/child job vẫn phải bảo đảm lần chạy tiếp theo không chồng run đang xử lý.
- Pagination, batch limit, budget thời gian/I/O và provider rate limit; tạo checkpoint và continuation trong cùng run nếu backlog lớn, không bắt mọi việc chờ thêm một tuần.
- Tách retry lỗi tạm thời khỏi item không đủ điều kiện. Job quá nhiều lỗi thì dừng delete pass và ghi summary; không log stack trace liên tục cho từng file.
- Giữ bounded completed/failed jobs và summary DB/audit, tránh tạo nguồn phình dung lượng mới.
- Cấu hình dự kiến: enable scheduler, mode dry-run/delete, retention days mặc định 30, batch/run budget. Mặc định khi deploy đầu tiên là dry-run; khởi động worker không được tự thực hiện delete pass.
- Dry-run không ghi file thumbnail hoặc unlink file. Có thể ghi run report/audit khi được chạy ở môi trường được phép; chế độ kiểm tra hoàn toàn read-only phải không mutation DB/queue.

## 9. Tasks triển khai

### Task 1 — Eligibility và inventory

- [ ] Thêm `src/lib/assets/retention-policy.ts` và inventory helper; tách tính cutoff, xét trạng thái/consumer, phân loại source keys khỏi network/DB mutation.
- [ ] Kiểm tra legacy, multi-design, pair và consumer MCP trong source cuối cùng.
- [ ] Tests eligibility/ref guards/path boundary và phân loại orphan.

### Task 2 — Schema và khả năng tiếp tục

- [ ] Thêm trạng thái asset, bảng thumbnail và run/item manifest trong `prisma/schema.prisma`; migration additive, default mọi design là RETAINED.
- [ ] Không hard-delete metadata hoặc đổi khóa liên kết order/listing.
- [ ] Hoàn thiện claim/checkpoint/lease fencing, unique keys và index phục vụ pagination.

### Task 3 — Provider verifier và thumbnail

- [ ] Thêm helper readback dùng client/credentials hiện có, timeout/backoff và skip reason rõ ràng.
- [ ] Thumbnail generator và storage helper tách khỏi publish media source.
- [ ] Tests provider missing/processing/rate-limit, image decode failure, deterministic output và lỗi ghi file.

### Task 4 — Consumer guards và giao diện

- [ ] Chặn publish/retry/force-republish/generate mockup hoặc chọn design mới khi PURGING/PURGED; guard tại cả API và worker, không chỉ nút UI.
- [ ] Điều chỉnh `src/lib/wizard/state.ts`, các enqueue/publish entry points và mockup generation/worker theo references thực tế.
- [ ] Update draft GET/Step 5, design API và server-rendered Design Library để dùng thumbnail/hide design đã dọn.
- [ ] Audit `src/lib/jobs/workers/cleanup-expired-assets.ts`: worker cũ không hard-delete retention metadata hoặc thumbnail.

### Task 5 — Cleanup engine và orphan sweep

- [ ] Thêm `src/lib/assets/cleanup.ts` và `orphan-scan.ts`, manifest trước delete, ownership checks và resumable item processing.
- [ ] Xóa riêng từng source key; đo bytes thực tế, không cộng trùng logical size.
- [ ] Tests interrupted cleanup, repeat run, file missing, changed ownership, new reference và orphan ngoài phạm vi.

### Task 6 — Weekly worker và báo cáo

- [ ] Thêm queue/scheduler helper và `src/lib/queue/workers/asset-cleanup-worker.ts`.
- [ ] Đăng ký lazy queue tại `src/lib/queue/queue.ts`, startup/shutdown worker tại `start-worker.ts`.
- [ ] New imports là static top-level, theo AGENTS.md; module mới không mở connection hoặc làm side effect khi import.
- [ ] CLI/report entry point trong `scripts/` cho inventory dry-run và đọc run status; không expose API xóa tùy ý.
- [ ] Tài liệu config, enable/disable scheduler, lease recovery và cách hiểu skip/error report.

## 10. Validation và điều kiện nghiệm thu

Tests quan trọng:

- Ngưỡng 30 ngày, timestamp timezone, design upload cũ nhưng vừa publish, không có ngày publish, dry-run IDs.
- Hai listing chung design: một ACTIVE và một FAILED; pair sáng/tối; draft editable khác; các trạng thái pending/retry/waiting external/outbox/generation.
- Mockup hiện tại và generation cũ; orphan còn library/cache/job reference; tenant isolation; symlink/path escape.
- Provider có product nhưng media chưa READY/thiếu artwork; lỗi mạng/credential không dẫn tới xóa.
- Thumbnail tạo/đọc lỗi: chưa xóa source. Crash sau unlink một phần: retry hoàn tất, thumbnail còn và không mở republish.
- Race giữa cleanup và enqueue/force-republish; worker mất lease không được xóa tiếp.
- Metadata/order/variant/history giữ nguyên; Design Library không có ảnh vỡ hoặc design đã dọn để chọn; Step 5 còn đủ thumbnail/màu/thứ tự, không gọi URL bị xóa.
- Cleanup cũ không hard-delete bản ghi đã được retention job xử lý.
- Scheduler không trùng sau restart, không chạy delete lúc deploy/startup, continuation không làm chồng run.

Khi implementation: focused Vitest/node:test theo bộ test tương ứng; `pnpm exec prisma validate`, type/build check phù hợp thay đổi và `git diff --check`. Chỉ báo pass những kiểm tra đã thực sự chạy. Trước sửa Next.js đọc guide liên quan trong `node_modules/next/dist/docs/`; đọc docs thư viện theo AGENTS.md.

Nghiệm thu trên fixture/local: đủ điều kiện => source files mất, thumbnail còn, UI/API hoạt động, metadata giữ nguyên; không đủ điều kiện => source không thay đổi. Kiểm tra lại thư mục sau retry để xác nhận không tạo thumbnail duplicate.

## 11. Triển khai sau khi plan được chấp nhận

1. Implement/migrate/test local; không mutation production trong bước lập plan này.
2. Chuẩn bị migration additive, release và báo cáo inventory để review. Deploy/enable là bước riêng.
3. Production lần đầu chỉ dry-run: báo owner/file/bytes sẽ dọn, skip reasons, provider verification coverage và dung lượng cần tạo thumbnail. Không tạo bản sao toàn bộ ảnh nặng lên VPS đang thiếu ổ.
4. Sau khi review phạm vi, chạy delete batch nhỏ được cho phép; kiểm tra provider media, Step 5, Design Library, metadata và df/du thực tế.
5. Khi batch nhỏ đúng, bật lịch tuần. Theo dõi bytes reclaimed, số candidate/orphan/skip/error và tiến độ backlog.

Tắt scheduler/delete mode chỉ ngăn lần xóa tiếp theo; không khôi phục ảnh đã unlink. Không hứa rollback file ảnh gốc từ DB hoặc thumbnail. Có thể rollback additive UI/schema trước delete pass; sau delete pass, phần UI đọc thumbnail và guard asset-purged phải được giữ hoặc có bản thay thế tương đương.

## 12. Những giới hạn còn lại

- Job success-30-days không dọn thiết kế đang làm, publish lỗi, attachment mailbox hoặc hệ thống log/Docker. Những nguồn này cần chính sách riêng nếu tiếp tục tăng.
- Job tuần cho thời gian giữ thực tế khoảng 30–37 ngày, có thể lâu hơn nếu worker/provider lỗi hoặc còn consumer.
- Tốc độ tích lũy đã quan sát có thể làm đầy phần trống trước lần cleanup đầu tiên. Chính sách tuần này không thay thế việc theo dõi dung lượng và xử lý vòng lặp log.
- Không ước lượng tỷ lệ tiết kiệm thumbnail bằng giả định; dùng dry-run inventory và thử nén fixture để báo dung lượng dự kiến, sau đó đo df/du sau batch thực tế.

## Nguồn code để bắt đầu implementation

- `src/lib/wizard/publish-lock.ts`, `src/lib/wizard/cleanup.ts`, `src/lib/jobs/workers/cleanup-expired-assets.ts`.
- `src/lib/mockup/worker.ts`, `src/lib/mockup/printify-poll-worker.ts`, `src/lib/mockup/generation.ts`.
- `src/lib/printify/publish-image.ts`, `src/lib/publish/worker.ts`, `src/lib/publish/shopify.ts`.
- `src/lib/storage/local-disk.ts`, `src/lib/storage/types.ts`, `src/lib/queue/queue.ts`, `start-worker.ts`.
- `src/app/api/wizard/drafts/[id]/route.ts`, `src/app/(authed)/wizard/[draftId]/step-5/page.tsx`.
- `src/app/api/listings/[id]/force-republish/route.ts`, `retry-printify/route.ts`, design API/Design Library.

Implementation hiện chỉ nằm trên branch local; chưa deploy, chưa chạy migration thật, chưa readback provider trên production và chưa dọn file trên VPS.

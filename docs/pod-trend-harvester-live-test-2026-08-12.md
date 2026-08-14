# POD Trend Harvester — Edge live test

## Retest sau fix — v0.3.1

Đã reload đúng unpacked extension trong Microsoft Edge và chạy full discovery
trên phiên Edge thật đang dùng AdGuard VPN US. Kết quả cuối:

| Source | Status | Observation | Kết luận live |
| --- | --- | ---: | --- |
| Google Trends | `success` | 25 | Đọc được bảng Trending Now mới không có link trong từng row; `geo=US` được giữ theo URL capture. |
| TikTok | `success` | 37 | Cả 2 step hashtag + video hoàn tất. Video dùng card parser mới (caption, creator, followers, views) và poll tới khi SPA render. |
| Pinterest | `success` | 5 | Đọc 5 card “Các xu hướng nổi bật” tại khu vực Hoa Kỳ; tab phải foreground tạm thời vì Pinterest không render card khi tab nền. |
| Reddit | `blocked` | 0 | Trang trả `reddit-network-security-copy`; đây là access gate của nguồn, không phải parser crash. |
| X | `needs_attention` | 0 | Phiên Edge hiện tại yêu cầu đăng nhập (`x-login-copy`). |
| YouTube | `parser-error` | 0 | `/feed/trending` bị YouTube redirect sang Home; extension cố ý không gắn recommendation Home thành “trending”. |

Tổng tín hiệu của lượt full live: **67 observations** từ 3 nguồn hoạt động.
Run vẫn có trạng thái `needs_attention` vì Reddit/X/YouTube chưa cung cấp bề
mặt hợp lệ trong phiên này, nhưng dữ liệu Google/TikTok/Pinterest đã được lưu và
có thể export sang skill.

Các sửa chính đã xác nhận live:

- Không còn false CAPTCHA do chuỗi nằm trong script bundle; access detection ưu tiên text thực sự hiển thị.
- SPA không còn phụ thuộc cứng vào `tab.status=complete`; capture chờ surface ổn định và poll payload động.
- Google Trends hỗ trợ table row hiện tại không có anchor.
- TikTok Video hỗ trợ card layout hiện tại và caption dài.
- Pinterest hỗ trợ giao diện Việt hóa nhưng Region là Hoa Kỳ, giữ rank/growth/category.
- Dashboard hiển thị version, cảnh báo run 0 observation và có nút `Retry nguồn lỗi`.
- Toàn bộ test extension: **232/232 pass**; syntax checks và `git diff --check` pass.

Phần bên dưới là kết quả baseline trước khi sửa, giữ lại để đối chiếu nguyên
nhân và chứng minh regression đã được xử lý.

## Baseline trước fix — v0.3.0

Ngày: 12/08/2026  
Ứng dụng: Microsoft Edge  
VPN: AdGuard VPN hiển thị United States — Los Angeles  
Extension path: `/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app/tools/POD all /pod-trend-harvester`

## Kết quả tổng quát

- Extension đã được reload từ bản Edge đang giữ `0.2.0` lên đúng `0.3.0`.
- Service worker khởi chạy được và lưu checkpoint sau từng nguồn.
- Scheduler daily tự khởi chạy sau khi reload vì lịch 20:00 VN đang bật và thời điểm test đã qua giờ đó.
- Run đi đủ `7/7` checkpoint và kết thúc `needs_attention`.
- Nút export hoạt động; Edge yêu cầu bấm `Save` một lần.
- File export hợp lệ, có header `pod-discovery-run/v1`, nhưng chỉ có header và **0 observation** vì mọi nguồn live đều gặp block, timeout hoặc parser error.

File export:

`/Users/tuyen.tq/Downloads/pod-discovery-2026-08-12T16-19-37-471Z.ndjson`

## Source matrix

| Source | Status | Observation | Warning / nguyên nhân |
| --- | --- | ---: | --- |
| Google Trends | `parser-error` | 0 | `no-recognized-result-surface` |
| TikTok | `partial` | 0 | `no-recognized-result-surface`, `timeout:tabload` |
| Reddit | `blocked` | 0 | `reddit-network-security-copy` |
| X | `failed` | 0 | `timeout:tabload` |
| Pinterest | `needs_attention` | 0 | `block-or-challenge-copy`, attention `captcha` |
| YouTube | `needs_attention` | 0 | `block-or-challenge-copy`, attention `captcha` |

Etsy được extension nhận diện là tab đang mở, nhưng tab hiển thị `Etsy Vietnam`. Vì vậy VPN có IP US không đủ để chứng minh Etsy đang trả dữ liệu US; locale/account/site region vẫn cần kiểm riêng.

## Đã xác nhận

1. Bản unpacked đang được Edge dùng đúng thư mục repo.
2. Reload extension cập nhật version thật từ 0.2.0 lên 0.3.0.
3. Discovery state machine chạy thật, không chỉ là UI fixture.
4. Checkpoint không bị mất khi chuyển nguồn.
5. Failure isolation hoạt động: một nguồn lỗi không làm dừng toàn bộ queue.
6. Trạng thái block, parser-error, timeout và captcha được ghi riêng, không bị biến thành `0 trend` thành công.
7. Export một file NDJSON duy nhất và giữ source warnings.

## Vấn đề còn lại

### P1 — Google Trends không parse được live surface

Nguồn mở trong Edge nhưng parser trả `no-recognized-result-surface`, không sinh observation. Đây là lỗi live parser/access, cần kiểm DOM/page state mới của Google Trends.

### P1 — TikTok không hoàn thành source-wide capture

Hai step hashtag/video đều không sinh observation; một step timeout tab load. Cần kiểm lại tab load timeout và selector của Creative Center.

### P1 — X timeout

Tab X không hoàn thành trong timeout hiện tại. Chưa thể kết luận login hay parser vì run dừng ở `timeout:tabload`.

### P1 — Pinterest và YouTube bị nhận diện challenge/captcha

Extension giữ đúng trạng thái `needs_attention`, nhưng hai nguồn không thể dùng trong run này. Không được coi là source empty.

### P2 — Edge giữ extension cũ sau khi file repo đã là 0.3.0

Trước thao tác reload, trang `edge://extensions` hiển thị `POD Trend Harvester 0.2.0` dù manifest trong repo là `0.3.0`. Run test chỉ có ý nghĩa sau khi reload unpacked extension; hướng dẫn vận hành cần nhắc bước này.

### P2 — Scheduler tự chạy khi reload sau 20:00 VN

Đây phù hợp với thiết kế catch-up, nhưng có thể gây bất ngờ khi chỉ muốn mở để kiểm tra. Nếu không muốn chạy tự động, tắt checkbox `Chạy hằng ngày khoảng 20:00 VN` trước khi reload.

## Không phải lỗi dữ liệu

File chỉ có một dòng header không phải mất dữ liệu. Với run này, mọi nguồn đều có 0 observation nên exporter chỉ có header và metadata source. Khi có ít nhất một nguồn trả observation, file sẽ có thêm các dòng `keyword-signal`.

## Khuyến nghị lượt tiếp theo

1. Giữ VPN US nhưng kiểm tra thêm page-visible country/locale, đặc biệt Etsy.
2. Tắt daily checkbox trước khi reload nếu chỉ muốn test tay.
3. Sửa/kiểm parser Google Trends, TikTok timeout, X tab load, Pinterest challenge và YouTube challenge trong lượt fix riêng.
4. Sau khi sửa, chạy lại một lượt nhỏ và yêu cầu tối thiểu một source có observation trước khi đánh giá handoff sang skill.
5. Chỉ đánh dấu source `real-page verified` sau đủ ba vòng reload/capture và một vòng MV3 restart.

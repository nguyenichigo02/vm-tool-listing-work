# POD Research Pipeline — Handoff cho account ChatGPT mới

> Cập nhật: 13/08/2026  
> Workspace: `/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app`  
> Trạng thái Git: đang có thay đổi chưa commit; không được reset hoặc làm mất thay đổi ngoài phạm vi POD.  
> Mục đích: đây là tài liệu đầu tiên account ChatGPT/Codex mới phải đọc trước khi tiếp tục dự án.

## 1. Mục tiêu thực tế

Người dùng đang xây một hệ thống hỗ trợ kinh doanh POD apparel tại thị trường US.
Repo chính vốn là tool làm listing cho một team POD. Phần research được bổ sung để
giải quyết đoạn đầu của chuỗi giá trị:

1. Thu thập kiến thức thực chiến từ cộng đồng POD.
2. Thu thập tín hiệu đang được tìm kiếm, thảo luận, xem và lưu trên các nền tảng.
3. Tìm niche thay vì luôn mặc định bám vào `nurse`.
4. Biến tín hiệu thành hypothesis có audience, buyer, occasion và hướng thiết kế.
5. Kiểm tra thêm marketplace, search language và quảng cáo đối thủ.
6. Tạo design brief, năm creative route và prompt pack cho từng idea đủ điều kiện.
7. Sau này mới nối sang tạo artwork, mockup, listing, test traffic và đo đơn hàng.

Hệ thống hiện tại **không tự động publish listing, chạy ads hoặc khẳng định idea có
lợi nhuận**. Nó tạo research hypothesis có nguồn gốc rõ ràng để quyết định mẫu nào
đáng bỏ công thiết kế và test.

## 2. Các quyết định đã được người dùng chốt

- Sản phẩm đã cố định là POD áo/quần, trọng tâm trước mắt là apparel/tee.
- Thị trường research chính là US.
- Discovery phải rộng, không seed cứng `nurse`.
- Chế độ chạy là hybrid: có lịch hằng ngày và nút chạy tay.
- Một lượt trả tối đa 20 idea; không đủ idea mạnh thì báo thiếu, không bơm idea yếu.
- Cân bằng giữa trend ngắn hạn và trend bền:
  - mục tiêu 4 Flash;
  - 9 Rising;
  - 7 Durable/Seasonal.
- IP-sensitive candidate phải cách ly riêng, không tính vào quota 20 idea.
- Original-first: trend/meme/quote chỉ dùng làm evidence, không sao chép câu viral.
- Mỗi idea có đúng 5 hướng sáng tạo:
  1. typography-first;
  2. badge/emblem;
  3. original mascot/character;
  4. symbolic visual metaphor;
  5. personalization hoặc experimental composition.
- Đầu ra mong muốn là `Design brief + prompt pack`.
- Prompt dùng một chuẩn chung rồi có adapter cho ChatGPT Image, Ideogram và Midjourney.
- Artwork sau này cần hai phiên bản sáng/tối cùng composition, chỉ đổi color tokens.
- Gate theo hướng cân bằng: không quá lỏng nhưng cũng không chỉ nhận idea có dữ liệu bán hàng hoàn chỉnh.
- Competitor input là website đối thủ do người dùng nhập, tối đa hỗ trợ 20 nhưng thực tế thường chỉ 3–4 website.
- Không yêu cầu người dùng tự tìm URL Meta Ad Library. Tool phải bắt đầu từ website/domain đối thủ và hướng dẫn hoặc mở các public ad surface phù hợp.
- Facebook-group knowledge là lớp kinh nghiệm/policy, không phải live trend score.
- Pháp lý, KYC, payment và LLC phải phân biệt rõ:
  - LLC do người Việt sở hữu nhưng có đăng ký thật, tax identity, invoice, banking/address evidence và KYC khớp không được mặc định coi là bất hợp pháp;
  - chỉ cảnh báo setup mượn/mua info, giả giấy tờ, mismatch identity hoặc spam entity.

## 3. Kiến trúc tổng thể

```text
Facebook groups                       US public trend/search sources
      |                                             |
      v                                             v
Facebook crawler extension                POD Trend Harvester extension
      |                                             |
      v                                             v
Raw post/comment JSONL                  pod-discovery-run/v1 NDJSON
      |                                             |
      v                                             v
facebook-pod-research skill              pod-keyword-to-idea pass 1
      |                                             |
      v                                             v
Kho kiến thức thực chiến                  pod-validation-plan/v1 JSON
                                                    |
                                                    v
                                      Edge validation candidate-specific
                                                    |
                                                    v
                                          pod-enriched-run/v1 NDJSON
                                                    |
                                                    v
                                         pod-keyword-to-idea pass 2
                                                    |
                         +--------------------------+---------------------+
                         |                          |                     |
                         v                          v                     v
                  IP Watchlist              Design opportunities    Rejected/review
                                                    |
                                                    v
                                  5 routes + design brief + prompt pack
                                                    |
                                                    v
                                  Human IP review + artwork + market test
```

Ranh giới quan trọng: extension Manifest V3 không gọi trực tiếp Codex skill.
V1 dùng file handoff có version để chạy lại, audit và resume mà không cần crawl lại.

## 4. Thành phần A — Facebook group crawler

### 4.1. Code và skill

- Extension:
  `tools/facebook-group-crawler-extension/`
- Manifest:
  `tools/facebook-group-crawler-extension/manifest.json`
- Skill:
  `/Users/tuyen.tq/.codex/skills/facebook-pod-research/SKILL.md`
- Raw merger:
  `/Users/tuyen.tq/.codex/skills/facebook-pod-research/scripts/merge_facebook_group_raw.py`
- Analyzer:
  `/Users/tuyen.tq/.codex/skills/facebook-pod-research/scripts/analyze_facebook_pod_raw.py`

### 4.2. Flow chuẩn

1. Mở group bằng Microsoft Edge đang đăng nhập Facebook.
2. Feed discovery chỉ dùng để lấy/dedupe post URL và post ID.
3. Facebook virtualize feed nên phải thu ID liên tục trong lúc scroll; không chỉ đọc DOM cuối cùng.
4. Mỗi post phải mở detail để lấy full content.
5. Nếu chạy full-mode thì đổi comment sort từ `Phù hợp nhất` sang `Tất cả bình luận` nếu có.
6. Mở `Xem thêm`, toàn bộ comment page và toàn bộ reply thread.
7. Flush checkpoint mặc định sau mỗi 20 post để tránh mất dữ liệu khi Edge/MV3 worker crash.
8. Stop phải lưu phần đã hoàn thành và kết thúc ở `stopped`, không phải `failed`.
9. Merge các batch thành một JSONL raw duy nhất.
10. Chỉ sau khi raw hoàn thành mới chạy analyzer tạo lớp kiến thức/keyword.

Default crawl an toàn hiện được mô tả trong skill:

- bước scroll khoảng 0.65 viewport;
- ít nhất 12 giây giữa các scroll;
- nghỉ 120 giây sau mỗi 12 scroll;
- `maxFeedScrolls=2000`;
- `idleBatches=20`.

Đây là rate limiting hợp lý, **không phải cam kết Facebook sẽ không hạn chế account**.
Không triển khai stealth, CAPTCHA bypass hoặc anti-detection.

### 4.3. Group và dữ liệu đã crawl

Group chính:

`https://www.facebook.com/groups/3248800598584736`

Các file quan trọng:

- Discovery 851 URL:
  `/Users/tuyen.tq/Downloads/facebook-groups/3248800598584736-2026-07-23T12-31-35-145Z-discovery-stopped-chunk-001.ndjson`
- Raw hợp nhất:
  `/Users/tuyen.tq/Downloads/facebook-groups/3248800598584736-consolidated-raw.jsonl`
- Knowledge hợp nhất:
  `/Users/tuyen.tq/Downloads/facebook-groups/3248800598584736-knowledge-consolidated-2026-07-24.jsonl`
- Báo cáo nhóm:
  `/Users/tuyen.tq/Downloads/facebook-groups/3248800598584736-POD-knowledge-report-2026-07-24.md`
- 40 URL chưa lấy được ở lượt cũ:
  `/Users/tuyen.tq/Downloads/facebook-groups/3248800598584736-remaining-after-213-success-2026-07-24.ndjson`

Coverage đã tổng hợp:

| Lớp | Số lượng |
| --- | ---: |
| URL discovery | 851 |
| URL có record sau dedupe | 811 |
| Thread full-mode | 83 |
| Thread có comment/reply thật | 61 |
| Comment/reply | 647 |
| Content-only | 728 |
| Content-only dài từ 140 ký tự | 130 |
| URL chưa lấy được | 40 |

Nguồn bổ sung 33/33 file ngày 11/08/2026:

| Lớp | Số lượng |
| --- | ---: |
| File batch | 33/33 |
| URL import/xử lý | 657 |
| Bài lấy được content | 624 |
| `POST_ROOT_TIMEOUT` | 33 |
| Comment/reply | 0 |

Nguồn 33 file là `post_content_only`; dùng insight từ nội dung bài nhưng không được
suy diễn mức đồng thuận của cộng đồng vì không có comment.

### 4.4. Kho kiến thức chính

File nên đọc đầu tiên:

`/Users/tuyen.tq/Downloads/facebook-pod-research-3248800598584736/KHO-KIEN-THUC-POD-TONG-HOP.md`

Các file cùng bộ:

- `bao-cao-kien-thuc-pod.md`
- `cleaned-topic-index.md`
- `cleaned-facebook-posts.jsonl`
- `pod-dropship-keyword-data.json`
- `pod-dropship-keyword-data.md`
- `pod-dropship-keyword-snippets.csv`
- `DANH-GIA-POD-IDEA-BOARD-2026.md`

Kiến thức chính đã rút ra:

- POD vẫn cần quản lý research, design, provider, listing, traffic, cashflow, support, refund, reprint, chargeback, IP, tax và accounting.
- Người mới nên khóa một market, một audience, một product family, ba micro-niche và một ngân sách có thể mất.
- Etsy phù hợp học search demand; Shopify phù hợp xây brand/system nhưng không tự có traffic.
- Idea framework: `Audience × Buyer × Occasion × Emotion × Style × Product`.
- Buyer có thể khác wearer; creative và copy phải đổi theo buyer/occasion.
- Review 1–3 sao hữu ích để tìm unmet need.
- ROAS không phải profit; phải nhìn contribution margin, MER, LTV, refund, fee và fulfillment.
- Personalization, profession-specific, milestone/gifting và emotional use case xuất hiện nhiều trong kinh nghiệm thực chiến.
- Claim doanh số của vendor/webinar không được dùng làm benchmark nếu không có bằng chứng.
- Advice cộng đồng là hypothesis; policy/payment/tax/IP phải kiểm nguồn chính thức tại thời điểm triển khai.

## 5. Thành phần B — POD Trend Harvester extension

### 5.1. Vị trí và phiên bản

- Extension:
  `tools/POD all /pod-trend-harvester/`
- Manifest version hiện tại: `0.3.3`.
- README:
  `tools/POD all /pod-trend-harvester/README.md`
- Runbook:
  `docs/pod-trend-to-idea-runbook.md`
- Data contract:
  `docs/pod-trend-to-idea-data-contract.md`
- Unified spec đã approve:
  `docs/superpowers/specs/2026-08-09-pod-full-source-signal-to-idea-design.md`
- Implementation plan:
  `docs/superpowers/plans/2026-08-09-pod-full-source-signal-to-idea-implementation.md`

### 5.2. Hai chế độ khác nhau

#### A. US Broad Niche Discovery — mặc định để tìm niche mới

- Seedless, không bám nurse.
- Phủ tám family:
  - profession/workplace;
  - hobby/outdoor;
  - pet owner;
  - family/relationship;
  - regional/local;
  - lifestyle/routine;
  - recurring occasion;
  - culture/meme-safe.
- Nguồn source-wide:
  - Google Daily Trends;
  - TikTok Creative Center hashtag/video;
  - Reddit Popular;
  - X Explore;
  - Pinterest Trends.
- YouTube không chạy source-wide vì `/feed/trending` đã không còn là bề mặt Trending đáng tin; chỉ dùng search candidate-specific ở validation khi hỗ trợ.
- Export `pod-discovery-run/v1`.

#### B. Full-source có seed — legacy hoặc validation

- Nhập seed/candidate cụ thể.
- Nguồn gồm Google autocomplete, Etsy autocomplete, Etsy Marketplace, Google Trends, Reddit, TikTok và X tùy plan.
- Có Preview, Start, Stop, Resume, checkpoint và một-file NDJSON export.
- Không được biến `blocked`, `login-required`, `rate-limited`, `unsupported-region`, `parser-error` thành zero hoặc success.

### 5.3. Vai trò đúng của từng nguồn

| Nguồn | Ý nghĩa được phép dùng | Không được suy diễn |
| --- | --- | --- |
| Google Trends | recency, relative interest, seasonality | search volume tuyệt đối, sales |
| Google autocomplete | search language, relative suggestion rank | volume |
| Etsy autocomplete | buyer/search language | exact demand |
| Etsy Marketplace | product/price/competition surface | exact sales; `1,000+` không phải chính xác 1000 |
| TikTok | social attention/content velocity | purchase intent, profit |
| Reddit | discussion, pain point, insider language | buying demand |
| X | cultural velocity/timing | product safety hoặc demand |
| Pinterest | visual/aesthetic direction | sales |
| Meta ad longevity | quảng cáo tồn tại lâu | ROAS, revenue, margin, profit |

Mọi observation phải giữ URL, capture time, query, source, geo/locale, raw label,
metric thật và warning. Missing là `null`/absent, không được tự sửa thành `0`.

### 5.4. Cài vào Microsoft Edge

1. Mở `edge://extensions`.
2. Bật Developer mode.
3. Chọn Load unpacked.
4. Chọn thư mục:
   `/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app/tools/POD all /pod-trend-harvester`
5. Sau khi code thay đổi, luôn bấm Reload extension trước khi test.
6. Mở dashboard bằng icon extension.

VPN US chỉ là điều kiện hỗ trợ. Phải kiểm thêm country/region hiển thị trên trang.
Trong lượt validation gần nhất, Etsy vẫn hiển thị `Etsy Vietnam`, nên không được
gắn bằng chứng đó thành US chỉ vì AdGuard báo US.

### 5.5. Scheduler

- Mặc định daily khoảng 20:00 `Asia/Ho_Chi_Minh`.
- Có `Scan now` để chạy tay.
- Scheduler catch-up có thể tự chạy sau khi reload extension nếu đã qua giờ.
- Nếu chỉ muốn test, tắt daily checkbox trước khi reload.

### 5.6. Competitor/ad intelligence

Người dùng chỉ nhập website/domain đối thủ, thường 3–4 website.

Flow dự kiến/đã có nền:

1. Dedupe các biến thể URL về một domain.
2. Capture website snapshot ở home/product page.
3. Xác định brand/domain với confidence, không đoán advertiser identity khi evidence yếu.
4. Mở hoặc hướng dẫn kiểm Meta Ad Library, Google Ads Transparency và TikTok Top Ads.
5. Lưu observation, URL, timestamp và screenshot cho ad có thể biến mất.
6. So sánh theo thời gian; ad biến mất chỉ được ghi `missing this run`, không tự gọi là inactive.
7. Report tách observed fact, derived change và inference.

Các giới hạn:

- Public ad library không cung cấp spend, targeting đầy đủ, revenue, ROAS, margin hoặc profit.
- TikTok Top Ads là selected top ads, không phải toàn bộ ads của advertiser.
- X/Pinterest ad transparency hiện unavailable vì chưa qua live stability gate.
- Instagram discovery chưa bật vì chưa qua feasibility/stability gate.
- Không xuất cookie, token, visitor ID, session ID, full IP hoặc email cá nhân.

Checklist:

- `tools/POD all /pod-trend-harvester/COMPETITOR-MANUAL-TEST.md`
- `tools/POD all /pod-trend-harvester/COMPETITOR-SECONDARY-SOURCES.md`
- Skill phân tích riêng:
  `.codex/skills/pod-competitor-ad-intelligence/SKILL.md`

## 6. Thành phần C — skill `pod-keyword-to-idea`

### 6.1. Vị trí

`/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app/.codex/skills/pod-keyword-to-idea/SKILL.md`

Skill có scripts, schemas, policies, templates và tests trong cùng thư mục.

### 6.2. Trách nhiệm

Skill không crawl web. Nó:

1. Validate toàn bộ input và fail-closed với schema lạ/mixed/corrupt.
2. Normalize nhưng giữ raw/provenance.
3. Classify POD relevance.
4. Cluster theo business intent, không gom mọi broad/humor/gift/personalization thành một cụm.
5. Tách từng evidence dimension thay vì cộng metric khác bản chất.
6. Classify lifecycle Flash/Rising/Durable-Seasonal.
7. Chấm niche score với trạng thái `observed`, `inferred`, `missing`.
8. Quarantine IP trước khi sinh wording.
9. Tạo validation plan bounded cho Edge.
10. Merge enriched evidence chỉ bằng `derivedFromCandidateId`.
11. Chọn tối đa 20 opportunity đủ gate; bucket thiếu thì báo thiếu.
12. Tạo đúng 5 creative route, canonical prompt, model adapter và light/dark tokens.
13. Reconcile mọi candidate vào selected, review/IP hoặc rejected; không làm mất record.

### 6.3. Hai pass chuẩn

#### Pass 1 — Discovery → validation plan

Input:

`pod-discovery-run/v1` NDJSON từ extension.

Output trung gian:

- Discovery Inbox;
- lifecycle và niche score;
- IP Watchlist;
- danh sách 20–30 candidate cần xác minh;
- `pod-validation-plan/v1` JSON.

#### Pass 2 — Enriched run → design package

Input:

`pod-enriched-run/v1` NDJSON sau validation.

Output canonical gồm tám artifact:

1. `run-summary.json`
2. `raw-observations.jsonl`
3. `discovery-inbox.jsonl`
4. `ip-watchlist.jsonl`
5. `design-opportunities.jsonl`
6. `design-briefs.md`
7. `prompt-pack.json`
8. `rejected-candidates.jsonl`

Nếu chưa candidate nào đủ gate, `design-opportunities.jsonl` và prompt pack có
thể rỗng. Không được tự biến candidate review thành winner chỉ để đủ 20.

### 6.4. Trạng thái idea

- `raw-signal`: mới là tín hiệu.
- `hypothesis`: có audience/buyer/occasion/product premise nhưng evidence còn yếu.
- `research-qualified`: đáng bỏ công design/test, không đồng nghĩa đã bán được.
- `rejected`: hard gate hoặc evidence không đủ/sai scope.

Chỉ dùng từ `validated` sau khi có dữ liệu thị trường thật như impression, click,
ATC, purchase, contribution margin, refund và fulfillment.

## 7. Lượt Edge thực tế mới nhất — 13/08/2026

### 7.1. Discovery

File:

`/Users/tuyen.tq/Downloads/pod-discovery-2026-08-13T07-01-02-095Z.ndjson`

Kết quả:

- schema: `pod-discovery-run/v1`;
- extension: `0.3.3`;
- status: `completed`;
- tổng: 98 observation;
- Google Trends: 25, success;
- TikTok: 37, success;
- Pinterest: 5, success;
- Reddit: 28, success nhưng `geo=unknown` và fallback `r/popular`;
- X: 3, success;
- đây là broad discovery mới, không dùng lại dataset nurse.

### 7.2. Validation 20 candidate

Plan:

`output/pod-idea-runs/20260813-live-broad-discovery/validation-plan-curated-20.json`

Enriched export:

`/Users/tuyen.tq/Downloads/pod-enriched-2026-08-13T07-19-20-763Z.ndjson`

Kết quả:

- 60/60 step hoàn thành;
- 79 observation;
- Google autocomplete: 67, partial;
- Etsy Marketplace: 12, partial;
- Etsy autocomplete: 0, failed với `NEED_ETSY_TAB`;
- Etsy Marketplace thiếu một số metric như median review, shop concentration và title similarity;
- Etsy page hiển thị Vietnam nên geo US chưa được xác minh.

### 7.3. Gate result

- raw observation sau merge: 177;
- discovery candidate: 20;
- selected/research-qualified: 0;
- needs review: 20;
- rejected: 0;
- IP Watchlist: 0;
- kết luận trung thực: 20 idea dưới đây là **ranked hypotheses**, chưa phải winners.

### 7.4. 20 idea gần nhất

Nhóm A — đáng thiết kế thử trước:

1. `Solo Branch Society` — only-child humor.
2. `Center Found, Chaos Pending` — physics/STEM.
3. `Kiln Time, Quiet Mind` — pottery.
4. `Final Bell Orbit [YEAR]` — senior class/spirit.
5. `Fresh Set, Fresh Semester` — nail tech/back-to-school.

Nhóm B — có marketplace + discovery support:

6. `Blue Notes / Black Tie` — blues/classical music nerd.
7. `Set to Personal Mode` — personalized style identity.
8. `Commute-Proof? Allegedly.` — leaking coffee lid humor.
9. `Catch of the Timberline` — fishing/log humor.
10. `Operationally Married` — marriage humor/personalization.
11. `Porchlight Intelligence Unit` — nosy-neighbor badge.
12. `AFK Is Part of the Build` — programmer/workaholic recovery.

Nhóm C — search language tốt, marketplace chưa đủ:

13. `One Frame Before What’s Next` — senior picture day.
14. `Street Alchemy` — skateboarding.
15. `Complex Order, Simple Soul` — coffee order personality.
16. `Jar Day Society` — beekeeper/honey.

Nhóm D — original-first để thăm dò:

17. `Starter Kit Collector` — serial hobby collector.
18. `Night Shift: Sky Department` — meteor shower/stargazer.
19. `Unofficial Operations Department` — spouse của small-business owner.
20. `The Screen Is Asking Again` — tipping fatigue.

Chi tiết evidence và design direction:

`output/pod-idea-runs/20260813-live-broad-discovery-final/20-idea-hypotheses.md`

Canonical output folder:

`output/pod-idea-runs/20260813-live-broad-discovery-final/`

## 8. Những thử nghiệm thiết kế cũ và lý do không được hiểu sai

Các trial `Shift Compass`, `Name + Unit Frame` và nhóm nurse đã được dùng để thử
format design brief/prompt, không phải bằng chứng nurse là niche nên tiếp tục.

File liên quan:

- `docs/superpowers/specs/2026-08-13-shift-compass-name-unit-design.md`
- `docs/superpowers/plans/2026-08-13-shift-compass-name-unit-artwork.md`
- `docs/superpowers/specs/2026-08-13-seven-nurse-design-trials.md`
- `docs/superpowers/plans/2026-08-13-seven-nurse-design-trials.md`
- `output/pod-design-trials/`
- `output/pod-idea-runs/20260813-evergreen-30/idea-shortlist.md`

Các tên đã từng thử gồm `Quiet Confidence Workwear`, `Pulse & Path`, `Moonlit
Rounds`, `Care Across Coordinates`, `Pinning Day Orbit`, `Study to Scrubs` và
`Pre-Round Ritual`. Chúng chỉ là design-format experiment từ dataset cũ thiên
về nurse. Không được lấy chúng làm kết luận niche hiện tại.

## 9. Trạng thái test và code

Ở lượt gần nhất:

- extension tests: 250/250 pass;
- skill tests: 93/93 pass;
- validation UI trên Edge hiển thị `completed · checkpoint 60/60` và 79 observations;
- `git diff --check` pass;
- chưa commit.

Đã bổ sung/fix UI validation:

- progress hiển thị đúng checkpoint;
- Stop validation;
- Resume validation;
- Export enriched NDJSON;
- polling `GET_VALIDATION_JOB`;
- listener `VALIDATION_PROGRESS`;
- counter đọc từ `job.queryPlan.steps` thay vì field sai `job.plan.steps`.

Các file UI liên quan:

- `tools/POD all /pod-trend-harvester/app/app.html`
- `tools/POD all /pod-trend-harvester/app/app.js`
- `tools/POD all /pod-trend-harvester/tests/discovery-ui-contract.test.js`

Lưu ý Git:

- Worktree đang dirty với cả thay đổi không liên quan POD.
- Không chạy `git reset --hard`, không restore hàng loạt và không commit nếu người dùng chưa yêu cầu.
- Thư mục `tools/` từng có tình trạng không được Git bảo vệ/track đầy đủ; phải kiểm `git status --ignored` và `git ls-files` trước khi cho rằng code đã được lưu trong commit.

## 10. Vấn đề còn mở

### Ưu tiên cao

1. **Etsy autocomplete `NEED_ETSY_TAB`**
   - Validation đóng transient Etsy tabs và không giữ một persistent Etsy tab phù hợp.
   - Cần mở sẵn Etsy tab trước run hoặc sửa lifecycle tab rồi live-test lại.

2. **Etsy region chưa phải US**
   - AdGuard VPN báo US nhưng page vẫn hiển thị Etsy Vietnam.
   - Không được nâng `geo=US` nếu page/account/site region không chứng minh.

3. **Lifecycle chưa đủ dữ liệu**
   - Mới có một snapshot broad discovery.
   - Flash/Rising/Durable cần các capture có thể so sánh theo thời gian.
   - Vì vậy 20 idea mới nhất vẫn là `needsReview`.

4. **False-positive niche classification**
   - Regex từng hiểu sports team/city/brand phrase như Seattle Sounders, FC Dallas, Delta, Dodge thành niche hợp lệ.
   - Lượt gần nhất đã curate tay để không dùng chúng, nhưng logic cần harden và thêm regression tests.

5. **Marketplace evidence còn thiếu**
   - Etsy validation thiếu medianTopReviews, shopConcentration, titleSimilarity ở nhiều query.
   - Cần sửa parser/live flow trước khi nâng idea thành research-qualified.

### Acceptance/live verification còn cần duy trì

- Test mỗi source trên Edge thật sau khi reload extension.
- Ghi rõ login state và page-visible region.
- Chạy ba reload ổn định và ít nhất một MV3 worker restart đối với adapter mới/sửa lớn.
- Test Stop → partial export → Resume, không chỉ completed export.
- Reddit success hiện là fallback `r/popular`, không phải keyword search đầy đủ.
- X và Reddit phụ thuộc session/login/access state; không retry-loop khi bị gate.
- Meta parser có fixture test nhưng bản hiện tại cần real-page verification lại trước khi gọi verified.
- Instagram chưa support.

Các report debug/live:

- `docs/pod-trend-harvester-live-test-2026-08-12.md`
- `tools/POD all /pod-trend-harvester/FULL-SOURCE-LIVE-VERIFICATION.md`
- `tools/POD all /pod-trend-harvester/DISCOVERY-LIVE-BUG-REPORT.md`
- `tools/POD all /pod-trend-harvester/BUG-REPORT-2026-08-01-EDGE-US-REDDIT.md`
- `tools/POD all /pod-trend-harvester/SOURCE-REGION-MATRIX.md`

## 11. Flow vận hành đề xuất cho lần tiếp theo

### Chuẩn bị Edge

1. Kết nối AdGuard VPN US.
2. Mở Edge và xác minh bằng nội dung hiển thị trên từng source, không chỉ icon VPN.
3. Đăng nhập X/Reddit/TikTok nếu muốn dùng source cần session.
4. Mở một tab Etsy persistent và chọn/kiểm region phù hợp.
5. Reload unpacked extension và xác nhận version `0.3.3` hoặc version mới hơn.
6. Tắt daily scheduler nếu chỉ muốn chạy test tay.

### Discovery pass

1. Mở tab Discovery.
2. Chọn `US Broad Niche Discovery`.
3. Bấm `Scan now`.
4. Theo dõi từng source status và observation count.
5. Retry riêng source lỗi sau khi xử lý gate, không rerun toàn bộ nếu không cần.
6. Export `pod-discovery-run/v1` NDJSON.
7. Validate file trước khi phân tích.

### Skill pass 1

1. Gọi `$pod-keyword-to-idea` với discovery NDJSON.
2. Không cho sports/brand/city false positive lọt qua.
3. Review IP Watchlist.
4. Chọn khoảng 20–30 candidate có buyer/occasion/apparel premise rõ.
5. Xuất `pod-validation-plan/v1`.

### Validation pass trong Edge

1. Import validation plan vào extension.
2. Xác nhận tổng candidate và tổng step.
3. Start validation.
4. Kiểm progress/checkpoint và source status.
5. Nếu dừng, dùng Stop rồi export partial hoặc Resume từ checkpoint.
6. Khi complete, export `pod-enriched-run/v1`.

### Skill pass 2

1. Validate enriched NDJSON.
2. Merge bằng `derivedFromCandidateId`.
3. Recompute lifecycle và niche score.
4. Quarantine named IP.
5. Chỉ chọn idea đủ balanced gate.
6. Nếu selected < 20, báo phần thiếu; giữ candidates còn lại ở needs review.
7. Tạo năm route, canonical prompt, adapters và light/dark tokens.
8. Ghi đủ tám artifact canonical.

### Trước production

1. Search trademark/copyright/phrase chính thức và manual review.
2. Không dùng automated IP pass như legal clearance.
3. Tạo 2–5 artwork cho idea ưu tiên, không làm cả 20 ngay.
4. Tạo mockup/listing variant.
5. Test traffic/search/organic hoặc paid với ngân sách giới hạn.
6. Đo impression, CTR, CVR, ATC, purchase, contribution margin, refund và fulfillment.
7. Chỉ khi có buyer evidence thật mới gọi winner/validated.

## 12. Thứ tự công việc được đề xuất

1. Fix/pin persistent Etsy tab và xác minh Etsy US region.
2. Fix false-positive niche classification, thêm fixtures Seattle Sounders/FC Dallas/Delta/Dodge.
3. Chạy lại validation cho 20 candidate hiện tại thay vì discovery lại ngay.
4. Kiểm tra xem có candidate nào chuyển từ needsReview sang research-qualified.
5. Chọn 3–5 idea nhóm A để làm design brief hoàn chỉnh và artwork sáng/tối.
6. Sau một tuần chạy discovery snapshot lần hai để bắt đầu có lifecycle comparison.
7. Nhập 3–4 competitor website thật và chạy manual competitor/ad checklist.
8. Dùng kết quả market test quay lại cập nhật scoring/gate, tránh tối ưu chỉ theo public metrics.

## 13. Prompt bàn giao để dán vào account ChatGPT/Codex mới

```text
Tôi đang tiếp tục dự án POD Research Pipeline trong workspace:
/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app

Hãy đọc toàn bộ file sau trước khi làm bất kỳ thay đổi nào:
/Users/tuyen.tq/Documents/freelancer/vietminhglobal/app/docs/POD-RESEARCH-PIPELINE-HANDOFF.md

Sau đó đọc các entrypoint liên quan:
- tools/POD all /pod-trend-harvester/README.md
- .codex/skills/pod-keyword-to-idea/SKILL.md
- /Users/tuyen.tq/.codex/skills/facebook-pod-research/SKILL.md
- docs/superpowers/specs/2026-08-09-pod-full-source-signal-to-idea-design.md

Ràng buộc:
- Dùng Microsoft Edge thật khi cần live browser; không giả định Chrome hoặc browser in-app là Edge.
- Không bám dataset nurse cũ để chọn niche.
- Phân biệt observed fact, inference và recommendation.
- Không biến social attention/ad longevity thành sales hoặc profit.
- Không gọi hypothesis là winner/validated khi chưa có buyer data.
- Missing là missing/null, không tự bịa metric hoặc đổi thành zero.
- IP-sensitive candidate phải cách ly; original-first.
- Không reset/restore/commit các thay đổi hiện có nếu tôi chưa yêu cầu.
- Trước khi nói đã fix, phải chạy focused tests và live Edge verification tương xứng.

Trạng thái gần nhất:
- extension v0.3.3;
- discovery 98 observations;
- validation 60/60 steps, 79 observations;
- 20 candidates đều needsReview, chưa có research-qualified winner;
- lỗi chính còn lại: Etsy autocomplete NEED_ETSY_TAB, Etsy Vietnam region,
  marketplace metrics thiếu và niche regex false positives.

Nhiệm vụ đầu tiên của bạn là kiểm tra trạng thái repo hiện tại, xác minh các file
đầu ra còn tồn tại, rồi đề xuất bước tiếp theo dựa trên phần “Thứ tự công việc”
trong tài liệu handoff. Không sửa code cho đến khi tôi yêu cầu rõ.
```

## 14. Danh mục file cần mang theo nếu chuyển sang máy khác

Nếu chỉ đổi account trên cùng máy, file handoff và đường dẫn hiện tại là đủ.
Nếu chuyển sang máy khác, phải copy tối thiểu:

1. Repo hoặc archive các thư mục:
   - `tools/facebook-group-crawler-extension/`
   - `tools/POD all /pod-trend-harvester/`
   - `.codex/skills/pod-keyword-to-idea/`
   - `docs/` liên quan POD;
   - `output/pod-idea-runs/`;
   - `output/pod-design-trials/` nếu cần giữ design experiments.
2. Skill user-level:
   - `/Users/tuyen.tq/.codex/skills/facebook-pod-research/`
3. Downloaded raw data:
   - `/Users/tuyen.tq/Downloads/facebook-groups/`
   - `/Users/tuyen.tq/Downloads/facebook-pod-research-3248800598584736/`
   - discovery/enriched NDJSON ngày 13/08/2026.
4. Không copy browser cookies, token hoặc credential vào tài liệu/chat.

## 15. Nguyên tắc cuối cùng

Mục tiêu của hệ thống không phải “mỗi ngày bắt buộc phun ra 20 design”. Mục tiêu là:

> phát hiện tín hiệu rộng → hiểu đúng ý nghĩa của từng nguồn → xác minh buyer và
> marketplace → cách ly IP → tạo premise nguyên bản → test ít mẫu nhưng có luận
> điểm → dùng dữ liệu mua thật để quyết định winner.

Nếu evidence yếu, kết quả đúng là `needsReview` hoặc quota thiếu. Đó là hành vi
an toàn và hữu ích hơn một danh sách 20 idea nghe hay nhưng không có cơ sở.

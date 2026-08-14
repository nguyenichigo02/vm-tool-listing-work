# 30 POD evergreen-oriented design hypotheses

## Kết luận nhanh

- Input chính: `pod-signal-run-podrun-1786253964893-49dd28.ndjson` — 97 records, schema hợp lệ, SHA-256 `a1a320bd8e4f93e605cf911ab65fb67731ba89a4ac496bbd56cc1931d814d413`.
- Input tham khảo: `pod-keyword-signals-2026-08-09.jsonl` — 314 records, schema hợp lệ, nhưng 256 keyword bắt đầu bằng `nurse`.
- Phạm vi dữ liệu vì vậy chỉ đủ để tạo board cho niche **nurse apparel/gift**, không đủ để suy ra 30 niche độc lập.
- Trạng thái: **0 research-qualified, 30 hypothesis**. `Ổn định` bên dưới nghĩa là premise evergreen hoặc mùa vụ lặp lại, không phải doanh số đã được xác nhận.
- Quan sát trực tiếp: có search/marketplace language cho nurse shirt, gift, personalization, mug và sweatshirt; có Google Trends tương đối cho một số specialty/occasion.
- Suy luận: 30 hướng dưới đây là các creative mechanic khác nhau có thể test.
- Khuyến nghị: export run mới sau khi Reddit/X đã được sửa, chạy validation Etsy theo từng candidate, rồi chỉ promote candidate vượt gate.

## 30 ideas

No. | Lifecycle | Idea / audience | Buyer → wearer | Product | Original-first design premise | Evidence | Gate / caveat
---|---|---|---|---|---|---|---
1 | Durable | **Shift Compass** — general nurse identity | self/gift → nurse | tee, sweatshirt | La bàn tối giản, bốn hướng là prepare, care, chart, reset; hierarchy dạng emblem, không dùng slogan có sẵn | `nurse shirt`: `obs_6230a8fb`, `obs_4d71686f`, `obs_4afd689c` | Hypothesis; Etsy count là lower bound
2 | Durable | **Pulse & Path** — nurse life | self/gift → nurse | tee | Một đường nhịp chuyển thành con đường ca trực; visual metaphor thay vì icon stethoscope đơn lẻ | `nurse life shirt`: `obs_bb6f35f2`; broad market `obs_4d71686f` | Subcategory marketplace chưa validate
3 | Durable | **Moonlit Rounds** — night-shift identity | self/coworker → night nurse | dark tee, hoodie | Quỹ đạo mặt trăng đi qua các checkpoint ca đêm; 2–3 màu mực, đọc tốt trên nền tối | `night nurse`: `obs_918ab5db`; broad market `obs_4d71686f` | Specialty keyword cần validation riêng
4 | Durable | **Signal Keeper** — ICU | self/team → ICU nurse | tee, sweatshirt | Monitor waves được trừu tượng thành các dải tín hiệu cân bằng, không có claim cứu chữa | `icu nurse`: `obs_c5b3f076`; broad shirt `obs_4d71686f` | Relevance review; không dùng medical claim
5 | Durable | **Precision Circle** — operating room | self/team → OR nurse | tee | Bộ dụng cụ hình học tạo vòng tròn precision-team; icon tự vẽ, không mô phỏng logo bệnh viện | `or nurse`: `obs_b3fce70a`; broad shirt `obs_4d71686f` | Specialty marketplace chưa validate
6 | Durable | **Small Office, Big Calm** — school nurse | parent/staff/self → school nurse | tee | Phòng y tế học đường minh họa như một “calm station”; typography thân thiện, không trẻ hóa quá mức | `school nurse shirt`: `obs_cd0610c6` | Review: school/children context
7 | Durable | **Bright Brave Days** — pediatric nurse | coworker/gift → pediatric nurse | tee | Các khối màu thành huy hiệu “brave day”; tránh character, cartoon franchise và bệnh lý cụ thể | `pediatric nurse`: `obs_eb398eb8` | Sensitive-content review; children context
8 | Durable | **Care Across Coordinates** — travel nurse | self/partner → travel nurse | tee, hoodie | Bản đồ chấm và đường bay tạo nhịp compositional; cho phép personalize city pair | `travel nurse`: `obs_12b2310f`; custom `obs_b0e08a14` | City-specific demand chưa validate
9 | Durable | **Registered & Ready Grid** — RN identity | self/gift → registered nurse | tee | Modular grid: role, unit, year; wording generic, không sao chép slogan nghề nghiệp | `registered nurse`: `obs_3639e2a7`; personalized `obs_88f45aff` | Trademark search cho final wording
10 | Durable | **Clinical Layers** — nurse practitioner | self/graduation gift → NP | tee, sweatshirt | Layered rings tượng trưng assess, decide, follow-through; không đưa claim điều trị | `nurse practitioner`: `obs_472d9d1d`, `obs_e6ddf314` | Role demand cần marketplace validation
11 | Durable | **Care Team Backbone** — nurse assistant | self/team gift → nurse assistant | tee | Kết cấu cột sống hình học như metaphor cho teamwork, không claim “hero” sáo mòn | `nurse assistant`: `obs_9fd56dd5` | Single specialty signal
12 | Durable | **First Hello Crew** — labor & delivery | coworker/family → L&D nurse | tee, sweatshirt | Sunrise abstract + small handoff arc; celebratory nhưng không dùng baby character | `nurse gifts for labor and delivery`: `obs_e1373e86` | Gift language observed; product needs validation
13 | Durable | **Skill Has No Uniform** — men in nursing | self/gift → male nurse | unisex tee | Type-led statement về kỹ năng, dùng neutral clinical geometry; tránh stereotype giới | `nurse shirt for men`: `obs_58367c74` | Final phrase needs trademark clearance
14 | Durable | **Quiet Confidence Workwear** — on-shift use | self/team → nurse | heavyweight tee | Left-chest micro badge + oversized back system; hierarchy tối ưu mặc đi làm | `nurse shirts for work`: `obs_73bd106c`; broad market `obs_4d71686f` | Check workplace dress policies
15 | Durable | **Name + Unit Frame** — personalized identity | self/manager gift → nurse | tee, sweatshirt | Khung variable chứa name, unit, role; giữ composition khi tên dài | `custom/name/personalized`: `obs_b0e08a14`, `obs_baa2f860`, `obs_88f45aff` | Strong personalization language; unit demand untested
16 | Durable | **Established in Care** — personalized year | family/self → nurse | tee | Year nằm trong vòng timeline tối giản; optional graduation year, không dùng copied “est.” layout | `nurse shirt custom`: `obs_b0e08a14`; graduation `obs_624a2fc3` | Final phrase clearance required
17 | Durable | **Home Base / Next Shift** — travel personalization | partner/self → travel nurse | tee, hoodie | Hai tọa độ city nối bằng heartbeat-neutral dotted route; editable city/date | `travel nurse`: `obs_12b2310f`; personalized `obs_88f45aff` | Hypothesis combining two intents
18 | Seasonal-repeat | **Pinning Day Orbit** — graduation | family/classmate → new nurse | tee, sweatshirt | Pin hình học ở tâm, vòng tròn class year; gift-ready without school marks | `graduation gift`: `obs_0aad50ea`, `obs_624a2fc3` | Graduation repeats yearly; institution marks prohibited
19 | Durable | **Study to Scrubs** — future nurse/student | self/family → nursing student | tee, sweatshirt | Progress bar bằng icon tự vẽ từ notes đến badge; không promise career outcome | `future nurse shirt`: `obs_eb95e8e9` | Student buyer intent needs Etsy validation
20 | Seasonal-repeat | **Care Crew Roster** — Nurses Week team | manager/coworker → team | tee | Team-name roster composition, variable names on back; front micro-emblem | `nurse week gift`: `obs_0d972e8b`; `nurse week`: `obs_bf3cd11d` | Seasonal window; bulk-order validation needed
21 | Durable | **Pocket Tools Constellation** — badge/tool culture | self/coworker → nurse | tee, tote | Badge reel, penlight, tape and shears arranged as a constellation; all icons original | `nurse badge reel`: `obs_78da2102`; broad shirt `obs_4d71686f` | Tool shapes must remain generic
22 | Durable | **Listening Lines** — stethoscope abstraction | self/gift → nurse | tee | Tubing becomes a continuous-line landscape; no heart/cure claim | `stethoscope`: `obs_961e7cdd`; broad market `obs_4d71686f` | Generic symbol; differentiation test needed
23 | Durable | **Pre-Round Ritual** — beverage moment | coworker/self → nurse | mug, tee | Mug steam tạo shift timeline; dry humor without caffeine dependency claim | `nurse mug`: `obs_b2a85988`; funny shirt `obs_9a0b9bf9` | Mug marketplace language only one source
24 | Durable | **Off-Duty Comfort Club** — recovery/off shift | self/partner → nurse | sweatshirt, hoodie | Soft collegiate-style arc nhưng không dùng university marks; muted clinical palette | `nurse sweatshirt`: `obs_868a5ec1`, `obs_832c63f0` | Avoid protected collegiate layouts
25 | Durable | **Care Grows Here** — cute botanical | self/gift → nurse | tee | Botanical illustration mọc từ abstract care grid; không dùng phrase nếu trademark search fail | `nurse shirt cute`: `obs_056d8b20`; broad market `obs_4d71686f` | Phrase is proposed, not cleared
26 | Durable | **One More Note** — charting humor | self/coworker → nurse | tee | Endless paper loop / cursor motif; joke nằm ở composition, không sao chép meme quote | `nurse shirt funny`: `obs_9a0b9bf9`; search `obs_012db82d` | Original wording needs clearance
27 | Durable | **Handoff Relay** — teamwork | coworker/manager → nurse team | tee | Relay baton biến thành clipboard abstract; focus teamwork, not hero narrative | `nurse shirts for work`: `obs_73bd106c`; gift set language `obs_202e8603` | Team-gift demand needs validation
28 | Durable | **Scrub Spectrum** — workplace color identity | self/team → nurse | tee | Color bands represent shifts/units; light/dark garment versions share exact geometry | `nurse shirt design`: `obs_22fc280e`; work shirt `obs_73bd106c` | Unit/color associations must be user-selected
29 | Seasonal-repeat | **Midnight Rounds** — Halloween | self/team → nurse | dark tee | Moon, corridor perspective and generic friendly ghost shape; no horror franchise reference | `halloween nurse shirt`: `obs_522a32bb` | Seasonal; strict IP quarantine
30 | Seasonal-repeat | **Year in Care Ornament** — holiday keepsake | family/coworker → nurse | ornament | Name, year and unit arranged in snow-globe geometry; no hospital logo | `nurse ornament`: `obs_523f7f85`; personalized `obs_b0e08a14` | Seasonal and personalization validation required

## Top 10 nên design trước

1. Shift Compass
2. Name + Unit Frame
3. Quiet Confidence Workwear
4. Pulse & Path
5. Moonlit Rounds
6. Care Across Coordinates
7. Pinning Day Orbit
8. Study to Scrubs
9. Pre-Round Ritual
10. Off-Duty Comfort Club

Lý do ưu tiên: buyer/wearer/product rõ hơn, premise không phụ thuộc meme/news, có thể triển khai light/dark pair, và ít rủi ro IP hơn các specialty/seasonal concept.

## IP quarantine

Không dùng các keyword/creative direction liên quan `Silent Hill`, `Nurse Jackie`, celebrity/name-specific queries, sports/team marks, hospital/school logo, copied slogans hoặc artwork từ marketplace. Automated screen không phải legal clearance.

## Validation tiếp theo

1. Dùng 10 concept ưu tiên để tạo validation plan candidate-specific.
2. Thu Etsy marketplace result/competition cho từng specialty; giữ `1,000+` là lower bound.
3. Thu Reddit discussion language và X cultural velocity bằng extension đã sửa.
4. Chỉ promote sang `research-qualified` khi có purchase/marketplace evidence đúng candidate và một dimension độc lập.
5. Chạy trademark/copyright check cho final wording trước khi làm listing.

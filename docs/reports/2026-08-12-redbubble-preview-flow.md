# Redbubble Add new work — preview flow

Ngày kiểm tra: 2026-08-12  
URL: `https://www.redbubble.com/portfolio/images/new?ref=dashboard`  
Browser: Microsoft Edge, tab/profile đang mở sẵn.

## Kết luận ngắn

Phần preview hiện tại không phải một trang preview riêng. Nó gồm hai lớp:

1. Preview artwork gốc ở đầu form.
2. Grid `Product Previews` với mockup theo từng nhóm sản phẩm. Mỗi nhóm có nút `Edit`; bấm vào sẽ mở editor inline ngay bên dưới nhóm đó.

Flow editor đang hoạt động theo dạng canvas trái + settings phải: artwork có thể kéo để đổi vị trí, còn settings điều chỉnh file ảnh, căn giữa, màu nền, scale, pattern và availability/markup theo từng product.

## Trạng thái được quan sát

- Session đã vào đúng trang Add new work, profile hiển thị là `tuyendola97`.
- Artwork nháp đang hiện là thiết kế “America's 250th”; artwork preview đầu form có background `#ECC7C7`.
- Title hiện có trong form là `ỵ6j6u`; các trường tags/description vẫn là form nhập liệu.
- Product grid hiển thị mockup thực tế và trạng thái dạng `x/y ENABLED`, kèm nút `Edit` và nút `Enabled`/`Disabled`.
- Ví dụ đang thấy: `Phone Cases 7/7 ENABLED`, `Desk Mats 0/1 ENABLED`, `Mouse Pads 1/1 ENABLED`, `Pillows & Totes 2/2 ENABLED`, `Prints, Cards & Posters 7/7 ENABLED`.
- Accessibility tree đồng thời hiển thị nhãn `0% UPLOADED` trên các tile dù mockup vẫn render được; đây là một trạng thái cần theo dõi nếu muốn xác định upload progress có chính xác hay không.

## Flow preview đã test

### 1. Artwork preview đầu form

Bên trái là preview artwork gốc. Bên dưới có background color với mã HEX. Bên phải là các tab ngôn ngữ và metadata gồm Title, Main Tag, Supporting Tags, Description.

![Upload overview](assets/redbubble-preview-flow/01-upload-overview.png)

### 2. Product Previews grid

Mỗi product family được hiển thị bằng một hoặc nhiều mockup. Card cho biết số product đang enabled trên tổng số product trong family. Nút `Edit` mở phần thiết lập; nút màu xanh/xám là trạng thái enabled/disabled.

![Product preview grid](assets/redbubble-preview-flow/02-product-preview-grid.png)

### 3. Mở `Edit`

Đã mở `Edit` của `Phone Cases`. Editor xuất hiện inline dưới card:

- Bên trái: canvas mockup, có hướng dẫn `Click and drag to position your image`.
- Bên phải: panel `Design your products` cho `For all Phone Cases`.
- Preview card phía trên vẫn giữ nguyên trong lúc editor mở.

![Inline product editor](assets/redbubble-preview-flow/03-inline-product-editor.png)

### 4. Các control trong editor

Với `Phone Cases`, panel hiện có:

- `Replace image` và print size quan sát được là `1187×1852px`.
- `Center vertically` và `Center horizontally`.
- `Set background`: mở color picker trực tiếp, có ô nhập HEX; giá trị hiện tại là `#ecc7c7`.
- `Scale image`: slider, giá trị quan sát được là `39%`.
- `Choose pattern`: có ba lựa chọn `No pattern`, `Regular grid`, `Offset grid`.
- `Availability & Markup`: danh sách các model iPhone/Samsung, checkbox bật/tắt từng model và margin field mặc định `10.0%`.
- `Apply changes`: áp dụng thay đổi cho product family.

![Background color picker](assets/redbubble-preview-flow/04-background-color-picker.png)

![Pattern selector](assets/redbubble-preview-flow/05-pattern-selector.png)

### 5. Kết quả khi bấm `Apply changes`

Đã bấm `Apply changes` của `Phone Cases` với toàn bộ giá trị giữ nguyên, chỉ để kiểm tra behavior của nút:

- Không xuất hiện modal xác nhận.
- Editor vẫn mở inline sau thao tác.
- Canvas và preview card vẫn hiển thị bình thường, không thấy thay đổi hình ảnh vì không chỉnh giá trị nào trước đó.
- Không có toast success/error hiển thị trong accessibility tree ngay sau thao tác.
- Có thể đóng editor bằng chính nút `Edit`; sau đó trang quay lại Product Previews grid.

Ảnh trạng thái ngay sau khi Apply:

![After Apply changes](assets/redbubble-preview-flow/06-after-apply-changes.png)

Suy luận từ flow UI: `Apply changes` là bước áp dụng cấu hình của product family trong draft/editor; nó không phải bước publish artwork. Việc artwork có được lưu/publish lên portfolio hay không vẫn thuộc bước `Save work`, bước này không được bấm.

## Bổ sung: Standard Print Clothing và Advanced products

### Standard Print Clothing

Đã test đúng editor dạng screenshot #1:

- Product hiện tại là `Standard Print Clothing 23/26 ENABLED`.
- `Style` đang chọn `Essential T-Shirt`; dropdown có các lựa chọn như `Long Sleeve T-Shirt`, `Pullover Hoodie`, `Zipped Hoodie`, `Pullover Sweatshirt`, `Baseball ¾ Sleeve T-Shirt`, `V-Neck T-Shirt` và `Fitted T-Shirt`.
- Có chọn mặt `Front`/`Back`, các swatch màu áo và hai nút căn giữa dọc/ngang.
- `Size on product` ban đầu là `35%`. Bấm `Increment` một lần thành `36%`, canvas thay đổi kích thước artwork ngay; `Print size` vẫn là `2400×3200px`. Sau đó bấm `Decrement` để trả về `35%`.
- Đã bấm `APPLY CHANGES` với giá trị đã khôi phục; editor vẫn ở trong flow, không có modal/toast success/error quan sát được.

![Standard clothing size slider](assets/redbubble-preview-flow/07-standard-clothing-size-36.png)

### Advanced products

Đã kiểm tra đúng khu vực screenshot #2:

- Có heading `Advanced products` và link `Download the templates`.
- Ba card hiện tại là `Socks 0/1 ENABLED` nhưng Disabled, `Backpacks 1/1 ENABLED` và Enabled, `Duffle Bags 0/1 ENABLED` nhưng Disabled.
- Đã mở `Edit` của `Backpacks`. Editor riêng hiển thị `Print size: 3900×4575px`, scale hiện tại `96%`, căn giữa dọc/ngang, background, pattern và Availability & Markup cho product `Backpack` với margin `10.0%`.
- Đã bấm `Apply changes` của `Backpacks` khi không đổi giá trị; không bấm Save work.

![Advanced products grid](assets/redbubble-preview-flow/08-advanced-products-grid.png)

![Backpacks advanced product editor](assets/redbubble-preview-flow/09-backpack-editor.png)

Các product family khác có thêm control tùy loại sản phẩm, ví dụ default color, mặt Front/Back, background/pattern và scale riêng. Vì vậy editor dùng chung một flow nhưng schema control thay đổi theo product.

## Những gì không thực hiện

- Không bấm `Save work`.
- Không upload/replace file.
- Không bật/tắt product.
- Không tick User Agreement, mature content hoặc thay đổi visibility.
- Không kiểm tra persistence phía server; vì vậy báo cáo này xác nhận UI flow hiện tại, chưa xác nhận việc lưu thay đổi.

Sau khi kiểm tra, editor đã được đóng và tab Redbubble vẫn ở lại trong product preview grid; không có thao tác lưu nào được thực hiện.

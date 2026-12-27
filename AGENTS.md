# Thuốc Rẻ (thuocre.vn) Website

## Tổng quan dự án
Website catalogue dược phẩm **thuocre.vn** được nhân bản từ dữ liệu `antinpharma.vn`, dùng chung **Seller Center** (`https://sellercenter.antinpharma.vn`) và **API Worker / Tài khoản khách hàng** (`https://api.antinpharma.vn`, Worker `antin-orders` trong `D:\an-tin-pharma-website`).

## Quy tắc dữ liệu bắt buộc
1. **Nguồn giá bán (`CopyofLan`)**:
   - Google Sheet: `https://docs.google.com/spreadsheets/d/1ffgD7F5zld61nhJ8nEcCtaFXlCAypkh9elnXFHE6MAs/edit?gid=865132183`
   - Tab `Check`, dòng 2 là tiêu đề cột, lọc `sales_region_code = MIENNAM`, lấy **cột I (`giá hiển thị`)** dạng số gốc (`UNFORMATTED_VALUE`) với `PRICE_MULTIPLIER = 1000`.
   - Sản phẩm không có dòng `MIENNAM` hoặc cột I ≤ 0 / lỗi → hiển thị `"Liên hệ"`.
2. **Tồn kho Đà Nẵng (`Kho Đà Nẵng` duy nhất)**:
   - `Tồn Kho Đà Nẵng = max(0, Tồn MISA TongHop_SKU − Tồn sàn BD Data sàn)`.
   - Ngưỡng bán: `Tồn Kho Đà Nẵng ≥ 10` → `in_stock` (Còn hàng); `< 10` → `out_of_stock` (Hết hàng, chặn đặt hàng).
3. **Lô / Date kèm số lượng (MISA `GiaTon_API`)**:
   - Đọc từ bảng MISA `1fxi9eZOEHIfXnhJiXmzj8sBtdUQz-EQMqoOz1P-1_OE`, tab `GiaTon_API` (`Số lô`, `Hạn SD`, `SL tồn`).
   - Gộp các lô cùng `Hạn SD`, sắp xếp theo date gần nhất → xa nhất và **khấu trừ tồn BD theo FEFO (trừ date gần nhất trước)** để tổng số lượng các date khớp chính xác `Tồn Kho Đà Nẵng`. Khi tồn Đà Nẵng = 0 thì báo Hết hàng (không hiển thị lô).
4. **Bảo mật giá & tồn kho chi tiết (`PRIVATE_PRICES: true`)**:
   - `catalogue.js` công khai chỉ chứa trạng thái `in_stock` / `out_of_stock` của Kho Đà Nẵng — **không chứa giá, không chứa số lượng tồn và không chứa danh sách lô/date**.
   - Bảng giá cột I, số lượng tồn Đà Nẵng và bảng lô/date FEFO được đẩy riêng tư lên Worker `antin-orders` (`POST /admin/prices` với `site: "thuocre"`) và chỉ trả về qua `POST /prices` sau khi khách hàng đăng nhập tài khoản.
5. **Dùng chung Seller Center & Tài khoản khách hàng**:
   - Đăng ký / đăng nhập trên `thuocre.vn` lưu trực tiếp vào cùng `CustomerAccounts` Durable Object và quản lý chung trên `https://sellercenter.antinpharma.vn` (có nhãn nguồn `thuocre.vn` vs `antinpharma.vn`).
   - Liên hệ Zalo OA & Facebook giữ theo `antinpharma.vn`.

## Kiểm thử & Triển khai
- Chạy kiểm thử: `npm test`
- Đóng gói & triển khai Cloudflare Workers Static Assets (`thuocre-website`):
  ```sh
  node scripts/build-site.mjs --cloudflare
  npx wrangler deploy -c workers/wrangler-website.jsonc
  ```

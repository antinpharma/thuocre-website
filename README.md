# Thuốc Rẻ (`thuocre.vn`)

Website catalogue dược phẩm **thuocre.vn** nhân bản từ `antinpharma.vn`, vận hành bởi Công ty TNHH Dược phẩm An Tín.

## Điểm khác biệt chính so với `antinpharma.vn`
- **Tồn kho duy nhất theo Kho Đà Nẵng**: `Kho Đà Nẵng = max(0, Tồn MISA − Tồn BD)`. Sản phẩm có tồn Đà Nẵng `< 10` tự động đánh dấu **Hết hàng**.
- **Lô / Hạn sử dụng (Date) kèm số lượng từ MISA (`GiaTon_API`)**: gộp theo ngày `Hạn SD` (sắp xếp từ date gần nhất → xa nhất) và khấu trừ tồn BD theo quy tắc **FEFO** (trừ date gần nhất trước) để tổng số lượng các date khớp chính xác tồn Kho Đà Nẵng.
- **Nguồn giá bán**: cột **I (`giá hiển thị`)** trong tab `Check` của Google Sheet `CopyofLan` (`1ffgD7F5zld61nhJ8nEcCtaFXlCAypkh9elnXFHE6MAs`, `PRICE_MULTIPLIER = 1000`). Sản phẩm chưa có giá hợp lệ hiển thị `"Liên hệ"`.
- **Bảo mật giá & lô/date**: `catalogue.js` công khai chỉ xuất trạng thái `in_stock`/`out_of_stock` của Kho Đà Nẵng; khách phải đăng nhập để nhận bảng giá cột I, số lượng tồn Đà Nẵng và bảng Lô/Date qua `POST https://api.antinpharma.vn/prices`.
- **Dùng chung Seller Center & Tài khoản khách hàng**: dùng chung `https://sellercenter.antinpharma.vn` và `https://api.antinpharma.vn` (`antin-orders` Worker). Khách hàng và đơn hàng được gắn nhãn nguồn `thuocre.vn` / `antinpharma.vn` để quản lý tập trung.

## Kiểm thử & Triển khai
```powershell
npm test
node scripts/build-site.mjs --cloudflare
npx wrangler deploy -c workers/wrangler-website.jsonc
```

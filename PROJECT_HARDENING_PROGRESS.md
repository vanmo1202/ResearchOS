# Checkpoint kiểm tra và hoàn thiện ResearchOS

## DONE

- Nhánh `automation-ci-cd`, mốc Git `a6e82af`. Index ban đầu trống. Workspace có 19 file tracked đã sửa và 4 file mới của Chat Automation và WF01. Đã chụp trạng thái này làm baseline kiểm thử trong `/tmp/researchos-hardening.aohunM2r`.
- Đã đọc hai báo cáo Chat Automation, README, cấu hình CI và kiểm kê sơ bộ SQLite. PostgreSQL là database của ứng dụng. Các tham chiếu SQLite còn lại chủ yếu thuộc import, kiểm tra lịch sử và backup.
- Audit baseline npm ngày 2026-12-25 ghi nhận backend 15 cảnh báo (13 runtime), frontend 7 cảnh báo (6 runtime).
- Đã thay Cheerio bằng parse5 8.1.1, cập nhật KaTeX, semver, minimatch, React Router và Vite. Audit của cả backend và frontend, gồm toàn bộ cây và runtime, đều còn 0 cảnh báo. `npm ci` và hai Docker image kiểm thử build được.
- Đã bỏ gói native `sqlite3`. Fixture lịch sử chuyển sang `node:sqlite`; các test PostgreSQL bỏ biến và đường dẫn SQLite cũ. Giữ công cụ import, transfer, backup, rollback và SQL migrations hiện hành.
- Backend chạy trên PostgreSQL 18 cô lập đạt 246/246. Baseline thực tế đạt 242/244 do assertion định thời limiter và test cha. Readiness giờ đối chiếu tất cả checksum migration; test backup/restore trên 6.000 chunk giả xác nhận đủ bốn ledger và GIN phục vụ truy vấn.
- Fixture n8n trước sửa đạt 6/8, sau khi sửa transport fixture đạt 8/8. WF01 điều phối sáu job; WF03 đến nhánh trả kết quả. Python automation 16/16, operations 12/12; Compose validation chính thức đạt.
- Frontend hiện hành đạt 39 rebuild/rich content, 8 unified chat và 4 analytics trong lượt đầy đủ. Sau bản sửa giữ memory ID, suite Chat chạy trên production bundle đạt 9/9. Hai image thử đã build, gồm frontend mới nhất.
- Playwright legacy trước sửa đạt 73/109. Lượt sau đầu tiên đạt 97/110, gồm một ca mới. 13 ca còn lại đều đạt khi xác minh riêng. Kết quả tổng hợp theo từng ca là 110/110. Đã thu hẹp số trình duyệt sau khi thấy timeout và `ERR_NETWORK_CHANGED` khi nhiều tác vụ cùng chạy.
- Đã viết `PROJECT_HARDENING_REPORT.md`, phân loại test legacy, ghi thay đổi theo file và kiểm tra Git. Năm workflow, SQL migrations và Compose khớp `HEAD`; index trống và HEAD vẫn `a6e82af`.

## IN_PROGRESS

- Không còn lượt kiểm thử đang chờ kết quả.

## PENDING

- Xác minh trên môi trường triển khai thực tế trong đợt triển khai do operator phê duyệt. Phạm vi này chỉ gồm workspace và môi trường kiểm thử cô lập.

## BLOCKED

- Không có dữ liệu để xác minh WF05 trong Cloud hay export 23 giờ. Repository cấu hình 24 giờ và `Asia/Ho_Chi_Minh`; cần đối chiếu ở lần triển khai được phê duyệt.

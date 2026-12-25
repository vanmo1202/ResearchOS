# Báo cáo sửa lỗi NO_VERIFIABLE_EVIDENCE

Nhánh `automation-ci-cd`, HEAD `a6e82af`. Đợt sửa này bắt đầu từ working tree đã có thay đổi WF01 và Project Hardening. Run người dùng cung cấp là `973f2dfc-79cc-4dba-bbd7-73d702a04e51`.

## Nguyên nhân đã xác minh

1. Đường đọc HTML chi tiết của WF01 duyệt toàn tài liệu và giữ cả `title`, menu, footer và văn bản giao diện. Việc đổi từ Cheerio sang parse5 giữ hành vi đọc rộng đã có trước đó. Nguyên nhân nằm ở cách chọn vùng văn bản từ cây HTML.
2. Bộ lọc cũ yêu cầu tối thiểu 120 ký tự, nhận diện một số placeholder và chấm độ liên quan của toàn văn bản gộp. Tiêu đề có từ khóa nghiên cứu cộng với menu hoặc điều khoản có thể vượt bộ lọc. Mẫu YouTube 226 ký tự và Scribd 1.472 ký tự phù hợp với cơ chế này. Việc bộ lọc trả `accepted` khiến Collecting ghi nhận hai nguồn và không thêm `SOURCE_REJECTED`. Nội dung giao diện không tạo được trích đoạn trả lời câu hỏi. Không có HTML nguyên gốc của hai URL thực tế để xác định chính xác từng nút đã bị lưu.
3. Với `numberOfSources=2` và `searchMore=true`, Collecting chừa một chỗ ở vòng đầu. Khi hai nguồn đã được lưu qua hai vòng, Evaluating chạm trần nguồn và chọn `finish_with_gaps`. Ngân sách lúc đó vẫn còn, vì hồ sơ `long` cho phép tối đa tám lượt Tavily. Retry cũ dùng số dòng nguồn đã lưu để quyết định quay lại Collecting. Khi đủ trần, nó đề xuất Analyzing dù tập nguồn có thể không còn nội dung để phân tích.
4. Trong tối đa 5.000 dòng log gần nhất của backend có hai dòng HTTP 401. Logger chỉ ghi mã HTTP. Không tìm thấy method, endpoint hay Run ID nói trên trong các dòng đó. Chưa xác định các dòng này đến từ endpoint nào hoặc có cùng nguyên nhân với run.
5. Frontend gửi `Number(form.numberOfSources)` vào request tạo run. Backend nhận số nguyên từ 1 đến 30 và lưu trong snapshot. Playwright xác nhận chọn 2 gửi đúng 2. Giá trị này hợp lệ. Snapshot được cung cấp không cho biết ai đã chọn số 2 trong lần chạy thực tế.

## Logic sau sửa

- **Trích HTML WF01.** Đường đọc chi tiết với parse5 ưu tiên `article`, `main`, `section`, rồi dùng văn bản công khai bên ngoài nếu phần ưu tiên quá mỏng. Bỏ khối điều hướng, sidebar, quảng cáo, cookie, nút, nội dung ẩn và đoạn lặp nguyên văn. Giữ tiêu đề, tác giả, thời gian hợp lệ và canonical cùng hostname. Các đoạn giữ nguyên từ và ký hiệu sau chuẩn hóa khoảng trắng. Đường đọc thông thường của Chat vẫn dùng cách cũ.
- **Duyệt nguồn.** Phát hiện màn hình đăng nhập, paywall, video chỉ có tiêu đề, CAPTCHA, trang lỗi và nội dung giao diện chiếm ưu thế. YouTube và Scribd vẫn được chấp nhận khi HTML công khai có văn bản thực sự. HTTP không thành công hoặc việc đọc thất bại vẫn là `SOURCE_INACCESSIBLE`. Trang đọc được nhưng chưa đủ chất lượng tạo `SOURCE_REJECTED` với `reason`, ví dụ `SOURCE_ACCESS_REQUIRED`, `BOILERPLATE_CONTENT` hoặc `INSUFFICIENT_SOURCE_TEXT`. Giữ DNS pinning, xác minh redirect, SSRF guard, giới hạn tải, timeout và giới hạn số lượt.
- **Search và số nguồn.** Ứng viên bị loại không chiếm chỗ và không làm dừng duyệt các ứng viên còn lại. Các truy vấn kế hoạch, truy vấn dự phòng và truy vấn bổ sung theo câu hỏi thiếu tiếp tục dùng ngân sách hiện hành. Vẫn ưu tiên ứng viên khớp câu hỏi và tên miền học thuật/tổ chức khi xếp hạng. Điều đó không tự chứng nhận độ tin cậy. Khi đã đầy trần, Evaluating giải thích rõ lý do qua trường `reason` có sẵn. Nguồn lịch sử vẫn chiếm trần vật lý và URL đã lưu được bỏ qua để bảo toàn liên kết với chunk cũ.
- **Analyzing và retry.** Tách cảnh báo `NO_ELIGIBLE_SOURCE_CONTENT`, `NO_RELEVANT_SOURCE_CHUNKS` và `EVIDENCE_PROVIDER_EMPTY`. Sai source ID, chunk hoặc quote vẫn trả `INVALID_EVIDENCE_PROVENANCE`. Giữ kiểm tra nguyên văn trong cả chunk và nguồn, tính liên quan và bước Verifying. Lỗi provider và ngân sách vẫn theo đường lỗi sẵn có. Nếu không còn nguồn đầu vào đủ điều kiện, retry chọn Collecting khi còn chỗ và lượt tìm. Khi hết chỗ hoặc lượt tìm, run giữ `partial` và trả lý do trong `retry.reason`. Các dòng nguồn, chunk và liên kết lịch sử vẫn được lưu nguyên vẹn.

## Kiểm thử

Dùng hai snapshot của workspace, PostgreSQL 18 tạm trên Unix socket, và Gemini/Tavily giả lập ở lớp HTTP. Hai trang mẫu YouTube và Scribd là HTML tổng hợp. Không thực thi lại run thật hoặc dùng dữ liệu production trong test.

| Kịch bản trần hai nguồn | Trước | Sau |
|---|---|---|
| Trạng thái | `partial` | `completed` |
| Nguồn đã lưu | 2 trang giao diện | 2 tài liệu có nội dung |
| Bằng chứng | 0/4 câu hỏi | 4 bằng chứng phủ Q1–Q4 |
| Tavily / Gemini | 2 / 5 | 3 / 10 |
| Vòng cuối | 1 | 1 |

Fixture bổ sung kiểm tra menu/footer, video không transcript, login, paywall, CAPTCHA, JavaScript placeholder, 404, bài học thuật, nội dung lặp, canonical URL và công thức tiếng Việt. Kiểm tra trường hợp hết lượt mà không có nguồn hợp lệ, và trường hợp hai nguồn lịch sử đã chiếm trần. Bằng chứng từ fixture luôn đi qua các bước xác minh hiện hành.

- Backend **261/261**, gồm Chat Automation, WF01, kiểm tra không có nguồn hợp lệ, xác minh quote, SSRF và kiểm thử tương thích WF01–WF05. Bản đối chứng trên cùng fixture hai nguồn tái hiện đúng `partial`, 0 bằng chứng, 2 lượt Tavily, 5 lượt Gemini và vòng 1.
- Frontend **5/5** ca WF01 chọn lọc và **9/9** ca Chat. Vite build và kiểm tra định dạng frontend đạt.
- n8n CLI fixture **8/8** trên snapshot cuối. WF01 chạy đủ sáu job riêng, các ca handoff, timeout WF03 và lỗi bảo trì WF04 đi đúng nhánh.
- `npm audit` và `npm audit --omit=dev` cho backend và frontend đều ghi **0** cảnh báo. Không cập nhật dependency trong đợt này.
- Log đối chứng, build và kiểm thử nằm trong `/tmp/researchos-evidence.Xp6U75Jc/logs` trong phiên này.

## File đã sửa trong đợt này

- `backend/src/services/content.service.js`, `backend/src/services/source-quality.service.js` và `backend/src/providers/research.provider.js`
- `backend/src/services/research-retry.service.js`, `backend/src/services/run.service.js`, `backend/src/jobs/evaluating.job.js` và `backend/src/workers/runner.js`
- `backend/test/research-page-content.test.js`, `backend/test/wf01-coverage.test.js` và `frontend/tests/rebuild.spec.js`
- `RESEARCH_EVIDENCE_FIX_REPORT.md`

Giữ kiến trúc, API, schema, 5 workflow WF01–WF05, 6 giai đoạn, ngân sách, giới hạn nguồn và trích dẫn. Lockfile và provider giữ nguyên. Không khôi phục Cheerio hoặc SQLite. Không commit, push, build image, restart hay triển khai container đang chạy.

## Kiểm thử thủ công khi triển khai được phê duyệt

1. Xác nhận đúng project/volume và bản backup theo runbook. Từ thư mục gốc, kiểm tra cấu hình bằng `docker compose -p ai-research-agent config --quiet`. Khi có phép, chạy `docker compose -p ai-research-agent build backend frontend` từ working tree đã duyệt. Dùng cùng image backend cho worker và triển khai theo quy trình vận hành ResearchOS. [Quy trình vận hành](docs/PRODUCTION_OPERATIONS.md)
2. Tạo **run mới** với hai nguồn và bật tìm kiếm bổ sung. So `sourceCount`, `currentRound`, cảnh báo Collecting và các khoảng trống. Kiểm tra nguồn được chấp nhận có đoạn nội dung đọc được và quote trùng văn bản lưu. Với nguồn không thể đọc, xác nhận vẫn có kết quả `partial` và lý do phù hợp.
3. Mở bản Word/PDF, đối chiếu nguồn trích dẫn, hỏi một câu Chat trên PDF và một câu khi tắt Internet. Để định danh HTTP 401, đối chiếu timestamp với access log hiện có đã được lọc dữ liệu nhạy cảm.
4. Chỉ xác nhận sự cố thực tế đã được giải quyết sau lần chạy mới có phép trên môi trường phù hợp. Kết quả hiện tại xác nhận hành vi trên fixture, chưa xác nhận trực tiếp Gemini, Tavily, n8n Cloud hoặc hai URL thực tế.

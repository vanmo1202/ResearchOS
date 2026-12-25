# Bàn giao refactor backend ResearchOS

## Trạng thái tiếp nhận

Worktree đang ở nhánh `automation-ci-cd`, HEAD `c39a09b74da92ac13db2e70a620b5cacf9a6a23e`. Index trống. Diff ban đầu gồm 102 file tracked, cùng `backend/.prettierrc.json` và `PROJECT_CLEANUP_REPORT.md` chưa được theo dõi. Bản sao tiếp nhận được tạo từ nội dung worktree, bao gồm phần dọn dẹp trước đó của Codex.

Đã đọc transcript Antigravity và bản chụp AST trước khi định dạng. Antigravity đã tạo cấu hình Prettier và định dạng 74 file nguồn. So sánh độc lập cho thấy 76/76 mô-đun có AST chuẩn hóa giống bản chụp. Checkpoint cuối còn chờ các lượt bổ sung chú thích và vòng xác minh cuối.

## Phần đã tiếp tục

| Mô-đun | Thay đổi và cách đọc |
| --- | --- |
| `knowledge/chat.js` | `send` nhận ID phiên, owner và nội dung. `reserveTurn` giữ lease và ghi cặp tin nhắn trong một transaction. Phần giữa truy xuất dữ liệu và lập câu trả lời. `saveTurn` kiểm tra lease và phiên bản nguồn rồi lưu tin nhắn trước khi tạo ứng viên memory. |
| `workers/runner.js` | `recoverExpiredJobs` xử lý lease hết hạn trước khi `claim` nhận stage. `stageQuality` tách nhãn chất lượng của kết quả theo từng loại stage. `runOnce` vẫn chạy handler, gia hạn lease và chuyển tới `commit` hoặc `reject`. |
| `schedules/service.js` | `dispatch` tra lại ledger trước khi áp dụng hạn mức. Tách kiểm tra hạn mức theo ngày và số run đồng thời. Cả hai vẫn chạy trong transaction đang khóa lịch, trước khi tạo run và ghi ledger. |
| `services/research.service.js` | `prepareQueries` nhận đề bài và danh sách truy vấn, neo mỗi truy vấn vào đề bài rồi giữ phần tử đầu tiên của mỗi nhóm trùng. `searchAndCollect` giữ thứ tự tìm, lọc, thu thập, dịch và lưu. |
| `services/run.service.js` | Dùng một tập job thành công để tính danh sách stage hoàn thành và chất lượng từng stage. `progress` vẫn đọc trong một snapshot PostgreSQL nhất quán. |

42 file backend có thay đổi so với lúc tiếp nhận. Chú thích tiếng Việt tập trung vào lý do của các bước khó đọc, gồm quyền sở hữu, idempotency, giới hạn provider, vị trí transaction, phiên bản trích dẫn và thời điểm worker được ghi kết quả. File `server.js` được căn lại theo cấu hình Prettier đã có.

## Bản đồ backend

| Nhóm mô-đun | Đầu vào, luồng xử lý và đầu ra |
| --- | --- |
| `server.js`, `routes/`, `controllers/`, `middlewares/`, `validators/` | Express nhận request, áp dụng xác thực và validate đầu vào, rồi chuyển cho service. Controllers đóng gói kết quả hoặc chuyển lỗi tới error handler. Route nội bộ dùng xác thực dành cho automation. |
| `auth/index.js`, `auth/internal.js`, `auth/ownership.js` | Nhận cookie hoặc thông tin xác thực nội bộ, xác định user và owner, rồi kiểm tra quan hệ request/run/report trước khi controller dùng dữ liệu. `dashboard.js` và `analytics.js` trả số liệu của owner. |
| `config/`, `db/migrate.js`, `db/postgres/`, `models/` | Config đọc biến tiến trình, thiết lập pool và transaction. Migrator dùng ledger checksum để áp dụng SQL. Models chuyển ID và dữ liệu nghiệp vụ thành truy vấn, rồi trả bản ghi có hình dạng service đang dùng. |
| `services/research.service.js`, `services/run.service.js`, `services/evidence.service.js`, `services/report.service.js` | Nhận đề bài, ID hoặc tùy chọn run. Các service quản lý kế hoạch, tiến độ, nguồn, bằng chứng và báo cáo cho cả API đồng bộ và luồng xử lý qua worker. |
| `workers/`, `jobs/` | Worker nhận job và lease, tải snapshot, rồi nạp stage handler theo tên. Sáu stage đi từ planning đến verifying. Kết quả transaction quyết định job tiếp theo hoặc trạng thái cuối của run. |
| `providers/research.provider.js`, `services/llm.service.js`, `services/search.service.js`, `services/providers/tavily.provider.js` | Nhận truy vấn, prompt hoặc dữ liệu đã chọn. Các adapter áp dụng hạn mức và timeout rồi trả kết quả provider đã chuẩn hóa cho service hoặc stage. |
| `services/{content,chunk,relevance,source-quality,source-relevance,translation}.service.js` | Nhận URL, đề bài hoặc văn bản nguồn. Các mô-đun đọc/chuẩn hóa nội dung, chia đoạn, lọc theo phạm vi và tạo trường hiển thị tiếng Việt. |
| `services/research-budget.service.js`, `services/research-retry.service.js` | Nhận profile và trạng thái run để trả hạn mức, quyền retry và stage nên chạy lại. |
| `knowledge/{routes,common,documents,ingestion}.js`, `knowledge/pdf-child.cjs` | Nhận upload PDF và owner, lưu file và xếp job. Worker parse PDF bằng tiến trình con rồi lưu trang, chunks và trạng thái lập chỉ mục. |
| `knowledge/{chat,retrieval,research-context,unified-routing,auto-research,auto-budget,chat-errors,memory}.js` | Nhận câu hỏi và scope của phiên. Chọn ngữ cảnh từ tài liệu hoặc nghiên cứu đang mở, có thể bổ sung nguồn web theo quyền và hạn mức. Lưu câu trả lời có trích dẫn kiểm chứng và tạo memory ứng viên để duyệt. |
| `schedules/` | Nhận cấu hình lịch hoặc yêu cầu dispatch WF05. Kiểm tra owner, khóa ngày, hạn mức và ledger để trả một run duy nhất cho mỗi lịch/ngày. |
| `services/{report-export,run-export,report-docx,report-pdf,report-math,report-scaffold}.service.js`, `utils/normalizeMath.mjs` | Nhận báo cáo đã lưu hoặc một version của run. Dựng dữ liệu xuất, phân tích Markdown và công thức, rồi trả buffer DOCX/PDF cùng tên file. |
| `utils/` | Cung cấp các phép chuẩn hóa URL, nguồn và ngôn ngữ, cùng concurrency, retry, limiter, cấu hình, logging và phân loại lỗi provider. |

Để lần theo một thao tác, bắt đầu từ router, đọc service nhận dữ liệu, rồi tới model hoặc worker nơi cập nhật trạng thái. Với Chat, bắt đầu từ `knowledge/routes.js` và `send`. Với research bất đồng bộ, bắt đầu từ `routes/run.routes.js`, `run.service.js` và `workers/runner.js`. Với lịch, bắt đầu từ `schedules/routes.js` và `dispatch`.

## Kiểm tra trước và sau

| Kiểm tra | Tiếp nhận | Sau refactor |
| --- | --- | --- |
| Backend unit/integration/regression | 228/228 | 228/228 |
| Frontend build | Đạt | Đạt, output khớp byte với baseline |
| PostgreSQL 001–004, áp dụng hai lượt | Đạt | Đạt, ledger checksum khớp baseline |
| Docker Compose config với giá trị giả | Đạt | Đạt |
| Backend Prettier | Một cảnh báo ở `server.js` | 76/76 đạt |
| Backend Node syntax | Parser đọc được 76/76 | `node --check` đạt toàn bộ |
| Playwright rich content/rebuild | Kết quả 66/66 từ đợt cleanup trước | 66/66 trong 3,2 phút |

So sánh AST trước/sau cho thấy chỉ năm mô-đun nêu trong bảng refactor thay đổi cấu trúc thực thi. Danh sách SQL literals và các export công khai của cả năm khớp bản tiếp nhận. Bốn file migration, các test sẵn có, cấu hình triển khai và phần dọn dẹp bên ngoài backend khớp byte với bản tiếp nhận.

Hai lượt backend dùng PostgreSQL tạm qua Unix socket, cấu hình đã làm sạch, provider giả lập và HTTP giới hạn ở loopback. Backend dùng JavaScript chạy trực tiếp; bước build là Vite production build của frontend.

Phạm vi xác minh lần này là backend regression đầy đủ và bộ Playwright rich content, rebuild, reference và unified chat. Kiểm thử triển khai, provider thật và bộ Playwright legacy nằm ngoài lượt chạy này. Các PostgreSQL fixture đã dừng sau khi kiểm thử.

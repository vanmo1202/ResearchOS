# Kiểm tra và dọn dẹp dự án ResearchOS

Kiểm tra ngày 24/12/2026 trên nhánh `automation-ci-cd`, tại commit `c39a09b74da92ac13db2e70a620b5cacf9a6a23e`. Worktree hiện tại sạch trước khi bắt đầu. Việc kiểm thử dùng bản sao trong `/tmp`, PostgreSQL 18.7 khởi tạo riêng cho mỗi lượt qua Unix socket, môi trường đã loại bỏ cấu hình thật, khóa giả và HTTP giới hạn ở loopback. Các workflow n8n được kiểm tra trên export và fixture, với container tạm dùng image đã có sẵn.

## Kiến trúc và đường gọi

```mermaid
flowchart LR
  Browser[React / Vite] --> API[Express API]
  API --> PG[(PostgreSQL 18)]
  API --> PDF[PDF storage]
  Worker[Research Worker] --> PG
  Worker --> PDF
  Worker --> Gemini
  Worker --> Tavily
  n8n[n8n WF01–WF05] -->|Internal HTTP| API
```

| Phần | Điểm vào và phụ thuộc chính |
| --- | --- |
| Frontend | `frontend/index.html` → `src/main.jsx` → `App.jsx` → `AuthProvider`, `ProtectedRoute`, `AppLayout` và các page, kể cả route lazy. Các page dùng components, hooks, `apiClient`, `researchApi`, `runApi`, `knowledgeApi` và tiện ích. `VITE_API_BASE_URL`, Vite proxy và cấu hình Nginx quyết định đích của API. |
| API | `backend/src/server.js` nạp config, Express, middleware xác thực, CSRF và ownership. Hai router research/run dùng `research.controller.js` và `run.controller.js`, các service tương ứng và model request/plan/source/run. `/api/auth`, Dashboard, Analytics, Schedules, Documents, Chats và Memories có các handler riêng. `/internal` và `/internal/knowledge` phục vụ workflow qua service key và automation owner. |
| Research Worker | `backend/src/workers/index.js` → `runner.js` → sáu job `planning`, `collecting`, `analyzing`, `evaluating`, `composing`, `verifying`. Runner nạp job theo stage lúc chạy. Các job dùng Gemini, Tavily, relevance, evidence, budget/retry và kiểm chứng citation. Backend và n8n dùng cùng trạng thái job trong PostgreSQL. |
| PostgreSQL | `config/database.js` dùng `pg` pool và `db/migrate.js` để áp dụng migrations 001–004 theo checksum. SQLite nằm trong tooling chuyển đổi và test tương thích offline. |
| Knowledge và xuất báo cáo | Knowledge routes → document ingestion → tiến trình con `pdf-child.cjs` nạp PDF.js → PostgreSQL full-text retrieval, chat và memory. Báo cáo đi qua services DOCX/PDF và trình xử lý Markdown/Toán. KaTeX đang được dùng trên frontend, MathJax và tài nguyên font đang được dùng khi xuất tài liệu. |
| n8n | WF01 điều phối research run và theo dõi job. WF02 đọc trạng thái xử lý tài liệu. WF03 gọi Research Chat/RAG. WF04 bảo trì bộ nhớ. WF05 dispatch lịch nghiên cứu. Cả năm export ở `n8n/workflows/researchos-realigned/`; CI và scripts có kiểm tra cấu trúc, gói Cloud và fixture engine. |
| Vận hành | Compose chạy PostgreSQL, migration, backend, worker, frontend và n8n theo profile/cấu hình tương ứng. Docker build dùng hai context backend/frontend. `production-readiness.yml` chạy CI; `automation-ci-cd.yml` gọi lại workflow đó. `scripts/dev/` chứa automation Git/systemd, `scripts/ops/` chứa preflight, theo dõi và backup. |

Bản đồ kiểm tra 260 mô-đun JS/JSX và 16 CSS trước dọn dẹp, gồm static imports, lazy imports, CommonJS, dependency npm, CSS URLs, tài nguyên HTML và các đường gọi runtime đã đối chiếu. 1.266 liên kết trước, 1.237 sau. Cả hai lượt có 188 mục truy cập được từ các điểm vào ứng dụng. Sau dọn dẹp không còn lỗi module resolution trong phạm vi kiểm tra.

## Phân loại

| Nhóm | Phạm vi |
| --- | --- |
| KEEP | Các file đang tham gia đồ thị runtime, script, cấu hình, build, migration, test và deployment. Giữ nguyên migrations PostgreSQL, toàn bộ export WF01–WF05, cấu hình Compose/CI, lockfiles, sample release và tài liệu vận hành/khôi phục hiện hành. |
| CLEAN | CSS của component đã bỏ, một import thừa, test PDF và đường dẫn artifact kiểm thử, quy tắc ignore và các chỉ dẫn tài liệu. Từng đường dẫn nằm trong danh sách thay đổi bên dưới. |
| DELETE | Tám file React không có đường gọi qua entry point, router, lazy import, cấu hình hoặc test. Bốn hướng dẫn n8n trỏ đến JSON không còn trong repo. Cache, build output và thư mục rỗng đã xác minh nằm trong bảng thống kê local. |
| REVIEW | Các trường hợp còn giá trị tham chiếu hoặc cần xác nhận riêng được liệt kê ở phần cuối. Các file còn lại được giữ lại theo mặc định. |

## File đã xóa

| File | Bằng chứng |
| --- | --- |
| `frontend/src/pages/Workflow1Page.jsx` | Tên `Workflow1Page` trong router là alias của import `NewResearchPage.jsx`. Page cũ không còn route hay caller. |
| `frontend/src/components/research/ResearchForm.jsx` | Caller duy nhất là `Workflow1Page.jsx` cũ. Form đang phục vụ nghiên cứu nằm trong `NewResearchPage.jsx`. |
| `frontend/src/pages/ResearchChatPage.jsx` | Các route chat theo nghiên cứu và chat chung đều gọi `DocumentChatPage.jsx`. Chat hiện tại dùng `ChatPanel` và các API đã có. |
| `frontend/src/components/knowledge/MemoryReviewPanel.jsx` | Caller duy nhất là `ResearchChatPage.jsx` cũ. `AgentMemoryPage`, `MemoryCard`, API approve/reject và recall vẫn có caller. |
| `frontend/src/components/dashboard/ResearchOrbit.jsx` | SVG của dashboard editorial cũ. Dashboard hiện tại lấy banner từ nhóm tài nguyên reference. |
| `frontend/src/components/ui/MetricCard.jsx` | Dashboard hiện tại dựng `ref-stat studio-metric` trực tiếp. Các selector `studio-metric` còn dùng đã được giữ. |
| `frontend/src/components/ui/SectionHeading.jsx` | Heading của dashboard cũ đã được thay thế. Không tìm thấy consumer ngoài tài liệu lịch sử. |
| `frontend/src/components/ui/Skeleton.jsx` | Caller duy nhất là `MetricCard.jsx` cũ. `Spinner` và trạng thái loading của các page còn hoạt động. |
| `n8n/workflows/WORKFLOW1_SETUP.md` | Hướng dẫn import JSON đã gỡ, dùng cách gọi API đồng bộ và không xác thực. WF01 chính thức có hợp đồng riêng. |
| `n8n/workflows/WORKFLOW2_SETUP.md` | Hướng dẫn Search & Collect bằng export không còn tồn tại. Chức năng tìm và thu thập nguồn nằm trong research pipeline. |
| `n8n/workflows/WORKFLOW3_SETUP.md` | Hướng dẫn evidence/RAG của luồng cũ trỏ đến JSON đã gỡ. |
| `n8n/workflows/WORKFLOW4_SETUP.md` | Hướng dẫn export đã gỡ và mô tả lưu vào SQLite. API báo cáo và workflow chính thức vẫn có tài liệu riêng. |

## File đã chỉnh sửa

| File | Thay đổi |
| --- | --- |
| `.gitignore` | Bỏ quy tắc build trùng lặp, thêm cache Vite và sửa thứ tự rule để `.env.example` được nhận diện là template. |
| `frontend/src/pages/DocumentLibraryPage.jsx` | Bỏ import `Button` không có lời gọi. |
| `frontend/src/styles/editorial.css` | Bỏ 13 rule CSS và một animation chỉ thuộc những component đã ngừng dùng. |
| `backend/test/wf01-pipeline.test.js` | Giữ kiểm tra nội dung PDF, chuẩn hóa khoảng trắng do PDF.js trả về và giải phóng parser trong `finally`. Bỏ ghi ba file debug vào đường dẫn /tmp dùng chung. |
| `backend/test/report-export.test.js` | Bỏ ghi hai file debug DOCX/PDF vào /tmp. Các assertion kiểm tra định dạng, Unicode, nguồn và tính bất biến của bản ghi vẫn chạy. |
| `frontend/tests/{auth,editorial,rebuild,reference,research,workflow-ux}.spec.js` | Lưu screenshot vào `testInfo.outputPath()` của từng ca, thay cho tên dùng chung ở /tmp. |
| `README.md` | Sửa tám liên kết nội bộ hỏng và cập nhật hướng dẫn môi trường dev, kiểm thử, migration và n8n hiện hành. |
| `docs/knowledge-workspace.md` | Đánh dấu phần triển khai SQLite là lịch sử và liên kết tới runbook PostgreSQL cùng các export WF02–WF04. |
| `frontend/EDITORIAL_REDESIGN.md` | Ghi rõ các component cũ thuộc bản editorial trước đây và cập nhật vị trí screenshot. |
| `n8n/workflows/knowledge/README.md`, `n8n/workflows/v2/README.md` | Gắn nhãn tài liệu lưu trữ và đưa link tới export/runbook hiện hành. |
| `PROJECT_CLEANUP_REPORT.md` | Báo cáo kiểm tra này. |

## Dependency và dung lượng

Không có dependency npm được gỡ. Các package trực tiếp đều có caller qua import, CSS hoặc script. `nodemon` và `prettier` được gọi qua npm scripts; `sqlite3` và `fflate` phục vụ tooling/test; `pdfkit` cũng được frontend E2E resolve từ backend qua `createRequire`. Hai package manifest và ba lockfile khớp byte với baseline.

| Phạm vi | Kết quả |
| --- | --- |
| File dự án trong Git, chưa tính báo cáo mới | 397 → 385, giảm 12 file. Các file xóa có tổng 30.842 byte. |
| Dung lượng file dự án sau chỉnh sửa, chưa tính báo cáo mới | 4.635.761 → 4.603.556 byte, giảm 32.205 byte. |
| Artifacts trong worktree | Đã chuyển 211 file có thể tái tạo, tổng 14.754.737 byte, ra khỏi worktree. Gồm `frontend/dist/`, `frontend/test-results/`, cache Vite và Python. |
| Thư mục rỗng | Đã dọn `shared/`, `frontend/src/components/dashboard/` và cache Vite tạm trống. |
| Frontend build cô lập | 155 file ở mỗi lượt. Tổng output giảm từ 3.133.977 xuống 3.132.801 byte. |

## Kiểm thử trước và sau

| Kiểm tra | Trước | Sau |
| --- | --- | --- |
| AST/import, Node, Python, Bash và JSON | Đạt | Đạt |
| Prettier và Vite build | Đạt | Đạt |
| Backend unit, integration và regression | 227/228. PDF.js trả `Dàn   ý` trong test WF01. | 228/228 |
| Frontend math normalization | 5/5 | 5/5 |
| PostgreSQL migrate hai lần trên schema riêng | 4 migrations, chạy lặp đạt | 4 migrations, chạy lặp đạt |
| Python automation và operations | 16/16 và 12/12 | 16/16 và 12/12 |
| Compose render bằng cấu hình giả | Đạt với local, validation, staging/production, local recovery và n8n standalone | Đạt với cùng tập cấu hình |
| Đồ thị n8n | 5/5, 68 node và 80 kết nối | 5/5, 68 node và 80 kết nối |
| Playwright rich content và rebuild | 66/66 sau khi chạy lại 15 ca bị chặn nhầm bởi quy tắc DNS của Chrome | 66/66 |
| Playwright unified chat và analytics | 8/8 và 4/4 | 8/8 và 4/4 |
| Playwright legacy, PostgreSQL fixture | 77/109 đạt | 77/109 đạt, cùng 32 ca lỗi như baseline |
| n8n CLI fixture | 6/8 kịch bản đạt | 6/8 kịch bản đạt, kết quả JSON giống hệt baseline |

Repo có Prettier cho frontend và các kiểm tra cú pháp cho backend. Không có lệnh ESLint độc lập trong cấu hình repo.

Fixture n8n của WF01 dừng ở planning với `MOCK_PROVIDER_DISABLED`. WF03 trả HTTP 503 ở backend vì fixture bật mock ngoài ngữ cảnh Node test; n8n đi vào nhánh lỗi 502. Cả hai hành vi tái hiện trên baseline. Sáu kịch bản còn lại xác nhận WF02, WF04, WF05, WF01 handoff, nhánh timeout của WF03 và nhánh lỗi database của WF04. Không kiểm tra credential hay vận chuyển webhook trên instance triển khai.

Hai lượt Playwright legacy dùng bốn worker, schema riêng và cổng loopback riêng. Đối chiếu cả 109 kết quả theo tên ca cho thấy cùng 32 ca lỗi. Các lỗi gồm expectation về UI/route cũ, hợp đồng Chat cũ và timeout trình duyệt khi chạy song song. Các bộ rebuild/rich content, unified chat và analytics chạy riêng đều qua. [Cấu hình kiểm thử Playwright](frontend/playwright.config.js)

## Cần xem xét thêm

- `/health/ready` xác nhận migration 002. Operator vẫn cần kiểm tra ledger 004 và automation owner trước khi kích hoạt WF05.
- `backend/package.json` khai báo `main: index.js` trong khi runtime dùng npm script trỏ thẳng tới `src/server.js`. Giữ metadata vì thay đổi entry point của package ngoài phạm vi dọn dẹp.
- Bốn WebP trùng byte ở `design/reference/researchos_demo/` và `frontend/src/assets/reference/` thuộc hai điểm vào khác nhau. Bản thiết kế tĩnh mở trực tiếp, bản frontend đóng gói qua Vite.
- Các API nghiên cứu đồng bộ vẫn có consumer ở các page nguồn, bằng chứng hoặc báo cáo. Tài liệu migration SQLite, security, recovery, rollback và lịch sử kiểm thử vẫn có giá trị tham chiếu.
- Export n8n được lưu ở trạng thái inactive, cấu hình Header Auth nhưng chưa bind credential của môi trường triển khai. Kiểm thử fixture không kích hoạt workflow trên instance đang phục vụ.
- Workflow GitHub Actions `frontend-redesign.yml` vẫn có trigger riêng cho nhánh redesign. Cấu hình CI/CD được giữ theo yêu cầu.

## Khởi động lại

Với môi trường dev, cài dependency theo lockfile bằng `npm --prefix backend ci` và `npm --prefix frontend ci`. Đặt các biến `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` vào môi trường dev riêng và cấu hình origin trên backend đúng với URL frontend. Sau khi xác nhận database dev, chạy `npm --prefix backend run db:migrate`. Sau đó chạy `npm --prefix backend start`, `npm --prefix backend run worker` và `npm --prefix frontend run dev` trong ba terminal.

Với Compose, dùng project name và env file của stack đã xác minh. Chạy `docker compose -p ai-research-agent config --quiet` và `docker compose -p ai-research-agent ps` trước. Để đưa build frontend mới lên stack local, dùng `docker compose -p ai-research-agent up -d --no-deps --build frontend` trong cửa sổ triển khai đã chọn. Production dùng quy trình image và rollback đã có. [Runbook vận hành](docs/PRODUCTION_OPERATIONS.md)

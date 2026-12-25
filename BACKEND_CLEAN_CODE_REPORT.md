# BÁO CÁO DỌN DẸP & REFACTOR MÃ NGUỒN BACKEND (CLEAN CODE)

**Dự án**: ResearchOS (`~/projects/ResearchOS/backend/src/`)
**Ngày hoàn thành**: 2026-12-25
**Loại công việc**: Clean Code & Refactor thuần túy (bảo toàn 100% chức năng, API contract, lược đồ PostgreSQL, 6 giai đoạn WF01 và 5 workflow n8n)
**Kết quả kiểm thử**: **261/261 PASS** (0 lỗi, 0 bị bỏ qua) — khớp 100% với baseline trước khi refactor.

---

## 1. Tổng quan kiến trúc Backend

Backend của **ResearchOS** được xây dựng bằng **Node.js (CommonJS)** kết hợp **Express 5** và **PostgreSQL 18**, tách biệt rõ giữa hai tiến trình chạy độc lập trên cùng một cơ sở dữ liệu:

1. **API Server (`src/server.js`)**: Tiếp nhận HTTP request từ Frontend hoặc n8n, xác thực phiên đăng nhập (cookie + CSRF) hoặc token nội bộ, kiểm tra dữ liệu đầu vào, ghi trạng thái/hàng đợi vào PostgreSQL và trả phản hồi nhanh (không chặn HTTP bởi các tác vụ AI kéo dài).
2. **Background Worker (`src/workers/index.js`)**: Chạy hai vòng lặp polling độc lập:
   - **Vòng lặp nghiên cứu (`workers/runner.js`)**: Nhận (claim) từng `stage_jobs` của luồng nghiên cứu 6 giai đoạn (WF01), giữ khóa lease bằng heartbeat định kỳ 5 giây, gọi handler tương ứng và commit kết quả theo transaction nguyên tử.
   - **Vòng lặp lập chỉ mục PDF (`knowledge/ingestion.js`)**: Nhận từng `document_ingestion_jobs` (WF02), tách văn bản PDF trong tiến trình con giới hạn bộ nhớ (`knowledge/pdf-child.cjs`, 192 MB RAM) và lưu trang/chunks vào PostgreSQL FTS.

Kiến trúc phân lớp truyền thống giúp sinh viên dễ nắm bắt:

```
Client (Frontend / n8n)
  │
  ▼
Middleware bảo mật & xác thực (auth/index.js, auth/internal.js, auth/ownership.js)
  │
  ▼
Routes (routes/*.routes.js, knowledge/routes.js, schedules/routes.js)
  │
  ▼
Controllers / Route Handlers (controllers/*.controller.js)
  │
  ▼
Services & Providers (services/*.service.js, providers/research.provider.js, knowledge/*.js)
  │
  ▼
Models & PostgreSQL Pool (models/*.model.js, config/database.js -> pg.Pool)
```

---

## 2. Cấu trúc thư mục Backend

```text
backend/src/
├── server.js                      # Điểm khởi chạy Express HTTP Server & gắn toàn bộ route
├── auth/                          # Xác thực, phiên đăng nhập, phân quyền sở hữu, dashboard & analytics
│   ├── index.js
│   ├── ownership.js
│   ├── internal.js
│   ├── dashboard.js
│   └── analytics.js
├── config/                        # Nạp biến môi trường & cấu hình kết nối PostgreSQL
│   ├── database.js
│   └── environment.js
├── controllers/                   # Xử lý HTTP request/response cho Research & Research Run v2
│   ├── research.controller.js
│   └── run.controller.js
├── db/                            # Migration PostgreSQL (giữ nguyên schema SQL)
│   ├── migrate.js
│   └── postgres/
│       ├── 001_parity.sql
│       ├── 002_search_and_integrity.sql
│       ├── 003_fts_word_boundaries.sql
│       └── 004_research_schedules.sql
├── jobs/                          # 6 giai đoạn thực thi của luồng nghiên cứu WF01
│   ├── planning.job.js
│   ├── collecting.job.js
│   ├── analyzing.job.js
│   ├── evaluating.job.js
│   ├── composing.job.js
│   └── verifying.job.js
├── knowledge/                     # Phân hệ Tri thức: PDF, FTS RAG, AI Research Chat, Bộ nhớ Agent
│   ├── routes.js
│   ├── common.js
│   ├── documents.js
│   ├── ingestion.js
│   ├── pdf-child.cjs
│   ├── chat.js
│   ├── unified-routing.js
│   ├── auto-research.js
│   ├── auto-budget.js
│   ├── retrieval.js
│   ├── research-context.js
│   ├── memory.js
│   └── chat-errors.js
├── middlewares/                   # Middleware kiểm tra đầu vào cơ bản
│   └── validateResearch.js
├── models/                        # Truy vấn SQL tầng bảng requests, plans, sources, runs
│   ├── request.model.js
│   ├── plan.model.js
│   ├── source.model.js
│   └── run.model.js
├── providers/                     # Tích hợp Gemini & Tavily cho pipeline 6 giai đoạn
│   └── research.provider.js
├── routes/                        # Định tuyến API công khai và nội bộ
│   ├── research.routes.js
│   └── run.routes.js
├── schedules/                     # Nghiên cứu định kỳ (WF05)
│   ├── routes.js
│   └── service.js
├── services/                      # Nghiệp vụ lõi, RAG, xuất báo cáo Word/PDF, dịch thuật
│   ├── research.service.js
│   ├── run.service.js
│   ├── research-budget.service.js
│   ├── research-retry.service.js
│   ├── evidence.service.js
│   ├── report.service.js
│   ├── report-export.service.js
│   ├── report-docx.service.js
│   ├── report-pdf.service.js
│   ├── report-math.service.js
│   ├── report-scaffold.service.js
│   ├── run-export.service.js
│   ├── llm.service.js
│   ├── search.service.js
│   ├── content.service.js
│   ├── translation.service.js
│   ├── chunk.service.js
│   ├── relevance.service.js
│   ├── source-quality.service.js
│   ├── source-relevance.service.js
│   └── providers/
│       └── tavily.provider.js
├── utils/                         # Tiện ích dùng chung (retry, limiter, URL, chuẩn hóa toán học)
│   ├── concurrency.js
│   ├── geminiError.js
│   ├── geminiLimiter.js
│   ├── httpRetry.js
│   ├── language.js
│   ├── logger.js
│   ├── normalizeMath.mjs
│   ├── settings.js
│   ├── sourceNormalizer.js
│   └── url.js
├── validators/                    # Kiểm tra tính hợp lệ đầu vào Run & đầu ra Evaluating
│   ├── run.validator.js
│   └── evaluation.validator.js
└── workers/                       # Tiến trình Worker nền, cơ chế lease & healthcheck
    ├── index.js
    ├── runner.js
    └── health.js
```

---

## 3. Nhiệm vụ của từng thư mục

| Thư mục | Nhiệm vụ chính |
| :--- | :--- |
| `src/server.js` | Khởi tạo ứng dụng Express, cấu hình CORS, header bảo mật, middleware xử lý lỗi tập trung, endpoint `/health/live` & `/health/ready`, và gắn toàn bộ router. |
| `src/config/` | Đọc file `.env` (có cơ chế cách ly khi chạy test) và quản lý pool kết nối PostgreSQL (`db.get`, `db.all`, `db.run`, `db.transaction`). |
| `src/auth/` | Quản lý đăng ký/đăng nhập (scrypt + session cookie + CSRF), chặn brute-force, xác thực token nội bộ cho n8n, kiểm tra quyền sở hữu tài nguyên (`ownership.js`), dữ liệu bảng điều khiển (`dashboard.js`) và thống kê (`analytics.js`). |
| `src/routes/` | Định nghĩa bản đồ đường dẫn REST API cho `/api/research`, `/api/runs` và các endpoint nội bộ `/api/internal/runs`. |
| `src/controllers/` | Nhận request từ Express, kiểm tra quyền/tham số và gọi xuống tầng `services/`, sau đó định dạng JSON hoặc stream file tải về (`.docx`, `.pdf`). |
| `src/models/` | Chứa các truy vấn SQL làm việc trực tiếp với các bảng `requests`, `research_plans`, `sources`, `research_runs`, `stage_jobs`, `analysis_versions`, `report_versions`. |
| `src/services/` | Chứa toàn bộ logic nghiệp vụ: khởi chạy/hủy/retry run, tính ngân sách token & API, lọc chất lượng và độ liên quan của nguồn, tải trang web an toàn (chống SSRF bằng `parse5`), gọi Gemini/Tavily, dịch thuật tiếng Việt và xuất báo cáo Word/PDF có công thức LaTeX. |
| `src/providers/` | Cài đặt `research.provider.js` — cầu nối gọi Gemini và Tavily chuyên biệt cho 6 giai đoạn WF01 kèm trừ ngân sách nguyên tử trước khi gọi mạng. |
| `src/jobs/` | Cài đặt 6 hàm handler tương ứng 6 giai đoạn: `planning`, `collecting`, `analyzing`, `evaluating`, `composing`, `verifying`. |
| `src/workers/` | Vòng lặp tiến trình nền, nhận job theo lease + generation fencing, gửi heartbeat, tự động khôi phục job hết hạn lease và ghi file heartbeat cho Docker healthcheck. |
| `src/knowledge/` | Quản lý tài liệu PDF (upload stream Busboy, lập chỉ mục bằng tiến trình con), RAG tìm kiếm toàn văn PostgreSQL FTS, AI Research Chat Automation và quản lý bộ nhớ dài hạn có phê duyệt (WF03, WF04). |
| `src/schedules/` | Quản lý lịch nghiên cứu định kỳ và thực thi dispatch theo cửa sổ ngày Việt Nam (`Asia/Ho_Chi_Minh`) có tính idempotent (WF05). |
| `src/validators/` | Ràng buộc chặt đầu vào khởi tạo Run (`run.validator.js`) và lược đồ đóng cho kết quả đánh giá độ phủ (`evaluation.validator.js`). |
| `src/utils/` | Các hàm hỗ trợ độc lập: chuẩn hóa URL, nhận diện ngôn ngữ, kiểm soát tốc độ gọi Gemini (`geminiLimiter`), phân loại lỗi Gemini, retry HTTP, chuẩn hóa cú pháp LaTeX (`normalizeMath.mjs`). |
| `src/db/` | Chạy các file migration SQL theo thứ tự và kiểm tra checksum SHA-256 của schema (giữ nguyên toàn bộ file `.sql`). |

---

## 4. Nhiệm vụ của từng file mã nguồn quan trọng

- **`src/server.js`**: Khởi tạo HTTP server, áp dụng `securityHeaders`, giới hạn kích thước JSON `100kb`, phân luồng route công khai (yêu cầu session + CSRF) và route nội bộ (yêu cầu Bearer token riêng cho n8n), kiểm tra toàn bộ migration ở `/health/ready`, và chuẩn hóa phản hồi lỗi (ẩn chi tiết nội bộ nhưng cho phép các thông điệp an toàn như `safeKnowledge` hoặc `INVALID_INPUT`).
- **`src/config/database.js`**: Đóng gói `pg.Pool`, cung cấp 4 phương thức cốt lõi (`get`, `all`, `run`, `transaction`) sử dụng chuẩn `BEGIN` / `COMMIT` / `ROLLBACK` trên cùng một client connection.
- **`src/auth/index.js`**: Quản lý tài khoản và phiên đăng nhập bằng `crypto.scryptSync` + `timingSafeEqual`, chính sách mật khẩu, khóa tạm khi đăng nhập sai nhiều lần, tạo cookie `HttpOnly`/`SameSite=Lax`, phát hành CSRF token và thu hồi phiên cũ khi đổi mật khẩu.
- **`src/services/run.service.js`**: Điều phối vòng đời `research_runs`: tạo run mới kèm `Idempotency-Key` trong transaction, lấy snapshot tiến độ nhất quán, hủy run, phát hành outbox cho n8n và thử lại từ đúng giai đoạn lỗi.
- **`src/services/research-retry.service.js`**: Chính sách định tuyến điểm bắt đầu khi người dùng bấm "Thử lại" (ví dụ: thiếu bằng chứng nhưng đã có nguồn hợp lệ thì chạy lại từ `analyzing`; chưa có nguồn hợp lệ thì chạy lại từ `collecting`; luận điểm chưa được xác minh thì soạn lại từ `composing`).
- **`src/services/research-budget.service.js`**: Tính ngân sách tối đa cho từng độ dài báo cáo (`short`, `medium`, `long`) và số lượng nguồn đã chọn (`searchCalls`, `llmCalls`, `chunksPerQuestion`, `evidencePerQuestion`, `claimsPerQuestion`).
- **`src/providers/research.provider.js`**: Thực thi 3 thao tác AI/Search chính của WF01 (`plan`, `collect`, `extract`) với cơ chế trừ ngân sách vào DB trước khi gọi HTTP, xếp hạng kết quả Tavily, bắt buộc tải trang trực tiếp và xác minh từng đoạn trích nguyên văn (`originalQuote`).
- **`src/workers/runner.js`**: Bộ máy thực thi job đáng tin cậy: `recoverExpiredJobs` -> `claim` -> `context` -> gọi stage handler -> `commit` (xác minh lại lease + generation + provenance) hoặc `reject` (retry exponential backoff cho lỗi tạm thời).
- **`src/services/content.service.js`**: Tải nội dung trang web an toàn (kiểm tra DNS chống SSRF vào IP nội bộ, giới hạn kích thước/redirect), dùng `parse5` để lọc bỏ thanh điều hướng/viewer chrome và giữ nguyên văn bản chứa ký hiệu toán học.
- **`src/services/source-relevance.service.js` & `source-quality.service.js`**: Cổng lọc nguồn hoàn toàn tất định (không gọi AI): chuẩn hóa tiếng Việt không dấu, ánh xạ từ đồng nghĩa Việt–Anh, loại bỏ trang rác/URL mock và đảm bảo mọi bằng chứng đều truy ngược được về nguồn hợp lệ.
- **`src/services/report-export.service.js`, `report-docx.service.js`, `report-pdf.service.js`, `report-math.service.js`**: Chuyển Markdown báo cáo và công thức LaTeX (vẽ thành ảnh PNG cục bộ bằng MathJax + Sharp) sang file Word học thuật chuẩn Việt Nam (có trang bìa, mục lục, bảng OOXML) và file PDF đa trang (phông Liberation Serif Unicode).
- **`src/knowledge/chat.js`, `unified-routing.js`, `auto-research.js`, `retrieval.js`, `memory.js`**: Trái tim của AI Research Chat — phân loại câu hỏi, kiểm tra phạm vi nghiên cứu, chọn chiến lược (`RESEARCH_RAG`, `DOCUMENT_RAG`, `RESEARCH_WEB_SEARCH`, `RESEARCH_EXPLANATION`), truy xuất FTS song ngữ, kiểm chứng trích dẫn đầu ra và quản lý ứng viên bộ nhớ.

---

## 5. Giải thích luồng xử lý từ API đến PostgreSQL

Lấy ví dụ luồng người dùng tạo một lượt nghiên cứu mới (`POST /api/research/:id/runs`):

1. **Xác thực & phân quyền**: `server.js` chạy `attachSession` (đọc cookie phiên từ bảng `user_sessions`), `requireAuth` (từ chối nếu chưa đăng nhập) và `requireCsrf` (so khớp header `X-CSRF-Token`).
2. **Định tuyến**: `routes/run.routes.js` chuyển request tới `controllers/run.controller.js`.
3. **Kiểm tra đầu vào**: `run.controller.js` gọi `auth/ownership.js` xác minh nghiên cứu thuộc `req.owner`, rồi gọi `validators/run.validator.js` kiểm tra `Idempotency-Key` và các tùy chọn (`language`, `numberOfSources`, `searchMore`, `orchestration`).
4. **Ghi nguyên tử vào PostgreSQL**: `services/run.service.js` mở một `db.transaction`:
   - Kiểm tra `Idempotency-Key` trong bảng `research_runs` (nếu trùng thì trả lại run cũ, không tạo trùng).
   - Lưu bản ghi mới vào `research_runs` kèm `input_snapshot_json` (đóng băng đề bài tại thời điểm chạy).
   - Gọi `models/run.model.js` tạo job đầu tiên (`planning`) trong `stage_jobs`, ghi bản ghi `dispatch_outbox` (nếu điều phối qua n8n) và ghi sự kiện `run.created` vào `run_events`.
5. **Phản hồi HTTP 202**: API trả ngay `runId` và trạng thái `queued` cho Frontend. Tiến trình Worker nền sẽ tự động nhận job và chạy tiếp.

---

## 6. Giải thích luồng nghiên cứu 6 giai đoạn

Toàn bộ luồng WF01 đi qua đúng 6 giai đoạn cố định trong `src/jobs/`:

1. **`planning.job.js` (Lập kế hoạch)**: Từ đề bài (`topic`, `scope`, `goal`), gọi Gemini tạo danh sách câu hỏi nghiên cứu và các truy vấn tìm kiếm ban đầu, sau đó neo lại vào chủ đề đề bài bằng `focusPlan`.
2. **`collecting.job.js` (Thu thập nguồn)**: Ưu tiên câu hỏi còn thiếu bằng chứng (ở vòng `search_more`), gọi Tavily tìm kiếm, xếp hạng kết quả, tải trực tiếp nội dung trang đích qua `content.service.js`, lọc chất lượng bằng `source-quality.service.js` và lưu vào `source_versions` + cắt nhỏ thành `source_chunks_v2` (cửa sổ 1000 ký tự, bước nhảy 900).
3. **`analyzing.job.js` (Phân tích & trích bằng chứng)**: Chọn các đoạn chunk liên quan nhất cho từng câu hỏi (`selectPassages`), gửi theo lô 2 câu hỏi tới Gemini để trích xuất `originalQuote` nguyên văn. Mọi trích dẫn đều bị kiểm tra lại phải xuất hiện nguyên văn trong chunk và nguồn gốc, đồng thời giữ lại bằng chứng hợp lệ của vòng trước.
4. **`evaluating.job.js` (Đánh giá độ phủ)**: Kiểm tra câu hỏi nào chưa có bằng chứng hoặc chỉ có ít hơn 2 nguồn đối chiếu độc lập. Từ đó chọn một trong 3 hành động theo `evaluation.validator.js`:
   - `compose_report` (khi `coverage === "sufficient"`),
   - `search_more` (quay lại `collecting` tối đa 2 vòng nếu còn ngân sách và suất nguồn),
   - `finish_with_gaps` (chuyển sang soạn báo cáo nhưng phải công bố rõ khoảng trống).
5. **`composing.job.js` (Soạn thảo báo cáo)**: Soạn từng câu hỏi riêng biệt dựa hoàn toàn trên các đoạn trích đã được kiểm định. Mỗi đoạn văn được đăng ký thành một `claim` (`C1`, `C2`...) gắn với `evidenceId` và nhãn trích dẫn `[1]`, `[2]...`, rồi ghép thành báo cáo Markdown theo khung chuẩn của `report-scaffold.service.js`.
6. **`verifying.job.js` (Kiểm chứng trích dẫn & chốt kết quả)**:
   - Kiểm tra cấu trúc nghiêm ngặt: mọi tiêu đề và mọi đoạn văn trong báo cáo phải thuộc danh sách thông báo chuẩn hoặc danh mục `claims` đã đăng ký (không cho phép lén chèn văn bản không có bằng chứng).
   - Gọi Gemini đối chiếu ngữ nghĩa từng lô 10 luận điểm với `originalQuote` gốc.
   - Chỉ đánh dấu run là `completed` khi toàn bộ cấu trúc hợp lệ, mọi trích dẫn được xác minh (`verified`), độ phủ đủ và không có khoảng trống; ngược lại đánh dấu `partial` kèm mã lý do cụ thể (`reasonCodes`).

---

## 7. Giải thích Chat Automation và RAG

Phân hệ AI Research Chat nằm trong `src/knowledge/`:

- **Điều phối chiến lược (`unified-routing.js`)**: Phân tích câu hỏi (hỗ trợ tiếng Việt, câu hỏi tiếp nối, lý thuyết, bài tập, so sánh, lập trình), kiểm tra phạm vi nghiên cứu và chọn đúng 1 trong 4 chiến lược hiện có: `RESEARCH_RAG`, `DOCUMENT_RAG`, `RESEARCH_WEB_SEARCH`, `RESEARCH_EXPLANATION`.
- **Truy xuất RAG không cần Vector DB (`retrieval.js`, `research-context.js`, `source-relevance.service.js`)**: Dùng PostgreSQL Full-Text Search kết hợp mở rộng từ đồng nghĩa Việt–Anh cục bộ (`searchTerms`), chấm điểm ưu tiên bằng chứng trực tiếp, cân bằng ngữ cảnh giữa PDF dài, bằng chứng WF01, báo cáo nghiên cứu và nguồn Internet (có tái sử dụng cache web 30 phút cho truy vấn xác minh).
- **Quản lý ngữ cảnh & bộ nhớ (`chat.js`, `memory.js`)**: Chọn lọc lịch sử hội thoại liên quan trong giới hạn ngân sách (`auto-budget.js`), không tự lưu thông tin nhạy cảm vào bộ nhớ dài hạn và giữ nguyên cơ chế người dùng phê duyệt bộ nhớ (`pending` -> `approved`/`rejected`).
- **Kiểm chứng đầu ra & hiệu chỉnh có giới hạn (`auto-research.js`, `chat-errors.js`)**: Xác minh mọi trích dẫn `[n]` trước khi lưu tin nhắn; cho phép tối đa 1 lần hiệu chỉnh nếu đầu ra sai định dạng trích dẫn và còn ngân sách; khi provider thất bại trả mã lỗi cấu trúc an toàn (không bao giờ trả dữ liệu giả).

---

## 8. Giải thích Worker và n8n

### Tiến trình Worker (`src/workers/`)
- **`index.js`** chạy hai vòng lặp đồng thời để việc lập chỉ mục PDF không bị chặn bởi một lượt nghiên cứu dài, đồng thời ghi timestamp ra `/tmp/research-worker-heartbeat` mỗi 10 giây.
- **`runner.js`** bảo vệ an toàn đa tiến trình bằng cơ chế **lease + generation fencing**: mỗi lần `claim` sẽ tăng `generation` và đặt `locked_until = now + 30s`; trong khi chạy handler sẽ gia hạn lease mỗi 5 giây; trước khi `commit` hoặc `reject` luôn kiểm tra `ownsLease(tx, job, owner)` để đảm bảo một worker bị treo cũ không bao giờ ghi đè kết quả của worker mới.
- **`health.js`** kiểm tra file heartbeat còn mới (< 45 giây) và migration PostgreSQL đã tồn tại.

### Tích hợp 5 workflow n8n
- **WF01 (Full Research)**: Gọi API nội bộ `/api/internal/runs/...` (qua `auth/internal.js` với token riêng) để phát hành `dispatch_outbox` và theo dõi tiến độ từng stage; Backend vẫn là nguồn chân lý duy nhất về trạng thái.
- **WF02 (PDF Document Processing)**: Theo dõi tiến độ bảng `document_ingestion_jobs` sau khi file PDF được upload stream qua `knowledge/documents.js` và xử lý bởi `knowledge/ingestion.js`.
- **WF03 (Research Chat and RAG)**: Gọi endpoint nội bộ của `knowledge/routes.js`, chỉ chuyển tiếp `requestId`/`chatId`/`content`/token (không gửi cookie hay định danh webhook).
- **WF04 (Agent Memory Maintenance)**: Quét và đánh dấu bộ nhớ cũ/mất hiệu lực (`stale`) khi nguồn hoặc tài liệu gốc thay đổi.
- **WF05 (Scheduled Research)**: Gọi `POST /api/internal/schedules/dispatch` kèm `Idempotency-Key = scheduleId:windowKey` để `schedules/service.js` tạo run định kỳ đúng cửa sổ ngày Việt Nam, có kiểm tra hạn mức ngày và số run chạy song song trong cùng transaction.

---

## 9. Danh sách file đã chỉnh sửa

Trong đợt Clean Code & Refactor này, chỉ chỉnh sửa mã nguồn bên trong `backend/src/` với tổng cộng **55 file** được chuẩn hóa (và tạo 2 file báo cáo/checkpoint tại thư mục gốc). Các file vốn đã ngắn gọn, rõ ràng hoặc bị khóa đồng bộ với Frontend (như `utils/normalizeMath.mjs`, `config/environment.js`, `db/migrate.js`, `middlewares/validateResearch.js`, `models/request.model.js`, `models/plan.model.js`, `services/report-scaffold.service.js`, 9 file Chat Automation đã refactor trước đó và 5 tiện ích ngắn trong `utils/`) được giữ nguyên có chủ đích.

| Nhóm | Số lượng | Danh sách file trong `backend/src/` |
| :--- | :---: | :--- |
| **Nhóm 1: Core HTTP, Config, Routes, Controllers, Models & Auth** | 13 | `server.js`, `config/database.js`, `routes/research.routes.js`, `routes/run.routes.js`, `controllers/research.controller.js`, `controllers/run.controller.js`, `auth/index.js`, `auth/ownership.js`, `auth/internal.js`, `auth/dashboard.js`, `auth/analytics.js`, `models/run.model.js`, `models/source.model.js` |
| **Nhóm 2: Core Services** | 10 | `services/run.service.js`, `services/research-retry.service.js`, `services/research-budget.service.js`, `services/research.service.js`, `services/evidence.service.js`, `services/report.service.js`, `services/source-quality.service.js`, `services/llm.service.js`, `services/content.service.js`, `services/translation.service.js` |
| **Nhóm 3: Report Export, Search, Relevance, Validators & Utils** | 16 | `services/report-export.service.js`, `services/report-pdf.service.js`, `services/report-docx.service.js`, `services/report-math.service.js`, `services/run-export.service.js`, `services/source-relevance.service.js`, `services/relevance.service.js`, `services/chunk.service.js`, `services/search.service.js`, `services/providers/tavily.provider.js`, `validators/run.validator.js`, `validators/evaluation.validator.js`, `utils/geminiError.js`, `utils/httpRetry.js`, `utils/settings.js`, `utils/url.js` |
| **Nhóm 4: Provider, 6-Stage Jobs, Workers & Schedules** | 12 | `providers/research.provider.js`, `workers/runner.js`, `workers/index.js`, `workers/health.js`, `jobs/planning.job.js`, `jobs/collecting.job.js`, `jobs/analyzing.job.js`, `jobs/evaluating.job.js`, `jobs/composing.job.js`, `jobs/verifying.job.js`, `schedules/service.js`, `schedules/routes.js` |
| **Nhóm 5: Knowledge (PDF, Ingestion & Common)** | 4 | `knowledge/common.js`, `knowledge/documents.js`, `knowledge/ingestion.js`, `knowledge/pdf-child.cjs` |

---

## 10. Những đoạn code đã được đơn giản hóa

1. **Tách các hàm nghiệp vụ dài thành helper nội bộ có một nhiệm vụ rõ ràng**:
   - `workers/runner.js`: Hàm `commit()` dài ~150 dòng được tách thành `commitCollectingStage`, `commitAnalysisOrEvaluationStage`, `commitComposingStage`, `finalizeRunAfterVerifying` và `advanceRunToNextStage` (tất cả vẫn chạy trong cùng một `db.transaction`).
   - `providers/research.provider.js`: Tách `collect()` và `extract()` ra các helper `shouldReserveSearchMoreSlot`, `buildFocusedQueries`, `buildCollectedSourceRecord`, `isValidExtractedEvidenceItem`, `consumeProviderBudget`, `sendProviderRequest`.
   - `jobs/composing.job.js` & `jobs/verifying.job.js`: Tách `buildReferences`, `buildQuestionSections`, `flattenRegisteredClaims`, `inspectRegisteredContent`, `verifyClaimsSemantically`, `determineCitationStatus`.
   - `knowledge/ingestion.js`: Tách `recoverExpiredIngestionJobs` khỏi `claim()`.
2. **Loại bỏ toàn bộ toán tử ba ngôi lồng nhiều tầng và biểu thức boolean dài**:
   - `jobs/evaluating.job.js`: Thay toán tử ba ngôi 3 tầng của `coverage` và `action` bằng hai hàm `determineCoverageStatus()` và `determineNextAction()` dùng `if/else` rõ ràng.
   - `jobs/verifying.job.js`: Thay toán tử ba ngôi lồng của trạng thái trích dẫn bằng hàm `determineCitationStatus()`.
   - `services/report-docx.service.js`: Thay chuỗi toán tử ba ngôi 5 tầng tính `indent` và `alignment` trong `bodyParagraph` bằng `resolveBodyAlignment()` và `resolveBodyIndent()`.
   - `services/report-pdf.service.js`: Thay toán tử ba ngôi lồng chọn phông chữ bằng `selectFontName()`.
   - `knowledge/ingestion.js`: Thay toán tử ba ngôi lồng trong `child.once("message")` bằng nhánh `if/else` rõ ràng.
   - `utils/settings.js`: Thay biểu thức IIFE `(() => { ... })()` bằng hàm helper `parseRetryCountEnv()`.
3. **Thay thế magic number và tên biến viết tắt 1 ký tự**:
   - Đưa các ngưỡng timeout, giới hạn ký tự, kích thước chunk, số lần thử vào hằng số `UPPER_SNAKE_CASE` ở đầu file.
   - Đổi tên các biến khó hiểu như `s`, `q`, `r`, `e`, `c`, `j`, `v`, `n`, `old`, `ctx` sang tên tiếng Anh rõ nghĩa (`source`, `question`, `result`, `error`, `chunk`, `expiredJob`, `value`, `existingDispatch`, `researchContext`...).
4. **Định dạng SQL dễ đọc và bổ sung chú thích tiếng Việt có dấu**:
   - Trình bày các truy vấn SQL phức tạp theo từng mệnh đề (`SELECT`, `FROM`, `JOIN`, `WHERE`, `ORDER BY`, `LIMIT`) trong khi giữ nguyên tuyệt đối thứ tự tham số `$1..$n`, điều kiện lọc và ownership.
   - Bổ sung JSDoc và chú thích các bước nghiệp vụ (`Bước 1`, `Bước 2`...) bằng tiếng Việt có dấu trên toàn bộ 55 file.

---

## 11. Code dư thừa đã loại bỏ và bằng chứng an toàn

- Trong đợt refactor này, chúng tôi áp dụng nguyên tắc **an toàn tuyệt đối**: kiểm tra đầy đủ `require`, `module.exports`, route API, worker job và toàn bộ thư mục `backend/test/` trước khi loại bỏ bất kỳ phần tử nào.
- **Những phần được dọn gọn an toàn**:
  - Loại bỏ các biến trung gian trùng tên gây che khuất biến ngoài (ví dụ biến `previous` bị khai báo chồng trong vòng lặp `jobs/analyzing.job.js`, hoặc `chunks` che khuất tham số trong `providers/research.provider.js`).
  - Gom các mẫu kiểm tra lặp lại nội bộ (như tạo đối tượng lỗi HTTP `Object.assign(new Error(...), { status })` hoặc kiểm tra URL an toàn) thành helper rõ nghĩa trong cùng file.
  - Chuẩn hóa thứ tự tổ chức file (import -> hằng số -> helper -> hàm nghiệp vụ chính -> export) và bỏ các khoảng trắng/dấu phẩy khai báo gộp nhiều biến trên một lệnh `const a = ..., b = ...;`.
- **Không xóa bỏ bất kỳ file, hàm export, migration, cơ chế retry/cache/idempotency, validation hay bảo mật nào**. Bằng chứng an toàn: toàn bộ `node --check` trên tất cả file trong `backend/src/` đạt 100%, toàn bộ **261/261** test Backend đạt 100%, và build Frontend thành công.

---

## 12. Ví dụ code trước và sau khi refactor

### Ví dụ 1: Loại bỏ toán tử ba ngôi lồng nhiều tầng trong `backend/src/jobs/evaluating.job.js`

**Trước khi refactor:**
```js
const coverage = !evidence.length
  ? "unavailable"
  : conflicting
    ? "conflicting"
    : gaps.length
      ? "insufficient"
      : "sufficient";
```

**Sau khi refactor:**
```js
/**
 * Xác định mức độ bao phủ bằng chứng (coverage) của run dựa trên bằng chứng, mâu thuẫn và khoảng trống.
 */
function determineCoverageStatus(evidence, hasConflictingEvidence, gaps) {
  if (evidence.length === 0) {
    return "unavailable";
  }
  if (hasConflictingEvidence) {
    return "conflicting";
  }
  if (gaps.length > 0) {
    return "insufficient";
  }
  return "sufficient";
}
```

### Ví dụ 2: Loại bỏ chuỗi toán tử ba ngôi 5 tầng trong `backend/src/services/report-docx.service.js`

**Trước khi refactor:**
```js
indent: displayMath
  ? {}
  : list
    ? { left: depth * 480, hanging: 260 }
    : block.quote
      ? { left: 700, right: 300 }
      : block.code
        ? { left: 400 }
        : { firstLine: 567 },
```

**Sau khi refactor:**
```js
/**
 * Xác định độ thụt lề cho đoạn văn (công thức khối, danh sách, trích dẫn, mã nguồn hoặc đoạn thường).
 */
function resolveBodyIndent(block, isDisplayMath, isListItem, indentDepth) {
  if (isDisplayMath) {
    return {};
  }
  if (isListItem) {
    return { left: indentDepth * 480, hanging: 260 };
  }
  if (block.quote) {
    return { left: 700, right: 300 };
  }
  if (block.code) {
    return { left: 400 };
  }
  return { firstLine: 567 };
}
```

### Ví dụ 3: Tách hàm `commit()` dài 150 dòng trong `backend/src/workers/runner.js`

**Trước khi refactor:** Toàn bộ logic lưu nguồn + cắt chunk (`collecting`), xác minh provenance + lưu `analysis_versions` (`analyzing`/`evaluating`), đánh dấu báo cáo lịch sử + chèn báo cáo mới (`composing`), cập nhật kiểm chứng (`verifying`), chốt trạng thái run và đẩy sang stage kế tiếp đều viết dồn trong một thân hàm duy nhất.

**Sau khi refactor:** Hàm `commit()` đọc ngắn gọn theo đúng 3 bước nghiệp vụ rõ ràng (vẫn giữ nguyên 100% trong cùng một `db.transaction` và kiểm tra `ownsLease` ở đầu transaction):
```js
// Bước 1: Lưu dữ liệu đặc thù của từng giai đoạn vào bảng tương ứng.
if (job.stage === "collecting") {
  stageOutput = await commitCollectingStage(tx, job, stageContext, rawOutput);
}
if (job.stage === "analyzing" || job.stage === "evaluating") {
  await commitAnalysisOrEvaluationStage(tx, job, stageContext, stageOutput, nowIso);
}
if (job.stage === "composing") {
  await commitComposingStage(tx, job, stageOutput, nowIso);
}
...
// Bước 3: Hoàn tất run nếu đây là verifying, ngược lại xếp hàng giai đoạn kế tiếp.
if (job.stage === "verifying") {
  await finalizeRunAfterVerifying(tx, job, stageOutput, nowIso);
} else {
  await advanceRunToNextStage(tx, job, stageContext, stageOutput);
}
```

---

## 13. Kết quả kiểm thử trước và sau

Toàn bộ kiểm thử được chạy trên một container PostgreSQL 18 cô lập riêng (`clean-code-test-pg`, đã gỡ bỏ sau khi hoàn tất), hoàn toàn không động vào database production hay các container đang phục vụ.

| Giai đoạn kiểm thử | Phạm vi kiểm thử | Kết quả | Thời gian |
| :--- | :--- | :---: | :---: |
| **Baseline (trước refactor)** | Toàn bộ `npm test` (`backend/test/*.test.js`) | **261 pass / 0 fail / 0 skip** | 24.35s |
| **Sau Nhóm 1** | `auth`, `auth-password-policy`, `dashboard-v2`, `proxy`, `postgres-database`, `flow-v2` | **24 pass / 0 fail** | — |
| **Sau Nhóm 2** | 12 file test service (`workflow1`, `workflow23`, `gemini-planner`, `search-workflow`, `content-security`, `research-page-content`, `translation`, `translation-chunks`, `wf01-*`, `flow-v2`) | **128 pass / 0 fail** | 11.65s |
| **Sau Nhóm 4** | 9 file test worker/job/schedule/n8n (`wf01-*`, `flow-v2`, `researchos-schedules`, `researchos-workflows`, `researchos-progress-snapshot`, `researchos-integration`, `n8n-v2`) | **69 pass / 0 fail** | 12.47s |
| **Sau Nhóm 3** | 9 file test export/relevance/validator/util (`report-export`, `report-docx-format`, `report-math-export`, `source-relevance`, `secret-files`, `environment-isolation`, `search-workflow`, `workflow1`, `workflow23`) | **51 pass / 0 fail** | 8.18s |
| **Sau Nhóm 5** | 5 file test Knowledge (`knowledge`, `document-chat`, `unified-chat`, `chat-automation`, `n8n-knowledge-auth`) | **38 pass / 0 fail** | 18.00s |
| **Kiểm tra cú pháp toàn bộ** | `node --check` trên 100% file `.js`/`.cjs`/`.mjs` trong `backend/src/` | **PASS (100%)** | 12s |
| **Kiểm tra tương thích Frontend** | `cd frontend && npm run build` (chỉ đọc, không sửa Frontend) | **PASS (`✓ built`)** | 2.45s |
| **Toàn bộ Backend (sau refactor)** | Toàn bộ `npm test` (`backend/test/*.test.js`) | **261 pass / 0 fail / 0 skip** | 26.47s |

---

## 14. Những phần khó hiểu vẫn phải giữ nguyên

Một số đoạn mã có vẻ phức tạp hoặc đặc thù đã được **giữ nguyên có chủ đích** để bảo toàn hành vi chính xác và tính tương thích với kiểm thử:

1. **Chuỗi SQL khớp nguyên văn trong bài test mock**:
   - Trong `src/auth/index.js`: Giữ nguyên chuỗi `"SELECT * FROM users WHERE lower(email)=lower($1)"` và tiền tố `"INSERT INTO user_sessions"` vì `test/auth-password-policy.test.js` kiểm tra chính xác chuỗi SQL khi giả lập lỗi/đồng thời.
   - Trong `src/schedules/service.js`: Giữ nguyên tiền tố `"INSERT INTO research_schedule_dispatches"` vì `test/researchos-schedules.test.js` móc vào đúng chuỗi này để kiểm tra rollback giao dịch.
2. **`src/utils/normalizeMath.mjs`**: Được giữ nguyên byte-to-byte để đồng bộ hoàn toàn với bản sao bên `frontend/src/utils/normalizeMath.mjs` (do hai context Docker build độc lập).
3. **Biểu thức chính quy bảo mật & chuỗi prompt AI**:
   - Các regex chặn lệnh TeX nguy hiểm (`report-math.service.js`), kiểm tra IP nội bộ/SSRF (`content.service.js`), lọc định dạng claim (`composing.job.js`) và toàn bộ câu prompt tiếng Anh gửi Gemini được giữ nguyên 100% để không làm lệch hành vi AI hoặc độ an toàn.
4. **Cơ chế phân trang theo từng dải dòng trong bảng PDF (`report-pdf.service.js`)**: Logic chia ô bảng rất cao theo từng dòng để ngắt trang an toàn và quyết định có lặp lại hàng tiêu đề hay không được giữ nguyên thuật toán gốc, chỉ làm rõ tên biến và chú thích.
5. **Tồn tại song song luồng legacy (`research.service.js` / `evidence.service.js` / `report.service.js`) và luồng v2 (`run.service.js` / `workers/runner.js`)**: Được giữ nguyên kiến trúc theo ràng buộc không xóa chức năng đang hoạt động.

---

## 15. Các vấn đề ngoài phạm vi chưa được xử lý

Trong quá trình đọc toàn bộ mã nguồn Backend, có một số điểm có thể cải thiện trong các đợt kỹ thuật riêng sau này (không sửa trong đợt Clean Code này để đảm bảo không thay đổi nghiệp vụ/kiến trúc):

1. **Trùng lặp nhẹ giữa `safeUrl` ở các service xuất báo cáo**: `report-export.service.js`, `report-pdf.service.js`, `report-docx.service.js` và `report-math.service.js` đều có hàm kiểm tra URL `http/https` tương tự nhau (một số bản kiểm tra thêm `!username && !password`). Có thể gom về một helper chung trong `utils/url.js` ở một đợt nâng cấp có đánh giá riêng về hành vi `username/password`.
2. **Đọc `report-scaffold.service.js` và `source-relevance.service.js` dùng danh sách từ đồng nghĩa cố định trong mã nguồn**: Phù hợp cho phạm vi đồ án và kiểm soát tất định, nhưng về lâu dài có thể tách bảng từ đồng nghĩa ra file JSON dữ liệu riêng nếu danh mục ngành học mở rộng lớn.
3. **Giữa luồng legacy (`workflow1`/`workflow23`) và luồng 6 giai đoạn v2 (`WF01`) có hai cách cắt chunk khác nhau** (`chunk.service.js` dùng 1200/200 ký tự còn `workers/runner.js` dùng 1000/900 ký tự). Giữ nguyên để không làm lệch kết quả của hai bộ kiểm thử độc lập.
4. **Khóa `activeUploadCount` trong `knowledge/documents.js` là biến trong bộ nhớ tiến trình**: Hoạt động chuẩn khi chạy 1 replica Backend hiện tại; nếu mở rộng sang nhiều instance Backend song song trong tương lai nên chuyển sang giới hạn ở reverse proxy hoặc PostgreSQL/Redis.

---

## 16. Xác nhận bảo toàn chức năng và nghiệp vụ

Dựa trên kết quả kiểm tra `git status --short`, `git diff --stat`, `git diff --check` và bộ kiểm thử tự động:

- [x] **Chỉ chỉnh sửa mã nguồn trong `backend/src/`** (55 file được làm sạch và chú thích) cùng 2 file báo cáo tại thư mục gốc (`BACKEND_CLEAN_CODE_PROGRESS.md`, `BACKEND_CLEAN_CODE_REPORT.md`).
- [x] **Bảo toàn nguyên vẹn** các thay đổi chưa commit trước đó của người dùng và các đợt trước (Chat Automation, Project Hardening, Research Evidence Fix).
- [x] **Không chỉnh sửa** Frontend, 5 workflow n8n, cấu hình Docker, migration PostgreSQL (`backend/src/db/postgres/*.sql`), `package.json`/`package-lock.json`, và toàn bộ thư mục `backend/test/`.
- [x] **Không bổ sung** dependency mới, không đưa SQLite hoặc Cheerio quay lại runtime.
- [x] **Không thay đổi** API endpoint, request/response contract, HTTP status code, error code, transaction scope, xác thực/phân quyền, prompt Gemini hay logic nghiệp vụ.
- [x] **Toàn bộ 261/261 bài kiểm thử Backend đều PASS**, không có lỗi mới (regression) nào phát sinh.
- [x] **Không** tự commit, không push GitHub, không khởi động lại hay build lại Docker đang phục vụ.

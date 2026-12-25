# Báo cáo kiểm tra và hoàn thiện ResearchOS

Ngày thực hiện 25/12/2026. Nhánh `automation-ci-cd`, mốc trước kiểm tra `a6e82af`.

## 1. Hiện trạng và phạm vi

Workspace ban đầu có 19 file đã sửa và 4 file mới. Index không có file staged. Hai nhóm thay đổi có sẵn là bản tối ưu WF01 của Codex và Chat Automation của Antigravity. Đã lưu bản chụp trước khi sửa để kiểm thử hai phiên bản độc lập. [Checkpoint Chat Automation](CHAT_AUTOMATION_PROGRESS.md) · [Báo cáo Chat Automation](CHAT_AUTOMATION_REPORT.md)

React/Vite gọi Express qua API hiện hành. API và Research Worker dùng PostgreSQL 18; dữ liệu PDF nằm trong storage riêng. n8n điều phối qua HTTP; Gemini/Tavily phục vụ nghiên cứu và Chat. Bản sửa được kiểm tra trên bản sao với PostgreSQL chỉ lắng nghe Unix socket, HTTP loopback, thư mục PDF tạm và phản hồi provider giả lập. Máy chủ đang phục vụ, secrets và dữ liệu thật giữ nguyên.

## 2. Phát hiện và khắc phục

- Bộ lọc HTML dùng Cheerio, kéo theo các phiên bản domutils, css-what và parse5 có advisory, đồng thời phân tích HTML hai lần khi lấy metadata. Thay bằng parse5 8.1.1 và duyệt cây một lần cho văn bản, tiêu đề, tác giả, ngày và canonical URL. Vẫn kiểm tra DNS và redirect, giữ giới hạn tải 2 MiB và giới hạn timeout.
- Chat có đường dừng theo số kết quả Tavily thô. Khi kế hoạch có truy vấn bổ sung, bộ thu thập giờ chỉ dừng sớm sau khi đọc, kiểm tra mức liên quan và khử trùng lặp đủ nguồn. Giới hạn tối đa hai truy vấn và bốn lượt đọc được giữ nguyên. Route Chat hiện hành vẫn lập một truy vấn xác định; ca kiểm thử gọi collector với hai truy vấn để kiểm tra cách phân bổ khi có truy vấn dự phòng.
- Liên kết **Dùng trong hội thoại mới** đã mang theo `memoryId`, nhưng màn hình chọn nghiên cứu làm rơi tham số. Giao diện giữ lựa chọn đến thao tác tạo Chat bằng trường `memoryIds` sẵn có. Backend tiếp tục kiểm tra chủ sở hữu, trạng thái phê duyệt và phạm vi nghiên cứu.
- `/health/ready` chỉ kiểm tra ledger của migration 002. Nay kiểm tra một lượt đọc cho tất cả phiên bản SQL đi kèm và đối chiếu checksum. JSON và mã trạng thái 200/503 giữ nguyên. Readiness vẫn chỉ xác nhận database và ledger, không chứng minh worker, provider, n8n hay cấu hình automation sẵn sàng.
- Bài kiểm thử của Gemini limiter dao động vì thời điểm ghi nhận ở trước lúc callback bắt đầu. Limiter dùng đồng hồ đơn điệu và đo lúc thực sự gọi callback; số request đồng thời và khoảng cách cấu hình giữ nguyên.

## 3. SQLite và PostgreSQL

| Nhóm | Quyết định và bằng chứng |
|---|---|
| A. Adapter runtime và fallback cũ | Backend chỉ khởi tạo `pg.Pool` và yêu cầu `PGDATABASE`. Worker dùng cùng module database. Đã bỏ thông báo runtime nhắc fallback và sửa nhãn nguồn ở frontend sang PostgreSQL. |
| B. Dependency chỉ phục vụ SQLite | Loại `sqlite3@6.0.1` khỏi manifest và lockfile. Hai helper lịch sử là các bên gọi gói native; đã chuyển sang `node:sqlite`. Chuỗi native install, node-gyp phụ thuộc SQLite và cảnh báo `tar` đi kèm rời lockfile. |
| C. Test nghiệp vụ | Bỏ `RESEARCH_DB_PATH` và đường dẫn DB giả khỏi các test vốn đã dùng PostgreSQL. Test process độc lập dùng `PGDATABASE`/schema đúng, đọc qua transaction chỉ đọc và kiểm tra lỗi khi trỏ tới database thiếu. |
| D. Công cụ chuyển đổi lịch sử | Giữ `backend/scripts/migration/import-sqlite.cjs`, `tables.json`, `db:import-sqlite`, thư mục `sqlite-history/` và test import/verify-only. Chúng kiểm tra checksum, ánh xạ, snapshot, PDF, replay và rollback từ bản sao cũ. |
| E. Backup, rollback, chuyển chủ sở hữu | Giữ `scripts/ops/backup.py` cho archive SQLite lịch sử và n8n dùng SQLite. Giữ `backup-postgres.sh` và các test. `backend/scripts/transfer-legacy.js` đang xử lý **PostgreSQL** và tạo `pg_dump` trước khi chuyển quyền. |
| F. Tài liệu | Cập nhật README, tài liệu xác thực và mục backup vận hành. Giữ inventory/audit ở `docs/database/` và các báo cáo lịch sử. |
| G. Phụ thuộc còn giá trị | Giữ fixture SQLite lịch sử, marker PostgreSQL `sqlite_imports` và quy tắc preflight cấm biến SQLite trong runtime. SQL migrations và checksum cũ giữ nguyên. |

Không có database SQLite được Git theo dõi. Không xóa file nguồn, snapshot, volume hay dữ liệu. Tên Node tối thiểu của backend là 22.13 để dùng API đã có trong dòng Node 22 cho ESM và fixture SQLite. Dockerfile backend mặc định dùng Node 22.14 và đã build được.

Connection pool vẫn mặc định 5 kết nối mỗi tiến trình, có timeout kết nối và câu lệnh. Rà soát transaction, bind tham số, truy vấn ownership và việc tải PDF/RAG theo lô đã có. EXPLAIN trên 6.000 chunk tổng hợp chọn `document_chunks_search_gin`, trả đúng một kết quả tiếng Việt, khoảng 3,4 ms trong một lượt đo. `pg_dump` và `pg_restore` giữa hai database tạm đối chiếu đủ 4 migrations, 6.000 chunk và cùng một kết quả FTS. Chưa có benchmark tải đồng thời trên VPS 4 GB, nên giữ công suất pool, heap PDF, concurrency và timeout đã cấu hình.

## 4. Dependency và kiểm tra bảo mật

| Cây npm | Trước | Sau |
|---|---:|---:|
| Backend toàn bộ | 15, gồm 10 high, 2 moderate và 3 low | 0 |
| Backend runtime | 13, gồm 8 high, 2 moderate và 3 low | 0 |
| Frontend toàn bộ | 7, gồm 1 critical, 2 high và 4 low | 0 |
| Frontend runtime | 6, gồm 2 high và 4 low | 0 |

`npm ls --all` trả cây hợp lệ cho cả hai gói trước và sau. Lockfile được giải lại bằng npm. Backend loại Cheerio 1.2.0 và cây parser cũ, dùng parse5 8.1.1; KaTeX gián tiếp 0.16.47 → 0.19.1, semver 7.8.5 → 7.8.6, minimatch 11.0.3 → 11.0.23. Frontend đồng nhất các consumer KaTeX với direct dependency 0.19.1, React Router 7.18.4 → 7.18.8 và Vite 8.3.4 → 8.3.8. Các ngưỡng CI giữ nguyên. Kết quả audit tại thời điểm chạy trên registry npm và phạm vi package, chưa bao gồm scan CVE toàn bộ image hệ điều hành. [domutils](https://github.com/advisories/GHSA-42h4-gpjh-8xhf) · [css-what](https://github.com/advisories/GHSA-4x64-245j-54h4) · [parse5](https://github.com/advisories/GHSA-wp8c-jm64-5g84) · [KaTeX](https://github.com/advisories/GHSA-238p-pmpm-9mq7) · [semver](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) · [React Router](https://github.com/advisories/GHSA-2rq8-3rm6-2w8f) · [Vite](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)

Rà soát cơ chế scrypt, session/cookie, CSRF, CORS, ownership, bind SQL, rate limit, khóa nội bộ/webhook, giới hạn PDF, chặn mạng nội bộ của bộ đọc trang, Markdown và nguồn prompt không tin cậy. Hồi quy backend bao phủ các đường chính và ca từ chối. Kiểm tra mẫu secret trong source/config tracked theo tên file và pattern, không đọc giá trị .env hoặc secret đang dùng vào báo cáo. Chưa phát hiện bằng chứng cần xoay credential trong phạm vi kiểm tra này. Bổ sung ignore cho PostgreSQL dump, SQL nén, và pgpass. Không coi kiểm tra pattern là xác nhận toàn bộ lịch sử quản lý secret.

## 5. WF01 và Chat Automation

Giữ các bản tối ưu WF01 có sẵn tại thời điểm bắt đầu. Trong replay mock, mức 5 nguồn và có nguồn bổ sung trả 4 bằng chứng phủ Q1–Q4 sau một vòng. Ca thiếu nguồn thật vẫn `partial`; ca 5/10/15/20 tuân thủ trần. Điều kiện `ctx.sources.length < ctx.input.numberOfSources`, giới hạn số vòng, ngân sách và khâu xác minh nguyên văn giữ nguyên. Không thay thế nguồn đã lưu để ép bổ sung.

Giữ các chiến lược `RESEARCH_RAG`, `DOCUMENT_RAG`, `RESEARCH_WEB_SEARCH`, `RESEARCH_EXPLANATION`, phát hiện intent, lọc lịch sử, ngữ cảnh PDF/RAG, Markdown và LaTeX. Cache 30 phút khóa theo owner, chat, câu hỏi và lượt assistant hoàn tất; yêu cầu mới nhất đi đường fresh, Internet tắt không yêu cầu web. Chức năng repair vẫn theo `CHAT_ALLOW_OUTPUT_REPAIR` và tối đa một lần khi bật, còn ngân sách. Xác minh nguồn bằng chứng, ownership khi gắn PDF và phê duyệt bộ nhớ vẫn do backend thực hiện.

## 6. n8n và lịch chạy

| Workflow | Bề mặt đã đối chiếu |
|---|---|
| WF01 | `POST /internal/research/:requestId/runs`, `GET /internal/research/:requestId/runs/:runId/progress`, `POST /internal/runs/:runId/jobs`, `GET /internal/jobs/:jobId?runId=…`. Kiểm tra điều phối, resume và backend handoff. |
| WF02 | `GET /internal/knowledge/jobs/:jobId?documentId=…`. Kiểm tra ownership và trạng thái pending/processing/ready/failed. |
| WF03 | `POST /internal/knowledge/chats/:chatId/messages`. Kiểm tra request, owner, client token và chỉ một POST khi timeout. |
| WF04 | `POST /internal/knowledge/maintenance`. Ca lỗi backend đi nhánh lỗi, không tự phê duyệt bộ nhớ. |
| WF05 | `POST /internal/research/schedules/dispatch` với schedule ID, owner và khóa ngày. Ledger tránh dispatch lặp cho cùng lịch và cửa sổ. |

Các node HTTP trong repository dùng timeout 15 giây và retry của workflow, riêng WF03 dùng 40 giây và tắt retry POST. Các route n8n dùng credential tham chiếu cho xác thực nội bộ. Backend vẫn kiểm tra body, ownership, idempotency và lỗi độc lập với node n8n.

Bản JSON chuẩn của WF05 dùng `hoursInterval: 24`, timezone `Asia/Ho_Chi_Minh` và `RESEARCHOS_SCHEDULE_ID` từ cấu hình n8n. Không có export Cloud 23 giờ trong phạm vi đối chiếu. Nếu có chênh lệch, operator đối chiếu export và chọn một nơi kích hoạt lịch. Không kiểm tra credential thật hay kích hoạt lịch Cloud. Cả 5 JSON giữ nguyên.

## 7. Kiểm thử, build và giới hạn

| Hạng mục | Trước | Sau |
|---|---|---|
| Backend unit, integration, PostgreSQL, WF01, Chat, export và phân quyền | 242/244. Một assertion định thời WF02/WF03 kéo theo test cha thất bại. | 246/246 |
| Playwright hiện hành gồm rebuild/rich content, unified chat, analytics | 39 + 8 + 4 đều đạt | 39 + 8 + 4 đều đạt trong lượt đầy đủ trước bản sửa truyền memory ID; suite Chat trên bundle mới đạt 9/9 |
| Playwright legacy + fixture PostgreSQL | 73/109 | Lượt đầy đủ sau đầu tiên đạt 97/110. Cả 13 ca còn lại đã đạt trong các lượt kiểm tra lại riêng. |
| n8n CLI fixture | 6/8 | 8/8 |
| Frontend format, Vite build, math normalization | Format/build đạt | Format/build đạt, toán 5/5 |
| Python automation và operations | So sánh với bộ tham chiếu | 16/16 và 12/12 |
| Compose | Kiểm tra trên bản sao bằng placeholder | Local, validation và cặp staging/production đạt |
| Docker | Chưa build lại stack đang phục vụ | Build thành công hai image có tag riêng; không chạy thay image đang phục vụ |
| PostgreSQL backup/restore | Kiểm tra độc lập | Thành công trên dữ liệu tổng hợp |

Hai kịch bản n8n baseline lỗi ở ranh giới fixture. WF01 gặp `MOCK_PROVIDER_DISABLED`; WF03 nhận 503 vì mock bị chặn ngoài test runner. Fixture sau sửa mô phỏng HTTP provider, theo dõi sáu job khác nhau của WF01 và đi tới nhánh kết quả WF03. Mã workflow, guard production và ngưỡng xác minh giữ nguyên.

### Phân loại Playwright legacy

- **A – lỗi ứng dụng** gồm việc rơi lựa chọn bộ nhớ ở màn hình chọn nghiên cứu. Bản sửa sử dụng quyền và trường API hiện hành.
- **B – hợp đồng cũ** gồm tạo Chat không có nghiên cứu, expectation run URL không tồn tại và kỳ vọng trình duyệt tự gọi từng giai đoạn. Ca kiểm thử cập nhật sang nghiên cứu, run và Chat có phạm vi hiện hành.
- **C – giao diện cũ** gồm nhãn menu, form, nút tạo hội thoại, thẻ PDF và layout dashboard. Cập nhật locator theo các hành vi người dùng tương ứng, giữ kiểm tra không gửi trùng, lưu lịch sử, lỗi và truy cập bàn phím.
- **D – dấu vết SQLite** xuất hiện trong tên/biến test, không phải engine của browser fixture. Các test hiện hành dùng PostgreSQL.
- **E – fixture** gồm việc khởi động backend mock như một tiến trình production và bộ mock gọi route cũ. Web server legacy dùng Node test runner để mock được bật đúng ngữ cảnh.
- **F – môi trường** gồm nhóm ảnh chụp 12 màn hình quá 30 giây khi chạy đồng thời bốn worker. Chỉ tăng giới hạn tổng của ca đa màn hình, giữ timeout và nội dung từng assertion.

Lượt baseline thực tế ghi 36 ca thất bại, so với 32 trong báo cáo tham chiếu. Sáu ca rich content với lỗi chờ `.katex` vẫn đạt ở cấu hình rebuild, và toàn bộ các ca rich content đạt trong lượt legacy sau sửa. Đã xác nhận Chromium báo `ERR_NETWORK_CHANGED` trong một lượt kiểm tra lại khi có nhiều tác vụ chạy cùng lúc. Lượt riêng trên bundle với ít tiến trình hơn đạt các ca còn lại, giữ nguyên kiểm tra đầu ra.

Đối chiếu 13 ca chưa đạt trong lượt legacy 97/110:

| Nhóm chạy lại | Số ca trong danh sách chưa đạt | Kết quả |
|---|---:|---|
| Điều hướng Dashboard, PDF/Chat, 3 ảnh chụp Responsive và 2 ca mobile/tablet | 7 | Đạt trong lượt kiểm tra chọn lọc trên PostgreSQL tạm |
| HTTP 404 và thông báo lỗi xuất PDF | 2 | Đạt với assertions mã HTTP, thông báo và khả năng thao tác sau lỗi |
| Workspace 375 px | 1 | Đạt trên bundle production, giữ kiểm tra độ rộng |
| Trích dẫn từ bộ nhớ sau reload, truy xuất nguồn PostgreSQL, validation/mạng lỗi | 3 | Đạt 3/3 trên bundle production và PostgreSQL tạm |

Tổng hợp theo từng ca, 110/110 có kết quả đạt; đây là kết quả từ lượt đầy đủ cộng các lượt xác minh lại, chưa có một lượt duy nhất trên snapshot cuối đạt 110/110. Không skip test. GitHub Actions chưa chạy trên thay đổi local. Chưa kiểm thử provider thật, n8n Cloud, firewall VPS hoặc tải đồng thời trên VPS 4 GB. Log kiểm thử, audit, build và fixture nằm trong `/tmp/researchos-hardening.aohunM2r/logs` trong phiên làm việc này.

## 8. File thay đổi và file xóa

Không xóa file. Phần bị loại gồm dependency native SQLite, cây parser cũ và biến/đường dẫn SQLite giả trong các test đã chạy bằng PostgreSQL.

**Cấu hình, script và tài liệu**

- `.gitignore`
- `PROJECT_HARDENING_PROGRESS.md`
- `PROJECT_HARDENING_REPORT.md`
- `README.md`
- `docs/PRODUCTION_OPERATIONS.md`
- `docs/authentication.md`
- `scripts/test-researchos-n8n-engine.py`

**Backend và dependency**

- `backend/package-lock.json`
- `backend/package.json`
- `backend/src/config/database.js`
- `backend/src/db/migrate.js`
- `backend/src/knowledge/auto-research.js`
- `backend/src/server.js`
- `backend/src/services/content.service.js`
- `backend/src/utils/geminiLimiter.js`

**Fixture và test backend**

- `backend/test/auth-password-policy.test.js`
- `backend/test/auth.test.js`
- `backend/test/auto-chat-failures.test.js`
- `backend/test/auto-research-chat.test.js`
- `backend/test/chat-automation.test.js`
- `backend/test/document-chat.test.js`
- `backend/test/flow-v2.test.js`
- `backend/test/gemini-planner.test.js`
- `backend/test/helpers/engine-providers.cjs`
- `backend/test/helpers/postgres-snapshot.cjs`
- `backend/test/helpers/researchos-engine-server.cjs`
- `backend/test/helpers/sqlite-snapshot.cjs`
- `backend/test/knowledge.test.js`
- `backend/test/legacy/sqlite-database.cjs`
- `backend/test/postgres-database.test.js`
- `backend/test/proxy.test.js`
- `backend/test/report-export.test.js`
- `backend/test/search-workflow.test.js`
- `backend/test/source-relevance.test.js`
- `backend/test/translation.test.js`
- `backend/test/workflow1.test.js`
- `backend/test/workflow23.test.js`

**Frontend và dependency**

- `frontend/package-lock.json`
- `frontend/package.json`
- `frontend/src/components/research/SourceList.jsx`
- `frontend/src/pages/DocumentChatPage.jsx`

**Playwright và fixture trình duyệt**

- `frontend/playwright.config.js`
- `frontend/tests/auth.spec.js`
- `frontend/tests/auto-chat-errors.spec.js`
- `frontend/tests/auto-chat.spec.js`
- `frontend/tests/combined-workflow.spec.js`
- `frontend/tests/dashboard-auth.spec.js`
- `frontend/tests/direct-knowledge.spec.js`
- `frontend/tests/editorial.spec.js`
- `frontend/tests/flow-v2.spec.js`
- `frontend/tests/knowledge.spec.js`
- `frontend/tests/reference.spec.js`
- `frontend/tests/research.spec.js`
- `frontend/tests/unified-chat.spec.js`
- `frontend/tests/workflow-ux.spec.js`

## 9. Triển khai lại có kiểm soát

Chạy CI với lockfile mới. Tại lần triển khai được phê duyệt, chốt project, image đang phục vụ, bản backup PostgreSQL/PDF và phương án quay lui. Dùng cấu hình release ngoài Git. Kiểm tra Compose trước khi thay container. Sau khi image được duyệt, dùng migration service chính thức và thay backend/worker cùng một phiên bản. Ví dụ cho Compose local hiện tại:

```sh
docker compose -p ai-research-agent config --quiet
docker compose -p ai-research-agent build backend frontend
docker compose -p ai-research-agent run --rm migrate
docker compose -p ai-research-agent up -d backend worker frontend
docker compose -p ai-research-agent exec -T backend node -e 'fetch("http://127.0.0.1:3000/health/ready").then(r => { console.log(r.status); if (!r.ok) process.exitCode = 1 })'
```

Sử dụng runbook production riêng nếu stack dùng image pin theo digest và override staging/production. Đối chiếu worker/queue, log lỗi và đường TLS trước khi bật workflow. Nếu quay lui, dùng image digest trước đó và quy trình backup/restore đã diễn tập. [Runbook vận hành](docs/PRODUCTION_OPERATIONS.md) · [Runbook n8n](docs/n8n-redesign/BACKEND_DEPLOYMENT_RUNBOOK.md)

## 10. Kiểm thử thủ công sau khi operator triển khai

1. Đăng ký, đăng nhập, tải lại trang, đổi mật khẩu, đăng xuất. Đăng nhập bằng hai tài khoản thử và đối chiếu màn hình nghiên cứu, tài liệu, Chat, báo cáo theo owner.
2. Tạo nghiên cứu có 5 nguồn, bật tìm bổ sung, quan sát đủ sáu giai đoạn. Kiểm tra trường hợp đủ và thiếu bằng chứng, URL, đoạn nguyên văn, bản Word/PDF và công thức.
3. Tải PDF hợp lệ và PDF không thể đọc, đợi trạng thái. Hỏi có/không gắn PDF, tắt Internet, hỏi yêu cầu mới nhất, mở trích dẫn đúng trang. Phê duyệt bộ nhớ thử và dùng từ liên kết vào nghiên cứu hợp lệ.
4. Trên một lịch và webhook thử đã được phê duyệt, đối chiếu service account, schedule UUID, idempotency và múi giờ. Mở export của WF05 ở n8n Cloud, so 23/24 giờ nếu có và kiểm tra instance local có đang bật cùng lịch. Chỉ dùng credential tham chiếu có sẵn của từng môi trường.
5. Kiểm tra Dashboard, màn hình điện thoại, chức năng xuất, readiness, queue và phục hồi từ bản sao backup trong môi trường riêng.

Đợt này giữ nguyên kiến trúc, thứ tự sáu giai đoạn, API contract, PostgreSQL schema, năm workflow n8n, provider, cổng dịch vụ và cấu hình Tailscale. Các thay đổi nằm trong working tree, chưa commit hay push. Stack đang phục vụ vẫn dùng bản triển khai trước.

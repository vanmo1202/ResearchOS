# BÁO CÁO REFACTOR & TỐI ƯU AI RESEARCH CHAT (INTELLIGENT AUTOMATION)

Ngày thực hiện: 2026-12-25
Dự án: ResearchOS (`~/projects/ResearchOS`)

---

## 1. Đánh giá AI Research Chat trước khi tối ưu

Trước khi chỉnh sửa, chức năng AI Research Chat đã có nền tảng kiến trúc tốt (xác thực phiên, phân quyền theo chủ sở hữu, lưu lịch sử PostgreSQL, chống gửi trùng bằng `clientToken`, kiểm soát ngân sách 3 cấp, tích hợp n8n WF03, hỗ trợ PDF và tìm kiếm Tavily). Tuy nhiên, qua kiểm tra toàn bộ mã nguồn thực tế, còn tồn tại các điểm hạn chế sau:

1. **Khó đọc và khó bảo trì**:
   - Hàm `send()` trong `backend/src/knowledge/chat.js` dài hơn 160 dòng, gộp chung nhiều nhiệm vụ (nạp lịch sử, định tuyến, gọi tìm kiếm web, tổng hợp Gemini, xác minh, lưu DB), dùng nhiều toán tử 3 ngôi lồng 3–4 tầng và tên biến 1 ký tự (`s`, `c`, `m`, `q`).
   - `backend/src/knowledge/chat-errors.js` dùng toán tử 3 ngôi lồng 5 tầng để ánh xạ mã lỗi Gemini/Tavily.
   - `backend/src/knowledge/auto-research.js` có hàm `collect()` dài ~160 dòng trộn nhiều bước xử lý.
   - Thiếu chú thích tiếng Việt có hệ thống cho người mới dễ đọc và trình bày đồ án.
2. **Truy vấn database chưa tối ưu & lỗi tiềm ẩn phạm vi**:
   - `retrieval.js` kiểm tra từng tài liệu PDF trong vòng lặp `for` (`2 × N` truy vấn tuần tự cho `N` tài liệu đính kèm — lỗi N+1 query).
   - Truy vấn `analysis_versions` trong `research-context.js` trước đây chỉ lọc `WHERE run_id=$1` mà chưa join `research_runs`/`requests` để kiểm tra đồng thời `request_id` và `owner_id`.
3. **RAG & Quản lý ngữ cảnh chưa tối ưu**:
   - Câu hỏi tóm tắt PDF dài chỉ lấy 2 đoạn đầu mỗi tệp, bỏ sót phần giữa và phần kết luận.
   - FTS chưa mở rộng đầy đủ từ đồng nghĩa song ngữ Việt–Anh cho nhiều nhóm thuật ngữ chuyên ngành phổ biến (RAG, lưu trữ năng lượng/BESS, giải tích, xác suất, bảo mật...).
   - `combine()` chỉ cắt `local.slice(0, 4)` + web mà chưa cân bằng theo loại nguồn (PDF / bằng chứng / báo cáo / Internet) và chưa khử trùng lặp gần đúng trong cùng nhóm nguồn.
   - Chưa truyền rõ trạng thái nghiên cứu `partial` / báo cáo `draft` vào ngữ cảnh để AI tránh đánh đồng dữ liệu chưa xác minh với kết quả đã xác minh.
4. **Chi phí AI & tìm kiếm**:
   - `chat.js` luôn đặt `fresh: true` và không tái sử dụng hàm `cached()` (cache 30 phút đã có sẵn trong `auto-research.js`) ngay cả cho các câu hỏi kiểm chứng lặp lại không đòi hỏi thời sự.
   - `collect()` luôn chạy hết 2 truy vấn Tavily ngay cả khi truy vấn đầu đã trả về đủ nhiều nguồn ứng viên.
   - Lịch sử gửi sang Gemini lấy máy móc 6 tin gần nhất, có thể làm rơi yêu cầu quan trọng của người dùng ở đầu hội thoại.
5. **An toàn bộ nhớ & trải nghiệm Frontend**:
   - `memory.js` chưa có lớp lọc chặn lưu tự động các trích dẫn chứa dữ liệu nhạy cảm (API key, mật khẩu, token, private key, số thẻ).
   - `ChatMessage.jsx` chưa bọc `React.memo` nên mỗi lần gõ phím trong hội thoại dài sẽ render lại toàn bộ Markdown/KaTeX; chưa có nút sao chép nhanh trên từng câu trả lời; chưa có nhãn phân biệt trực quan giữa "Có trích dẫn nguồn" và "Kiến thức nền bổ sung".
   - Khi request gửi tin nhắn thất bại, ô nhập trong `ChatPanel.jsx` bị khóa mà thiếu nút thử lại rõ ràng hoặc nút bỏ lượt lỗi để sửa câu hỏi khác.

---

## 2. Kiến trúc và luồng xử lý hiện tại (được bảo toàn 100%)

Luồng xử lý một lượt AI Research Chat giữ nguyên hoàn toàn thứ tự các giai đoạn và tương thích 100% với WF03:

```text
Frontend (DocumentChatPage / ChatPanel) hoặc n8n WF03 (/internal/knowledge/chats/:id/messages)
  │
  ▼
routes.js (xác thực phiên / CSRF / internalAuth / ownership)
  │
  ▼
chat.js :: send()
  ├─ 1. reserveTurn()         : Chống gửi trùng (clientToken), khóa lease phiên (busy_until), ghi cặp user + assistant(pending)
  ├─ 2. research-context.load : Nạp đề bài, câu hỏi WF01, trạng thái run/coverage/report (chỉ đọc)
  ├─ 3. selectRelevantHistory : Chọn lịch sử liên quan + giữ ràng buộc người dùng, giới hạn token
  ├─ 4. guard() & route()     : Kiểm tra phạm vi nghiên cứu + phân loại câu hỏi + chọn 1 trong 4 chiến lược:
  │                             RESEARCH_RAG | DOCUMENT_RAG | RESEARCH_WEB_SEARCH | RESEARCH_EXPLANATION
  ├─ 5. retrieve() + combine(): RAG PostgreSQL FTS (PDF, bằng chứng WF01, báo cáo, memory) + khử trùng + cân bằng nguồn
  ├─ 6. cached() / collect()  : Tái sử dụng cache 30 phút (nếu an toàn) hoặc tìm web Tavily + lọc SSRF + đọc trang thật
  ├─ 7. answer() / direct()   : Gọi Gemini có hướng dẫn định dạng theo loại câu hỏi + validateOutput() nghiêm ngặt
  │                             (hỗ trợ tối đa 1 lần hiệu chỉnh khi bật CHAT_ALLOW_OUTPUT_REPAIR=true và còn ngân sách)
  ├─ 8. saveTurn()            : Tái xác minh nguồn & versionHash trong transaction trước khi lưu
  └─ 9. memory.candidates()   : Sinh ứng viên bộ nhớ trích xuất (chặn dữ liệu nhạy cảm, giữ phê duyệt thủ công)
```

---

## 3. Các cải tiến Intelligent Automation đã triển khai

### 3.1. Phân loại câu hỏi & Tự động chọn định dạng (0 lượt gọi AI thêm)
- Bổ sung `classifyQuestion(question, history)` và `buildFormatGuidance(questionType)` trong `unified-routing.js`:
  - Tự nhận diện tiếng Việt/tiếng Anh và câu hỏi tiếp nối mở rộng (`thế còn`, `bước tiếp theo`, `tại sao lại`, `so sánh thêm`...).
  - Phân loại thành 6 nhóm: `exercise` (bài tập Toán/Vật lý → công thức LaTeX chuẩn + từng bước + kết luận), `comparison` (so sánh → bảng Markdown), `programming` (code rõ ràng + giải thích), `theory` (chia mục mạch lạc), `analysis` (luận điểm + bằng chứng + trích dẫn), `simple` (trả lời trực tiếp ngắn gọn).
  - Giữ nguyên tuyệt đối 4 chiến lược Chat của hệ thống: `RESEARCH_RAG`, `DOCUMENT_RAG`, `RESEARCH_WEB_SEARCH`, `RESEARCH_EXPLANATION`.

### 3.2. Tối ưu RAG & PostgreSQL Full-Text Search (không đổi schema)
- **Giảm truy vấn DB (khắc phục N+1)**: `validateAttachedDocuments()` trong `retrieval.js` chuyển từ `2 × N` truy vấn trong vòng lặp sang **2 truy vấn lô (`ANY($1::text[])`)**.
- **Mở rộng thuật ngữ song ngữ Việt–Anh**: `expandSearchTerms()` bổ sung 12 nhóm thuật ngữ chuyên ngành phổ biến giúp truy vấn tiếng Anh trúng PDF tiếng Việt và ngược lại.
- **Truy xuất PDF dài tốt hơn**: `fetchDocumentOverviewExcerpts()` lấy mẫu đại diện **đầu – giữa – cuối** của tài liệu dài khi người dùng hỏi tóm tắt/tổng quan.
- **Cân bằng ngữ cảnh đa nguồn & khử trùng lặp thông minh**:
  - `buildBalancedOrder()` trong `auto-research.js` phân bổ hợp lý giữa PDF, bằng chứng nghiên cứu, báo cáo và nguồn web.
  - Khử trùng lặp gần đúng (4-gram Jaccard >= 80%) **trong cùng nhóm nguồn**, giúp loại bỏ chunk gối đầu/bài báo sao chép nhưng vẫn giữ nguyên nguồn web độc lập xác minh chéo cho PDF.
- **Xử lý nghiên cứu `partial` / báo cáo `draft`**: `research-context.js` nạp thêm `runStatus`, `coverageStatus`, `reportStatus` (chỉ đọc), tự nạp thông tin khoảng trống khi nghiên cứu đang `partial`/`running` và gắn cảnh báo trong prompt để AI không đánh đồng bản nháp với kết quả đã xác minh. Đồng thời bổ sung `JOIN research_runs` & `requests` trong truy vấn `analysis_versions` để chặn rò rỉ chéo nghiên cứu.

### 3.3. Tối ưu Bộ nhớ & Ngữ cảnh hội thoại
- **`selectRelevantHistory()`** trong `chat.js`: đọc cửa sổ 12 tin gần nhất, luôn giữ 2 lượt gần nhất (4 tin), dành 1 vị trí cho tin nhắn chứa yêu cầu/ràng buộc quan trọng của người dùng và 1 vị trí cho tin cũ trùng từ khóa nhất; giới hạn tổng ký tự <= 4.800.
- **Chặn dữ liệu nhạy cảm vào bộ nhớ dài hạn**: `containsSensitiveData()` trong `memory.js` chặn tự động lưu trích dẫn chứa API key (`AIza...`, `sk-...`, `tvly-...`, `ghp_...`), Bearer token, mật khẩu (`password=`, `mat khau:`), private key và chuỗi giống số thẻ thanh toán. Cơ chế phê duyệt thủ công của chủ sở hữu giữ nguyên 100%.

### 3.4. Tối ưu Chi phí, Kiểm tra Đầu ra & Độ tin cậy
- **Tái sử dụng cache 30 phút an toàn**: Với câu hỏi kiểm chứng/dẫn nguồn không yêu cầu thông tin mới nhất và không yêu cầu "tìm thêm nguồn", `chat.js` kiểm tra `autoService.cached()` trước khi gọi Tavily.
- **Dừng sớm tìm kiếm**: `collect()` dừng vòng lặp truy vấn thứ 2 ngay khi truy vấn đầu đã thu được >= 4 kết quả ứng viên.
- **Hiệu chỉnh đầu ra có giới hạn**:
  - Chuẩn hóa nhẹ trích dẫn trùng lặp trong cùng claim (0 lần gọi AI thêm) trước `validateOutput()`.
  - Bổ sung `attemptSingleOutputRepair()` (tối đa **1 lần** hiệu chỉnh, kiểm tra ngân sách còn lại qua `budget.remaining()`, tuyệt đối không tạo vòng lặp vô hạn và luôn chạy lại `validateOutput()`). Mặc định tắt để bảo toàn hành vi không retry ngầm của các bộ test hiện có, bật bằng biến môi trường `CHAT_ALLOW_OUTPUT_REPAIR=true`.

### 3.5. Tối ưu Frontend Chat
- **`ChatMessage.jsx`**: Bọc `React.memo` tối ưu hội thoại dài; hiển thị đúng giai đoạn xử lý thật từ backend (`retrieving`, `planning`, `searching`, `reading`, `answering`, `validating`); gắn nhãn phân biệt rõ `Có trích dẫn nguồn (N)` / `Kiến thức nền bổ sung` / `Chưa đủ bằng chứng` / `Ngoài phạm vi nghiên cứu`; bổ sung nút **Sao chép câu trả lời** (`CopyButton`) và tiêu đề **Nguồn của câu trả lời này (N)**.
- **`ChatPanel.jsx`**: Giữ nguyên nội dung người dùng đã gõ khi request thất bại; bổ sung nút **Thử lại lượt gửi** (giữ nguyên `clientToken`) và **Sửa câu hỏi khác** để tránh khóa ô nhập; bảo vệ bộ gõ tiếng Việt IME (`isComposing || keyCode === 229`); memoize `messages` và `citations`.
- **`CitationCard.jsx`**: Ghi rõ khi trích dẫn đến từ báo cáo nháp (`reportStatus === 'draft'`).
- **`DocumentChatPage.jsx`**: Biến 4 câu hỏi gợi ý thành nút bấm điền nhanh vào ô nhập.

---

## 4. Danh sách file đã chỉnh sửa & nhiệm vụ từng file

| File | Nhiệm vụ chính |
| --- | --- |
| `backend/src/knowledge/unified-routing.js` | Chuẩn hóa text, định tuyến chiến lược, phân loại 6 loại câu hỏi & tạo hướng dẫn định dạng |
| `backend/src/knowledge/chat-errors.js` | Chuẩn hóa lỗi Gemini/Tavily/nội bộ sang mã cố định an toàn bằng `if/else` rõ ràng |
| `backend/src/knowledge/auto-budget.js` | Kiểm soát ngân sách 3 cấp (lượt, ngày/user, ngày/toàn hệ thống), bổ sung `remaining()` |
| `backend/src/knowledge/retrieval.js` | RAG cục bộ: batch validation PDF, FTS mở rộng từ đồng nghĩa Việt–Anh, lấy mẫu PDF dài, chấm điểm & khử trùng gần đúng |
| `backend/src/knowledge/research-context.js` | Guard phạm vi nghiên cứu, đọc kết quả WF01 (kèm trạng thái `partial`/`draft`), tái xác minh nguồn |
| `backend/src/knowledge/memory.js` | Quản lý bộ nhớ dài hạn trích xuất, chặn dữ liệu nhạy cảm, giữ nguyên quy trình phê duyệt |
| `backend/src/knowledge/auto-research.js` | Tìm kiếm Tavily có dừng sớm, chống SSRF, đọc trang thật, cache 30 phút, cân bằng ngữ cảnh đa nguồn |
| `backend/src/knowledge/chat.js` | Điều phối toàn bộ lượt chat, chọn lịch sử liên quan, tái sử dụng cache, hỗ trợ 1 lần hiệu chỉnh có giới hạn |
| `backend/src/knowledge/routes.js` | Bổ sung chú thích tiếng Việt rõ ràng cho API công khai và nội bộ (WF02/WF03/WF04), giữ nguyên contract |
| `backend/test/chat-automation.test.js` | Bộ kiểm thử mới kiểm chứng 8 nhóm kịch bản Intelligent Automation & tối ưu RAG/Memory/Repair |
| `frontend/src/components/knowledge/ChatMessage.jsx` | Memoize tin nhắn, nhãn xác minh vs kiến thức nền, nút sao chép, hiển thị nguồn theo từng câu trả lời |
| `frontend/src/components/knowledge/ChatPanel.jsx` | Cải thiện khôi phục lỗi không mất văn bản, IME tiếng Việt, memoize danh sách tin nhắn/trích dẫn |
| `frontend/src/components/knowledge/CitationCard.jsx` | Làm gọn logic liên kết trích dẫn và cảnh báo nguồn báo cáo nháp |
| `frontend/src/pages/DocumentChatPage.jsx` | Câu hỏi gợi ý bấm chọn nhanh và làm gọn mã nguồn kèm chú thích tiếng Việt |
| `frontend/src/styles/unified-chat.css` | CSS bổ sung cho nhãn tin nhắn, nút khôi phục lỗi và chip gợi ý |

---

## 5. Giải thích các hàm quan trọng cho người mới (hỗ trợ bảo vệ đồ án)

1. **`route()` & `classifyQuestion()`** (`unified-routing.js`):
   - *Mục đích*: Quyết định câu hỏi cần dùng PDF, tìm web hay trả lời trực tiếp, đồng thời nhận diện dạng câu hỏi (bài tập, so sánh, lập trình, lý thuyết, phân tích, đơn giản).
   - *Lợi ích trình bày đồ án*: Chạy hoàn toàn bằng luật tất định (~0.02 ms/câu hỏi), **không tốn tiền gọi AI cho bước phân loại**.
2. **`validateAttachedDocuments()` & `retrieve()`** (`retrieval.js`):
   - *Mục đích*: Kiểm tra quyền sở hữu PDF theo lô (chỉ 2 câu SQL thay vì `2 × N`), chạy PostgreSQL Full-Text Search với thuật ngữ song ngữ Việt–Anh và chọn tối đa 8 đoạn chất lượng nhất (<= 10.000 ký tự).
3. **`guard()` & `resolve()`** (`research-context.js`):
   - *Mục đích*: `guard()` chặn sớm câu hỏi lạc đề không gọi AI; `resolve()` đọc lại nguồn thật trong transaction ngay trước khi lưu câu trả lời để đảm bảo dữ liệu chưa bị xóa/sửa giữa chừng.
4. **`combine()` & `collect()`** (`auto-research.js`):
   - *Mục đích*: `collect()` tìm web qua Tavily, kiểm tra chống SSRF (`checkPublicUrl`), đọc nội dung trang thật; `combine()` trộn cân bằng PDF + bằng chứng + báo cáo + web và loại trùng lặp.
5. **`selectRelevantHistory()` & `validateOutput()`** (`chat.js`):
   - *Mục đích*: `selectRelevantHistory()` lọc giữ các tin nhắn liên quan và yêu cầu quan trọng thay vì gửi toàn bộ lịch sử; `validateOutput()` kiểm tra mọi trích dẫn của AI phải xuất hiện nguyên văn (>= 12 ký tự) trong ngữ cảnh backend cấp, chặn tuyệt đối bịa nguồn.
6. **`containsSensitiveData()` & `candidates()`** (`memory.js`):
   - *Mục đích*: Chỉ trích xuất câu trích dẫn có căn cứ làm ứng viên bộ nhớ chờ người dùng duyệt, tự động loại bỏ đoạn chứa khóa bí mật/mật khẩu.

---

## 6. So sánh logic trước và sau

| Tiêu chí | Trước khi tối ưu | Sau khi tối ưu |
| --- | --- | --- |
| Cấu trúc `chat.js` / `auto-research.js` | Hàm dài >160 dòng, ternary lồng 3–5 tầng, biến viết tắt | Chia nhỏ theo từng trách nhiệm, `if/else` rõ ràng, hằng số có tên, chú thích tiếng Việt |
| Kiểm tra N tài liệu PDF đính kèm | `2 × N` truy vấn DB tuần tự (24 truy vấn với 12 PDF) | **2 truy vấn lô** cố định (giảm 91.7% số lượt truy vấn với 12 PDF) |
| Tóm tắt PDF dài nhiều trang | Chỉ lấy 2 đoạn đầu mỗi tệp | Lấy mẫu đại diện **đầu – giữa – cuối** |
| Từ đồng nghĩa RAG Việt–Anh | Bộ từ điển cơ bản của WF01 | Mở rộng thêm 12 nhóm chuyên ngành song ngữ cho FTS Chat |
| Lịch sử hội thoại gửi AI | Lấy máy móc 6 tin cuối | Chọn từ 12 tin gần nhất: giữ 2 lượt cuối + ưu tiên tin chứa ràng buộc/từ khóa (<= 4.800 ký tự) |
| Cache tìm kiếm web 30 phút | Có hàm `cached()` nhưng `chat.js` không gọi | Tái sử dụng an toàn cho câu hỏi kiểm chứng không yêu cầu thời sự; bỏ qua khi cần `mới nhất`/`tìm thêm nguồn` |
| Phân loại & định dạng câu trả lời | 1 prompt chung cho mọi loại câu hỏi | Tự phân loại 6 loại câu hỏi và thêm hướng dẫn trình bày phù hợp (LaTeX, bảng, code...) |
| Bảo vệ bộ nhớ dài hạn | Chưa lọc dữ liệu nhạy cảm | Tự động chặn API key, mật khẩu, token, private key, chuỗi số thẻ |
| Hiệu năng render Frontend Chat | Render lại toàn bộ tin nhắn mỗi lần gõ phím | Bọc `React.memo` cho `ChatMessage` + memoize `messages` & `citations` |

---

## 7. Kết quả kiểm thử thực tế & Đo hiệu năng

### 7.1. Kết quả kiểm thử
- **Baseline trước khi sửa** (11 file test Chat & Knowledge): `57 pass / 0 fail` (23.5s).
- **Sau khi tối ưu — Bộ test mới `backend/test/chat-automation.test.js`**: `8 pass / 0 fail` (kiểm chứng phân loại câu hỏi, chọn lọc lịch sử, PDF dài + song ngữ FTS, chặn dữ liệu nhạy cảm bộ nhớ, trạng thái `partial`, tái sử dụng cache 30 phút, hiệu chỉnh đầu ra tối đa 1 lần, cân bằng ngữ cảnh đa nguồn).
- **Toàn bộ backend test suite (`npm test` trên PostgreSQL 18 cô lập schema cho từng file test)**: **`244 pass / 0 fail`** (`26.07s`) — bao gồm toàn bộ 65 test Chat & Knowledge (57 test gốc + 8 test mới trong `chat-automation.test.js`) và toàn bộ 179 test còn lại của hệ thống (WF01, auth, export, schedules, migrations...).
- **Frontend Build (`npm run build`)**: Thành công trong `2.51s`, không lỗi biên dịch.
- **Frontend Formatting (`prettier --check`)**: 5/5 file frontend Chat đạt chuẩn Prettier.
- **Frontend Playwright E2E Chat (`tests/rebuild.spec.js`)**: `2 pass / 0 fail` (`chat sends one clientToken and renders only backend citations`, `run sources use immutable version fields and chat stays scoped to research`).
- **Tương thích WF03 (`test/n8n-knowledge-auth.test.js`)**: PASS.

### 7.2. Kết quả đo hiệu năng thực tế (đã đo bằng script Node.js)
- Tốc độ `route()` + `classifyQuestion()` (trung bình 6.000 lần chạy): **`0.02 ms / câu hỏi`** (0 lần gọi LLM).
- Tốc độ `selectRelevantHistory()` trên lịch sử 12 tin nhắn (trung bình 1.000 lần chạy): **`0.083 ms / lượt`**, giảm dung lượng lịch sử từ **12 tin (2.718 ký tự) → 6 tin chọn lọc (1.380 ký tự, giảm 49.2% ký tự lịch sử)** mà vẫn giữ yêu cầu ở tin đầu tiên.
- Truy vấn xác thực PDF đính kèm: giảm từ `2 × N` truy vấn xuống **2 truy vấn** cố định.
- Tìm kiếm kiểm chứng lặp lại trong 30 phút: giảm từ 1 lượt Tavily + đọc trang xuống **0 lượt gọi mạng ngoài** (xác nhận trực tiếp trong `chat-automation.test.js`).

---

## 8. Những hạn chế còn tồn tại & Đề xuất ngoài phạm vi ràng buộc

Các cải tiến dưới đây **không tự ý triển khai** vì sẽ thay đổi kiến trúc, API contract hoặc database schema (chỉ ghi đề xuất):

1. **Streaming phản hồi (SSE / WebSocket)**: Hiện frontend polling trạng thái qua `GET /api/chats/:id/messages`. Nếu muốn hiện từng chữ theo thời gian thực trong tương lai, cần bổ sung endpoint SSE và giữ cơ chế kiểm chứng trích dẫn sau khi kết thúc luồng.
2. **Hỗ trợ OCR cho PDF scan**: Hiện `DOCUMENT_OCR = false`; để đọc PDF dạng ảnh scan cần tích hợp worker OCR riêng ở bước ingestion (WF02).
3. **Bật mặc định `CHAT_ALLOW_OUTPUT_REPAIR=true` trên môi trường chạy thực**: Hiện giữ mặc định tắt để không phá vỡ test hợp đồng `no implicit Gemini retry` trong `auto-chat-failures.test.js`. Khi triển khai thực tế, quản trị viên có thể bật `CHAT_ALLOW_OUTPUT_REPAIR=true` trong file `.env` nếu muốn hệ thống tự sửa lỗi trích dẫn tối đa 1 lần.
4. **Cải thiện lưu trữ từ đồng nghĩa chuyên ngành có thể cấu hình**: Hiện bộ từ đồng nghĩa đặt trong mã nguồn `retrieval.js` để không đổi schema DB; về lâu dài có thể đưa ra bảng cấu hình riêng nếu cần quản trị động.

---

## 9. Hướng dẫn build lại dự án & Kiểm thử thủ công

### Build & chạy kiểm thử tự động
```bash
# 1. Build frontend
cd ~/projects/ResearchOS/frontend
npm run build

# 2. Chạy kiểm thử backend (trên PostgreSQL test cô lập)
cd ~/projects/ResearchOS/backend
npm test

# 3. Cập nhật container Docker (nếu đang chạy bằng Docker Compose dự án ai-research-agent)
cd ~/projects/ResearchOS
docker compose -p ai-research-agent up -d --build backend frontend
```

### Danh sách kiểm thử thủ công đề xuất trên trình duyệt
1. Mở một nghiên cứu → vào **AI Research Chat**, thử bấm một chip câu hỏi gợi ý và gửi.
2. Kiểm tra nhãn trên câu trả lời: câu hỏi kiến thức nền hiện nhãn **Kiến thức nền bổ sung**, câu hỏi có nguồn hiện **Có trích dẫn nguồn (N)** kèm nút **Sao chép** và danh sách **Nguồn của câu trả lời này**.
3. Thử gõ tiếng Việt có dấu (Telex/VNI) và nhấn `Enter` khi đang gõ dấu → xác nhận không bị gửi sớm.
4. Thử hỏi bài tập Toán/Vật lý (ví dụ: *"Tính chu kỳ con lắc lò xo có m = 2kg, k = 50N/m"*) → kiểm tra công thức LaTeX KaTeX hiển thị đẹp, có từng bước giải.
5. Thử đính kèm PDF dài và hỏi *"Tóm tắt nội dung chính tài liệu PDF này"* → kiểm tra có trích dẫn từ nhiều phần của tài liệu.
6. Thử tắt checkbox **"Cho phép tìm nguồn web khi cần"** rồi hỏi thông tin mới nhất → xác nhận hệ thống báo Internet đang tắt, không tìm web.
7. Thử câu hỏi ngoài phạm vi (ví dụ: *"Viết bài thơ tình yêu"*) → xác nhận hệ thống từ chối ngay không tốn lượt AI.

---

## 10. Xác nhận bảo toàn các luồng hiện tại

- 5 workflow n8n (`WF01`–`WF05`): **Không chỉnh sửa**.
- Luồng nghiên cứu 6 giai đoạn và các thay đổi chưa commit trước đó của người dùng ở `backend/src/jobs/*`, `backend/src/providers/research.provider.js`, `backend/test/wf01-*`: **Được bảo toàn nguyên vẹn**.
- API endpoint, request/response contract, PostgreSQL schema, Gemini/Tavily provider và cấu hình Docker/Tailscale: **Không thay đổi**.
- Không thêm dependency mới, không `git commit`, không `git push`.

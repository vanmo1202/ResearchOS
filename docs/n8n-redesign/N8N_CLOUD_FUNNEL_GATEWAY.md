# Gateway HTTPS ResearchOS cho n8n Cloud

Gateway Nginx đang chạy trên `http://127.0.0.1:3001`. Project Compose riêng `ai-research-agent-gateway` nối với backend qua network `ai-research-agent_browser_proxy`. Nginx chạy bằng UID không đặc quyền, dùng filesystem chỉ đọc và không gắn volume dữ liệu. Tailscale Funnel đang tắt. Khi được bật, Tailscale sẽ kết thúc TLS và chuyển request đến gateway loopback.

## Allowlist từ WF01–WF05

| Workflow | Method | Đường dẫn |
| --- | --- | --- |
| WF01 | POST | `/internal/research/:requestId/runs` |
| WF01 | GET | `/internal/research/:requestId/runs/:runId/progress` |
| WF01 | POST | `/internal/runs/:runId/jobs` |
| WF01 | GET | `/internal/jobs/:jobId?runId=:runId` |
| WF02 | GET | `/internal/knowledge/jobs/:jobId?documentId=:documentId` |
| WF03 | POST | `/internal/knowledge/chats/:chatId/messages` |
| WF04 | POST | `/internal/knowledge/maintenance` |
| WF05 | POST | `/internal/research/schedules/dispatch` |

Các ID trong URL dùng UUID. Hai route polling yêu cầu đúng query đã ghi trong bảng. Mọi cặp method/path khác trả 404, kể cả API trình duyệt, health và `/internal/knowledge/status`. Gateway chuyển tiếp `Content-Type`, `X-Internal-Api-Key` và `Idempotency-Key` đến backend. Backend thực hiện xác thực và kiểm tra owner. `Idempotency-Key` có ở hai node POST của WF01 và node dispatch WF05. WF03 tiếp tục gửi `clientToken` trong JSON.

Giới hạn chung cho gateway là 10 request/giây, burst 20, tối đa 32 request đồng thời và body 128 KiB. Timeout kết nối upstream là 3 giây, gửi body lên upstream là 10 giây và đọc upstream là 45 giây. Timeout đọc dài hơn timeout 40 giây của WF03. Nginx không tự retry upstream. Access log ghi method, tên route và mã trạng thái; API key không nằm trong cấu hình hay log truy cập.

## Kết quả kiểm thử local

| Mã | Bằng chứng |
| --- | --- |
| 200 | Key hợp lệ đọc progress và job đã có của WF01, cùng job tài liệu WF02, qua gateway. |
| 401 | Cả tám route thiếu key bị backend từ chối; key sai cũng bị từ chối. |
| 404 | Gateway chặn các route ngoài danh sách, method sai và query không hợp lệ, kể cả khi gửi key hợp lệ. Backend trả 404 riêng cho job không tồn tại trên route hợp lệ. |
| 400 | WF05 phân biệt thiếu `Idempotency-Key` và key hợp lệ với ngày cố ý sai. Cả hai request dừng trước khi tạo run. |
| 413 | Body lớn hơn 128 KiB bị chặn. |
| 429 | Trong burst 40 request không có key, 18 bị gateway giới hạn và 22 nhận 401 từ backend. |

`docker compose config --quiet` và `nginx -t` đạt. Docker và `ss` đều xác nhận bind `127.0.0.1:3001`. Frontend trên cổng 8080 trả 200. ID của các container thuộc `ai-research-agent` khớp trước và sau khi khởi động gateway. Kiểm thử có xác thực chỉ đọc dữ liệu đã có hoặc gửi input chắc chắn bị từ chối. Việc xác minh TLS public và kết nối từ n8n Cloud sẽ diễn ra sau khi bật Funnel.

## Vận hành gateway local

Chạy từ thư mục gốc ResearchOS.

```bash
docker compose --env-file /dev/null -f deploy/compose.n8n-gateway.yml up -d gateway
docker compose --env-file /dev/null -f deploy/compose.n8n-gateway.yml ps
docker compose --env-file /dev/null -f deploy/compose.n8n-gateway.yml stop gateway
```

## Bật và tắt Funnel sau khi duyệt

Xác nhận MagicDNS, HTTPS certificates và quyền Funnel cho node trong tailnet. Dùng đúng cổng 3001 làm đích local. [Tài liệu Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel)

```bash
# Bật HTTPS public trỏ tới gateway
sudo tailscale funnel --bg --https=443 http://127.0.0.1:3001
tailscale funnel status

# Tắt riêng mapping đã bật
sudo tailscale funnel --bg --https=443 http://127.0.0.1:3001 off
tailscale funnel status
```

Trong n8n Cloud, thay origin `http://backend:3000` bằng URL HTTPS xuất hiện trong `tailscale funnel status` cho cả 9 node HTTP của năm workflow. WF01 có hai node cùng gọi progress. Giữ nguyên method, path, query, body và `Idempotency-Key`. Gắn credential Header Auth outbound hiện có cho các node HTTP, với tên header `X-Internal-Api-Key`. Credential inbound webhook tiếp tục dùng cấu hình riêng. [Tham chiếu lệnh bật và tắt Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel)

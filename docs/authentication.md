# User authentication and ownership

Public research, Flow v2, PDF, chat and memory endpoints require a session. Register at `/register`; login at `/login`. Registration never claims legacy data. Email uniqueness is case insensitive; names are limited to 100 characters and passwords to 6–128 characters. Passwords use Node scrypt with a separate random salt. Opaque random 256-bit sessions last seven days; only SHA-256 token hashes are stored in PostgreSQL. Logout revokes the current session. Changing a password requires the current password and revokes every previous session before issuing a new one. No email password recovery is implemented because no email delivery service is configured.

`users.role` supports user/admin, but there are no public role management or legacy claim endpoints. Identity comes exclusively from the session. Research child resources inherit authorization from `requests.owner_id`; documents/chat/memories also check their own owner. Exports resolve ownership before generating bytes. Legacy `workspace` remains a locked sentinel, never a registered user. PDF storage paths, citations and provenance are preserved.

## Configuration

Edit configuration yourself; this change does not modify real `.env` files.

- `FRONTEND_ORIGIN`: exact browser origin including scheme and port, without trailing slash. Compose defaults to `http://localhost:8080`; local backend defaults to `http://localhost:5173`. HTTPS example: `https://research.example.com`.
- `COOKIE_SECURE=true` for HTTPS. `FRONTEND_ORIGIN=https://...` always forces Secure, including when `COOKIE_SECURE=false`. With an HTTP origin, explicit `COOKIE_SECURE=false` supports local Docker even though its image has `NODE_ENV=production`; when unset, production defaults to Secure. Cookies are HttpOnly, SameSite=Lax, Path=/ with seven-day expiry. Use frontend and backend on the same site; the supplied nginx proxies `/api` with cookies and blocks `/internal`.
- Keep `INTERNAL_API_KEY` shared with worker/n8n. It cannot authenticate public `/api` requests.
- Optional `INTERNAL_RESEARCH_USER_ID`: existing active user UUID to own research created by trusted internal automation. Unset means internal creation fails closed. Existing internal research operations resolve the stored research owner.
- `AUTH_RATE_LIMIT` defaults to 30 register/login/password-change attempts per IP per 15 minutes. State is process-local and resets on restart. Compose places nginx and backend on a dedicated network with fixed addresses; only nginx's `/32` is trusted by Express. Nginx overwrites `X-Forwarded-For` with `$remote_addr`, so client-supplied proxy headers cannot select a rate-limit bucket. Direct Node deployments default to no trusted proxies; configure `TRUSTED_PROXY_CIDRS` only for controlled proxy addresses, never a blanket hop count or `true`. The stack remains a single backend process. If another reverse proxy sits in front of nginx, its address is conservatively treated as the client until you configure a separate, explicitly trusted boundary there.

Unsafe public requests require an Origin (or Referer) matching `FRONTEND_ORIGIN`. This includes scripts using public session APIs. CORS allows credentials only for the configured origin. Frontend uses credentials on JSON, multipart and exports; a 401 redirects to login without replaying POST requests. Browser history is namespaced by authenticated user UUID. Old unscoped research metadata is retained but never read; the obsolete workspace key is removed from sessionStorage.

Compose network defaults are `BROWSER_PROXY_SUBNET=172.30.240.0/29`, `FRONTEND_PROXY_IP=172.30.240.2`, `BACKEND_PROXY_IP=172.30.240.3`. Change them together if this subnet conflicts with an existing network. Only backend/nginx join this dedicated bridge network; worker/n8n retain the existing research network. No existing volumes are recreated or reset by this source change.

## PostgreSQL and historical ownership

PostgreSQL migrations are applied by the backend and worker through the checksum ledger. Imported records can retain the locked `workspace` owner. Registration never grants access to those records.

The offline `backend/scripts/transfer-legacy.js` tool transfers **all** records owned by `workspace` to one existing active user. Review ownership and identify the exact PostgreSQL target first. Do not use it for data from several owners. With writes stopped, the operator supplies the normal PostgreSQL connection settings, a private existing `PG_BACKUP_DIR`, and a separately verified target email, then explicitly opts in with `--transfer-all-workspace`. The tool completes a `pg_dump` before writing and checks cross-record ownership in the transaction. Retain the corresponding PDF snapshot and use the [backup and restore runbook](PRODUCTION_OPERATIONS.md#backup--restore) to rehearse recovery. The previous SQLite transfer implementation is kept only in the historical fixtures.

## Internal n8n workflows

Updated workflow JSON calls `/internal/research` and uses a named n8n HTTP Header Auth credential `Research Internal API`: header `X-Internal-Api-Key`, value your real internal key. Replace the placeholder credential ID when importing. No secret is embedded in workflow files. Existing `/internal/runs/:runId/jobs`, `/internal/jobs/:jobId` and `/internal/knowledge/*` retain key authentication. Internal operations are privileged and must stay on the Docker network/loopback, behind the nginx deny rule. Do not expose the backend port publicly. Internal research creation requires the explicit owner configuration above.

Knowledge chat automation uses `POST /internal/knowledge/chats/:id/messages` with `{requestId, content, clientToken}` and the internal header credential. It is intentionally scoped to the configured active `INTERNAL_RESEARCH_USER_ID`; both the research and chat must belong to that account, and the chat must match `requestId`. Webhook owner/user fields cannot select a different account. Do not send browser cookies to n8n. The inbound webhook still requires a separate trusted Header Auth credential. Configure both credentials when importing; the workflow remains inactive until you enable it. The service key is privileged and must not be made available to untrusted webhook callers.

Dashboard now calls `/api/dashboard` once for owner-filtered persisted counts and six recent research records. It no longer fetches full PDF/memory lists or performs provenance validation just to count rows; the memory count reflects persisted `verified` status. Memory retrieval/approval continues to revalidate provenance.

## Verification

Run `npm --prefix backend test`, `npm --prefix frontend run build`, `npm --prefix frontend run test:e2e`, and `docker compose config --quiet`. Current application tests use isolated PostgreSQL schemas and real test sessions. Dedicated historical fixtures verify SQLite migration rollback and import compatibility. Auth tests cover CSRF, throttling, expiry, revocation, password changes, legacy locking and cross-user read/write/export denial. Browser auth tests exercise registration/login/refresh/logout and return destinations at 375/768/1024/1440px.

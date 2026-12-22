# HAIVE AI — Security Audit

Audit date: 2026-12-16. Scope: this repository (backend/, frontend/, python-agent/,
deploy/, .github/). The review was of the code and configuration only. No production
system, cloud account, or live data was accessed. Severity uses the scale
Critical / High / Medium / Low / Informational.

Status values used below:

- **Fixed (tested):** the code changed and an automated test exercises the fix.
- **Mitigated:** the risk is reduced, but the root cause or part of it remains.
- **Open:** not changed. A recommendation is given.

Test evidence for every "Fixed" item is in [SECURITY_TEST_REPORT.md](SECURITY_TEST_REPORT.md).
Implementation detail is in [SECURITY_IMPLEMENTATION.md](SECURITY_IMPLEMENTATION.md).

## 1. System overview

| Component | Stack | Exposure (per deploy/ configuration) |
|---|---|---|
| frontend | React + Vite + TypeScript, zustand, axios | Static, served by Nginx |
| backend | NestJS 10, Mongoose 8, passport-jwt | Nginx → 127.0.0.1 |
| python-agent | FastAPI, LangGraph, Anthropic/Groq SDKs, Qdrant, Mem0, MCP server at `/mcp`, APScheduler | Nginx (selected routes) → 127.0.0.1 |
| MongoDB, Redis, Qdrant | docker compose | Bound to 127.0.0.1 only, **no authentication** |
| CI/CD | GitHub Actions → EC2 (SSH deploy) | — |

Tenant model: each user belongs to an organization (`organizationId`). The backend
enforces it through the JWT strategy (organization suspension, session `jti` check),
`ModulePermissionInterceptor`, `RolesGuard`, and organization-scoped queries.
The python-agent receives user JWTs, or service tokens minted by the backend.

## 2. Existing controls verified as present

These controls were confirmed by reading the code (and, where noted, by tests).
They are listed so the findings below can be read in context.

- Session revocation: every user JWT carries a `jti` checked against `User.sessions`
  (`UsersService.resolveSession`). Suspended organizations are rejected in `JwtStrategy`.
- API tokens (`pat_` prefix) are hashed and resolved in `JwtAuthGuard`.
- Global `ThrottlerGuard` (60 requests/min per IP) and a 5/min limit on the customer
  auth routes (`AUTH_THROTTLE` in `auth.controller.ts`).
- `RedactingLogger` masks secrets in backend logs.
- SSRF guard on user-supplied outbound URLs.
- AES-256-GCM `EncryptionService`. OAuth refresh/access tokens for integrations **are**
  stored encrypted, although one code comment says otherwise. That comment is stale.
- Agent governance approvals (`app/agent/governance`, off by default via
  `AGENT_GOVERNANCE_ENABLED`). Zapier actions have their own approval from an earlier turn.
  Sub-agents have a tool policy.
- `support_admin` platform role is forced read-only by a global interceptor.
- Spot-checked tenant scoping of `findById`/`findOne` in call-copilot, deals, finance,
  plivo and email-analytics. All filter on `organizationId`.
- Qdrant retrieval (`app/rag/retriever.py`) always filters on `user_id`.
  Shared (`"*"`) documents also require a matching `organization_id`, and with no
  organization the result is empty. Finance, business-knowledge and
  call-recording searches filter on `organization_id`.
- Redis cache keys (`app/cache/cache.py` callers) include either a hash of the
  caller's provider credential or the organization and user ids.
- Production compose binds all datastore ports to 127.0.0.1.
- OAuth `state` for Xero, Zoho, Salesforce, Square, MYOB and cloud-files carries a `purpose` claim.

## 3. Findings summary

| ID | Severity | Title | Status |
|---|---|---|---|
| C-1 | Critical | AI agent could send email/WhatsApp, write CRM data and call integrations without human approval. A prompt injection could exfiltrate data | Fixed (tested) |
| H-1 | High | Gmail/Outlook OAuth `state` tokens were full credentials. The Outlook admin-consent callback accepted any platform JWT | Fixed (tested) |
| H-2 | High | Platform super-admin tokens were non-revocable for 24 h, had no MFA, a weak login throttle and no failed-login log | Mitigated (MFA open) |
| H-3 | High | python-agent accepted purpose tokens (2FA challenge, OAuth state) and revoked sessions | Fixed (tested) |
| H-4 | High | Field-encryption key fell back to `JWT_SECRET` or to a hardcoded string. No key rotation | Fixed (tested) |
| D-1 | High (Critical advisories) | Vulnerable dependencies (npm and pip) | Mitigated (major upgrades open) |
| M-1 | Medium | JWT algorithm not pinned | Fixed (tested) |
| M-2 | Medium | No security headers from the API itself | Fixed (tested). CSP open |
| M-3 | Medium | Customer login: per-IP throttle only, no per-account lockout | Open |
| M-4 | Medium | MongoDB, Redis and Qdrant run without authentication | Open |
| M-5 | Medium | OAuth `state` not bound to the browser session (login/account-linking CSRF) | Open |
| M-6 | Medium | NoSQL operator injection through 223 unvalidated `@Query()` parameters | Mitigated (tested) |
| M-7 | Medium | No startup validation of production secrets/config | Fixed (tested) |
| L-1 | Low | Redis dump files and 30 `.pyc` files tracked in git | Mitigated (still in history) |
| L-2 | Low | Backups cover MongoDB only, unencrypted at rest on S3 unless the bucket enforces it, never restore-tested | Mitigated |
| L-3 | Low | Uploaded files served inline with the stored MIME type (product/quote/finance routes) | Open |
| L-4 | Low | `Content-Disposition` filenames not RFC 6266-quoted | Open |
| L-5 | Low | python-agent CI runs a syntax check only. No security scanning in CI | Mitigated |
| L-6 | Low | No CSP or HSTS at Nginx | Open |
| I-1 | Info | `github/workflows/deploy.yml` (no leading dot) is inert and misleading | Open |
| I-2 | Info | `.gitignore` pattern `models/` also ignores `python-agent/app/models/*.py` | Open |
| I-3 | Info | python notification client sends a `{sub}`-only token that `JwtStrategy` would reject (possible functional bug, unverified) | Open |
| I-4 | Info | Stale comment claims OAuth tokens are unencrypted | Open |

Totals: Critical 1, High 5 (incl. D-1), Medium 7, Low 6, Info 4.
Fixed: 7 (C-1, H-1, H-3, H-4, M-1, M-2, M-7). Mitigated: 6 (H-2, D-1, M-6, L-1, L-2, L-5). Open: 10.

## 4. Findings in detail

### C-1 — Unapproved outbound AI actions (Critical) — Fixed (tested)

**Where:** `python-agent/app/tools/registry.py` (`execute_tool`), `send_email`,
`send_whatsapp_message`, `crm_contact` (upsert), `crm_create_task`,
`gorilladash_action`, `calendar_tool` (schedule_meeting), `integration_execute`.

**What was wrong:** Several tools had a `confirmed` argument. The *model* set that
argument, so the same model output that proposed an action could also approve it. Governance
approvals are off by default. `send_email` sends from the platform SMTP account
to any address. The Outlook specialist pairs `outlook_lookup` (reads the mailbox)
with `send_email`. So text planted in an email, document or web page could instruct
the agent to read mailbox or CRM data and send it to an attacker's address, with no
human in the loop. `integration_execute` could also call non-GET methods on
connected CRMs/accounting systems.

**Fix:** a central platform gate, `app/tools/outbound_gate.py`, runs in
`execute_tool` for every outbound tool. It covers every agent, sub-agent and specialist.

- The first call records a preview (tool + exact arguments, SHA-256 bound to
  organization, user, conversation and request id) and returns the preview text.
  The tool does not run.
- The action runs only on a **later** turn (a new request id). The arguments must
  match exactly, and the approval is consumed atomically (`find_one_and_delete`), so it runs once.
- `confirmed=true` in the same turn, changed arguments, another
  user/organization/conversation, no conversation context, or a Mongo failure: all refused (fail closed).
- Sub-agent previews cannot be approved through the parent conversation.
- `integration_execute` is gated unless the backend's capability list says the
  method is GET. A lookup failure keeps it gated.
- Autonomy runs, where the owner's approval is already hash-verified, and governance-approved
  actions pass through. `AI_OUTBOUND_APPROVAL=off` disables the gate (default on).

**Residual risk:** the human approval is an ordinary chat message, so a user can approve
without reading the preview. The UI does not yet render a dedicated approve button.

### H-1 — OAuth state tokens as credentials (High) — Fixed (tested)

**Where:** `backend/src/gmail/gmail.controller.ts`, `backend/src/outlook/outlook.controller.ts`.

The Gmail and Outlook connect flows signed `state` as a plain `{sub, organizationId}` JWT
with the main `JWT_SECRET`, indistinguishable from a login token's claims. The Outlook
admin-consent callback accepted *any* JWT signed with that secret, including a user's
access token, so the token appeared in a URL. A state from one flow was valid in another.

**Fix:** `backend/src/common/security/oauth-state.ts` signs state with a `purpose`
claim (`gmail-oauth`, `outlook-oauth`, `outlook-admin-consent`) and a 10-minute
expiry, and verifies the purpose on callback. The user `JwtStrategy` already rejected
tokens that carry `purpose`, so a state can no longer be used as a login credential.
(The admin strategy does not check `purpose`, but it accepts only an `AdminAccount`
id with `isAdminAccount`, which a user's state token cannot carry.)

### H-2 — Platform super-admin authentication (High) — Mitigated

**Where:** `backend/src/auth/admin-auth.*`, `admin-jwt.strategy.ts`.

**What was wrong:** admin JWTs lived 1 day and could not be revoked. Demoting or
deactivating an admin left their token valid. There was no logout. Login was
throttled only by the global 60/min. Failed logins were not logged.
A missing account answered faster than a wrong password (account enumeration by timing).

**Fixed:** `tokenVersion` on `AdminAccount` (`tv` claim) is checked on every
request. It is bumped on role change, deactivation and logout (`POST /auth/admin/logout`).
Admin token lifetime is `ADMIN_JWT_EXPIRES_IN` (default 8h). Login is limited to 5/min.
Failed logins are logged without the email or password. A dummy bcrypt comparison
equalizes timing.

**Open:** no MFA for platform admins. **Recommendation:** TOTP or WebAuthn for
every platform role before production. The customer 2FA module can serve as the pattern.

### H-3 — python-agent token acceptance (High) — Fixed (tested)

**Where:** `python-agent/app/security.py`, `app/mcp_server.py`.

The agent decoded any HS256 JWT signed with `JWT_SECRET`. It accepted 2FA-challenge
and OAuth-state tokens, tokens without `exp`, and tokens whose session had been revoked
in the backend. The port is bound to localhost, but routes are proxied by Nginx.

**Fix:** `verify_token()` requires `exp` and `sub`, rejects any `purpose`, and
when a `jti` is present checks that the session is live in `users.sessions` and that
the account is active. A positive result is cached for 15 s. A database error rejects.
The MCP server uses the same function.

### H-4 — Encryption key management (High) — Fixed (tested)

**Where:** `backend/src/common/encryption/encryption.service.ts`, `python-agent/app/encryption.py`.

Without `ENCRYPTION_KEY`, the backend derived the field-encryption key from
`JWT_SECRET`, or from the literal `'insecure-fallback-secret'`. Rotating the JWT secret
would make every stored OAuth token unreadable. There was no rotation path.

**Fix:** both services now use a keyring: primary `ENCRYPTION_KEY`, then comma-separated
`ENCRYPTION_KEY_PREVIOUS`, then the legacy JWT-derived key so existing rows stay readable.
New data is always written with the primary key. With no key at all the service
refuses to start. The hardcoded fallback is removed. The ciphertext format is unchanged,
and a cross-language test proves Python decrypts Node ciphertext.

**Residual:** existing rows stay under the legacy key until re-encrypted. A re-encryption job is
planned (see SECURITY_CONFIGURATION.md §3).

### D-1 — Vulnerable dependencies (High) — Mitigated

Before: backend `npm audit --omit=dev` 4 critical / 17 high / 16 moderate. Frontend 7 high.
pip-audit flagged pypdf, pyjwt, python-multipart, mcp, pymongo, requests, langchain*,
langgraph, python-dotenv, cryptography and sentence-transformers.

Done: `npm audit fix` (no `--force`) in backend and frontend. Bumped pyjwt 2.15.0,
requests 2.33.0, python-multipart 0.0.31, python-dotenv 1.2.2, pymongo 4.18.3,
cryptography 50.0.0. Full test suites were re-run (see the test report).

Remaining (all need a **major** upgrade, deferred under the "don't blindly upgrade" rule):
backend 4 critical / 10 high / 15 moderate. These are mongodb driver 7 (critical:
"timeout can expose other users' replies"), mongoose 9, @nestjs/mongoose 12,
@nestjs/config / platform-express 12, nodemailer, exceljs, geoip-lite, tar via bcrypt.
Frontend: 1 high (zod major). Python: pypdf 6.x (many advisories, parses untrusted
uploads, **highest priority**), mcp ≥1.30, langchain/langgraph majors,
sentence-transformers. Each needs its own upgrade branch with a full regression run.

### M-1 — JWT algorithm not pinned (Medium) — Fixed (tested)

User and admin strategies and `JwtModule` sign and verify with `HS256` only.

### M-2 — API security headers (Medium) — Fixed (tested); CSP open

The backend now sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, `X-Permitted-Cross-Domain-Policies: none` and
`Permissions-Policy`, and drops `X-Powered-By`. CSP was **not** added: inline PDF/file
responses may be rendered by the browser viewer, and that combination was not tested.
HSTS belongs at the TLS terminator (Nginx).

### M-3 — Customer login lockout (Medium) — Open

Login is limited per IP (5/min), but a distributed attack against one account is not
slowed. **Recommendation:** a per-account failure counter with exponential back-off,
and a notification to the account owner. Behind a feature flag, because it changes login behaviour.

### M-4 — Unauthenticated datastores (Medium) — Open

MongoDB, Redis and Qdrant in compose have no credentials. They are bound to
127.0.0.1, so exposure requires host compromise or SSRF to localhost (the SSRF guard
blocks private ranges). **Recommendation:** enable Mongo auth with per-service
users, Redis `requirepass`/ACL, and a Qdrant API key (the python-agent already reads
`QDRANT_API_KEY`, but the qdrant service sets none). This is a deployment change that needs
a maintenance window, so it was not made here.

### M-5 — OAuth state not bound to the browser session (Medium) — Open

The state proves which user started the flow, but not that the same browser finishes it.
An attacker could get a victim to complete the attacker's flow (account-linking CSRF).
**Recommendation:** an `HttpOnly`, `SameSite=Lax` nonce cookie set at start and
compared to a nonce inside the state.

### M-6 — NoSQL operator injection via query strings (Medium) — Mitigated (tested)

223 `@Query('x')` parameters take raw strings without runtime validation. Express
parses `?status[$ne]=x` into an object, which Mongoose passes through as an operator.
**Mitigation:** `queryOperatorGuard` (global middleware) rejects any query string
containing a key that starts with `$` (HTTP 400). Request bodies are not covered.
DTO validation remains the long-term fix.

### M-7 — No production config validation (Medium) — Fixed (tested)

`startup-checks.ts` runs before Nest boots when `NODE_ENV=production`. Startup fails on a
missing, placeholder or short `JWT_SECRET`, a placeholder `ENCRYPTION_KEY`, or
`CORS_ORIGIN=*`. It warns on shared secrets, non-HTTPS CORS, and Mongo without credentials.
Values are never printed.

### L-1 — Secrets hygiene in git (Low) — Mitigated

`backend/dump.rdb`, `python-agent/dump.rdb` and 30 `.pyc` files were tracked. The
dumps were inspected and hold only BullMQ queue keys (no emails, tokens or keys). They are
now untracked (staged deletions; local copies kept), and `.gitignore` covers dumps, keys
and certificates. They remain in history. A `gitleaks` job is added to CI.

### L-2 — Backups (Low) — Mitigated

`mongo-backup.sh` now sets `umask 077`, refuses empty archives, writes a SHA-256 file,
and uploads with SSE-KMS (`BACKUP_KMS_KEY_ID`) or SSE-S3. `verify-restore.sh` restores
into a network-isolated throwaway container. **Not yet executed.** Qdrant vectors
and Redis are not backed up. See DISASTER_RECOVERY_PLAN.md.

### L-3, L-4 — File serving (Low) — Open

Some routes serve uploads with `Content-Disposition: inline` and the MIME type stored
at upload. These routes need a bearer token, so stored XSS through a direct link is
unlikely. **Recommendation:** `attachment` for non-PDF/image types,
`X-Content-Type-Options` (now set), and RFC 6266 `filename*=` encoding.

### L-5 — CI security scanning (Low) — Mitigated

`.github/workflows/security.yml` adds gitleaks, npm audit (fails on critical),
pip-audit, the python security tests, semgrep (report-only) and trivy (report-only).
`.github/dependabot.yml` is added. **Neither has run on GitHub yet.**

### L-6 — Nginx CSP/HSTS (Low) — Open

Add HSTS (after confirming every subdomain is HTTPS) and a report-only CSP for the SPA first.

### Informational

- I-1: remove `github/workflows/deploy.yml` or move it to `.github/`.
- I-2: change `.gitignore` `models/` to an anchored path.
- I-3: verify python → backend notification calls against `JwtStrategy`.
- I-4: fix the stale comment about unencrypted OAuth tokens.

## 5. Areas not covered

- No dynamic testing (DAST) or penetration test against a running environment.
- Infrastructure (AWS IAM, security groups, S3 policies, EC2 hardening) was not accessible.
- Frontend reviewed for token storage and admin flows only. A full XSS review of
  every rendered field was not done.
- Tenant scoping was spot-checked on a sample of services, not proven for every query.
  The many existing tenant-isolation specs in the repo were run (see the test report).

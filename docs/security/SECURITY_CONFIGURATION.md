# Security Configuration

Settings that govern security behaviour, as implemented in this repository. Templates:
`deploy/env/backend.env.production.example`, `deploy/env/python-agent.env.production.example`,
`deploy/env/server.env.example`. Never commit real values. Generate secrets with
`openssl rand -base64 48`.

## 1. Secrets and settings

| Variable | Service | Required in prod | Purpose |
|---|---|---|---|
| `JWT_SECRET` | backend, python-agent | **Yes** (≥32 chars; <16 or a placeholder stops boot) | Signs user/admin/service JWTs |
| `ENCRYPTION_KEY` | backend, python-agent | **Yes** (warning if missing; boot fails if a placeholder) | AES-256-GCM key for stored OAuth tokens and secrets. Must differ from `JWT_SECRET` |
| `ENCRYPTION_KEY_PREVIOUS` | backend, python-agent | During rotation | Comma-separated old keys, decrypt only |
| `AUDIT_HMAC_SECRET` (+`_PREVIOUS`) | backend | Yes | Audit-log integrity. Must differ from `JWT_SECRET` |
| `INTERNAL_EXECUTION_SECRET` | backend, python-agent | Yes | Service-to-service calls. Must differ from `JWT_SECRET` |
| `ADMIN_JWT_EXPIRES_IN` | backend | No (default `8h`) | Platform-admin token lifetime (`30m`, `8h`, `1d`) |
| `JWT_EXPIRES_IN` | backend | No | Customer token lifetime |
| `CORS_ORIGIN` | backend | **Yes** (`*` stops boot; non-https warns) | Allowed browser origins |
| `MONGO_URI` | all | Yes | Warns if a non-local host has no credentials |
| `AI_OUTBOUND_APPROVAL` | python-agent | No (default **on**) | Human approval in an earlier turn before the agent sends email/WhatsApp, writes CRM, books meetings or calls non-GET integrations. `off`/`false`/`0`/`no` disables it. **Keep on in production** |
| `AGENT_GOVERNANCE_ENABLED` | python-agent | No (default off) | Ticket-based governance approvals |
| `QDRANT_API_KEY` | python-agent | Recommended | Qdrant auth (the server side must also be configured, see M-4) |
| `BACKUP_BUCKET`, `BACKUP_KMS_KEY_ID` | host | Yes for backups | S3 target. With a KMS key, uploads use SSE-KMS, otherwise SSE-S3 |

## 2. Startup checks (backend)

`backend/src/common/security/startup-checks.ts`, production only (`NODE_ENV=production`).

The service **refuses to start** when:
- `JWT_SECRET` is missing, a known placeholder, or shorter than 16 characters
- `ENCRYPTION_KEY` is a known placeholder
- `CORS_ORIGIN` is `*`

It **warns** (in the console, with variable names only) when:
- `JWT_SECRET` is shorter than 32 characters
- `ENCRYPTION_KEY` is unset (the legacy JWT-derived key is then used)
- `ENCRYPTION_KEY`, `AUDIT_HMAC_SECRET` or `INTERNAL_EXECUTION_SECRET` equals `JWT_SECRET`
- `CORS_ORIGIN` is unset or has a non-https origin
- `MONGO_URI` points at a non-local host without credentials

## 3. Key rotation

### Field-encryption key (`ENCRYPTION_KEY`)
1. Generate a new key.
2. Set `ENCRYPTION_KEY=<new>` and `ENCRYPTION_KEY_PREVIOUS=<old>[,<older>]` on **both**
   backend and python-agent, and restart both.
3. New writes use the new key, and old values stay readable.
4. Re-encrypt existing values. **Not built yet:** a job that reads each encrypted field,
   checks `EncryptionService.isCurrent()`, and rewrites it. Until that job exists, keep old
   keys in `ENCRYPTION_KEY_PREVIOUS` indefinitely.
5. Remove the old key only after re-encryption has been verified.

First deployment of `ENCRYPTION_KEY` (it was previously unset): existing data was written
with the JWT-derived key, which is still tried automatically. Do **not** rotate `JWT_SECRET`
until the data is re-encrypted, or put the old JWT secret into `ENCRYPTION_KEY_PREVIOUS`
as well (it is used verbatim as a key secret).

### `JWT_SECRET`
Rotation signs out every user and admin, and invalidates in-flight OAuth states.
Do it in a maintenance window, and see the note above about encrypted data.

### Platform admin sessions
`POST /auth/admin/logout` revokes all of that admin's tokens. Deactivation or a role change does
the same automatically. To force a sign-out of one admin without the API, increment
`tokenVersion` on their `adminaccounts` document.

## 4. HTTP layer

Backend (`main.ts`): `trust proxy`, `x-powered-by` disabled, and these headers:
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`X-Permitted-Cross-Domain-Policies: none`,
`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`.
Query strings with `$`-prefixed keys are rejected with 400.
Rate limits: 60/min/IP globally, 5/min on customer auth routes and on admin login.

Configure at Nginx (not done in this repo): HSTS, and a CSP for the SPA (start in report-only mode).

## 5. Tokens accepted by python-agent

HS256 signed with `JWT_SECRET`, with `exp` and `sub`, no `purpose` claim. If the token has a `jti`,
that session must still exist in the user's `sessions`, and the account must not be inactive.

## 6. CI security gates

`.github/workflows/security.yml`: gitleaks (fails on findings), npm audit (fails on critical),
pip-audit (fails on any known vulnerability), python security tests (fail on any failure),
semgrep and trivy (report-only). Expect the npm-audit (backend) and pip-audit jobs to be red
until the major upgrades in SECURITY_AUDIT.md D-1 land.
Dependabot: weekly.

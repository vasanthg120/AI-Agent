# Security Implementation

What changed in this hardening pass, where, and how it behaves. Finding IDs refer to
[SECURITY_AUDIT.md](SECURITY_AUDIT.md). Test evidence: [SECURITY_TEST_REPORT.md](SECURITY_TEST_REPORT.md).
Nothing here has been deployed. All changes are uncommitted in the working tree.

## Compatibility summary

| Change | API contract | Data migration | Flag / rollback |
|---|---|---|---|
| Outbound action approval (C-1) | Agent replies change for outbound tools: a preview first, execution on a later turn | None (new TTL collection `ai_action_approvals`) | `AI_OUTBOUND_APPROVAL=off` |
| OAuth purpose state (H-1) | None. In-flight connect flows older than the deploy must be restarted | None | Revert the controller change |
| Admin token versioning (H-2) | New `POST /auth/admin/logout`. Admin tokens issued before deploy lack `tv` and are treated as version 0, so they stay valid | New optional field `tokenVersion` (default 0) | `ADMIN_JWT_EXPIRES_IN` |
| Agent token checks (H-3) | Tokens without `exp`, with `purpose`, or with a revoked `jti` are now 401 | None | — |
| Encryption keyring (H-4) | None | None. Old ciphertext stays readable | `ENCRYPTION_KEY_PREVIOUS` |
| HS256 pin (M-1) | None (the platform already used HS256) | None | — |
| Security headers (M-2) | Adds response headers | None | — |
| Query operator guard (M-6) | Query strings with `$`-prefixed keys now get 400 | None | Remove the middleware line in `main.ts` |
| Startup checks (M-7) | Production boot fails on unsafe secrets | None | Fix the env |

## 1. AI outbound action approval (C-1)

Files: `python-agent/app/tools/outbound_gate.py` (new), `python-agent/app/memory/action_approvals.py` (new),
`python-agent/app/tools/registry.py`, `python-agent/app/agent/autonomy/actions.py`.

Flow inside `execute_tool` (after the sub-agent tool policy, before governance):

1. `outbound_gate.check(tool, input, context)` decides whether the call is outbound:
   - Always: `send_email`, `send_whatsapp_message`, `crm_create_task`, `gorilladash_action`.
   - `crm_contact` with action `upsert`. `calendar_tool` with `schedule_meeting`.
   - `integration_execute` unless the backend capability for that action is `GET`.
2. Unconfirmed call: store a preview `{org, user, conversation, request_id, sha256(tool+args)}`
   (30-minute TTL) and return the preview text to the model. For the two tools with
   their own preview (`crm_create_task`, `gorilladash_action`) the tool's own preview runs.
3. Confirmed call: allowed only if a preview with the same hash exists from a
   **different, earlier** request id in the same org/user/conversation. Otherwise
   refused, with an explanation the model can relay.
4. After the governance check, the approval is consumed atomically. If it was already used,
   the call is blocked. The `confirmed` flag is stripped before the tool runs (except for tools
   that need it themselves).
5. Errors anywhere in the gate refuse the action (fail closed).

Every outbound tool spec gets a `confirmed` boolean parameter (a copy; module specs are
not mutated), so the model can express "the user approved this".

Bypasses, each deliberate: `AI_OUTBOUND_APPROVAL=off`; a context marked
`outbound_preapproved` (set only by `autonomy/actions.execute`, after verifying the owner's
approval hash); a context carrying a governance approval.

## 2. OAuth state hardening (H-1)

`backend/src/common/security/oauth-state.ts`: `signOAuthState(jwt, purpose, claims)` /
`verifyOAuthState(jwt, state, purpose)`. 10-minute expiry. Purposes `gmail-oauth`,
`outlook-oauth`, `outlook-admin-consent`. Used in `gmail.controller.ts` and `outlook.controller.ts`.

## 3. Platform admin sessions (H-2)

- `AdminAccount.tokenVersion` (default 0). Admin JWT carries `tv`. `AdminJwtStrategy` rejects a mismatch.
- `tokenVersion` is incremented on logout (`POST /auth/admin/logout`), on deactivation and on role change.
- Admin token TTL: `ADMIN_JWT_EXPIRES_IN` (accepts `^\d+[smhd]?$`, else `8h`).
- `@Throttle` 5/min on admin login. Failed attempts are logged without the identifier or password.
  A dummy bcrypt compare runs for unknown accounts.
- `support_admin` stays read-only. The new `@AdminSelfService()` decorator lets the
  logout route through `SupportAdminReadonlyInterceptor`.
- Frontend `adminAuthStore.logout` calls the new endpoint, then clears local state even if the call fails.

## 4. python-agent token verification (H-3)

`python-agent/app/security.py: verify_token()`, used by `get_current_user` and the MCP server:
HS256, `exp` required, `sub` required, any `purpose` rejected. With `jti`: the session must
exist in `users.sessions`, and the account must not be `active: false`. Lookups use
`loginUserId` for member records. 15-second positive cache, at most 10,000 entries. A Mongo error rejects.

## 5. Encryption keyring (H-4)

Backend `EncryptionService` and python `app/encryption.py` share one design:

- Encrypt: always the primary key (`ENCRYPTION_KEY`; if absent, the JWT-derived key. In
  production that logs an error, and the startup check warns).
- Decrypt: try primary, then each `ENCRYPTION_KEY_PREVIOUS` entry (comma-separated), then the
  JWT-derived legacy key.
- Neither key present: the backend throws at construction and python raises `RuntimeError`.
  The `'insecure-fallback-secret'` literal is gone.
- Backend `isCurrent(ciphertext)` reports whether a value was written with the primary key,
  for a future re-encryption job.
- Format unchanged: `iv:tag:ciphertext` base64, AES-256-GCM, key = scrypt(secret, fixed salt,
  N=16384, r=8, p=1, 32 bytes). The salt is fixed and shared by both services, so each secret
  maps to one key. That is acceptable for high-entropy generated secrets, but it is a reason
  to never use a human-chosen passphrase as `ENCRYPTION_KEY`.

## 6. JWT algorithm pinning (M-1)

`auth.module.ts` (`signOptions.algorithm`, `verifyOptions.algorithms`), `jwt.strategy.ts`,
`admin-jwt.strategy.ts`: `HS256` only.

## 7. HTTP hardening (M-2, M-6)

`backend/src/main.ts` after `trust proxy`:

- `app.disable('x-powered-by')`
- `securityHeaders` (`common/security/security-headers.ts`)
- `queryOperatorGuard` (`common/security/query-operator-guard.ts`): recursive scan of
  `req.query` (depth 8) for keys beginning with `$`. Responds 400 with
  `"Query parameters may not contain operators."`

## 8. Production startup checks (M-7)

`common/security/startup-checks.ts: productionConfigProblems(env)`, called in `main.ts` before
`NestFactory.create`. See SECURITY_CONFIGURATION.md §2 for the full rule list.

## 9. Dependencies (D-1)

- `npm audit fix` (non-breaking) in backend/ and frontend/ (lockfiles only).
- `python-agent/requirements.txt`: pyjwt 2.15.0, requests 2.33.0, python-multipart 0.0.31,
  python-dotenv 1.2.2, pymongo 4.18.3, cryptography 50.0.0.

## 10. Repository and CI hygiene (L-1, L-5)

- Untracked `backend/dump.rdb`, `python-agent/dump.rdb` and 30 `.pyc` files (`git rm --cached`;
  files kept locally). `.gitignore` extended for dumps, archives, keys and certificates.
- `.github/workflows/security.yml`: gitleaks (full history), npm audit `--omit=dev --audit-level=critical`,
  pip-audit, python security tests, semgrep (report-only), trivy fs (report-only).
- `.github/dependabot.yml`: npm (2), pip, docker (3), github-actions.

The npm-audit job (backend) **will fail** until the remaining critical advisories (mongodb
driver) are resolved. The pip-audit job **will fail** until pypdf, mcp and the langchain
family are upgraded. That is intended, not a reason to lower the threshold or add ignores.

## 11. Backups (L-2)

`deploy/backup/mongo-backup.sh`: `umask 077`, empty-archive refusal, `.sha256` sidecar,
`--sse aws:kms` with `BACKUP_KMS_KEY_ID` (else `--sse AES256`), and retention that also covers checksums.
`deploy/backup/verify-restore.sh`: new, restore-test script (see DISASTER_RECOVERY_PLAN.md).

## 12. Test fixtures changed

- `python-agent/tests/test_phase5_routes.py`: tokens now include `exp`, and the session check is stubbed.
- `python-agent/tests/test_dynamic_agents_tool_policy.py`: the main-chat `send_email` test runs with
  the autonomy pre-approval marker, because the gate now (correctly) intercepts it.
- `backend/src/billing/billing-invoice.spec.ts`: supplies an `encryptionKey`, because
  `EncryptionService` no longer starts without one.
- `backend/src/auth/admin-auth.spec.ts`: five token-revocation tests added.

No assertion was weakened, and no security control is disabled in a test.

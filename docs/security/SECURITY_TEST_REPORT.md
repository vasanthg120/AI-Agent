# Security Test Report

Run date: 2026-12-16, on a developer workstation (Windows 11, Node 26.15.0, Python 3.12 in a
scratch virtualenv, local MongoDB). **Nothing was run against staging or production.**
The CI workflow `.github/workflows/security.yml` is new and has **not yet run on GitHub**.

## 1. Results at a glance

| Check | Before changes | After changes | Notes |
|---|---|---|---|
| Backend Jest, full suite, `--runInBand` (as CI) | — | 208 suites pass, 1 fails, 7 skipped. 2,624 tests pass, 1 fails, 43 skipped | The one failure is pre-existing and environmental (§3.1) |
| Backend Jest, parallel (baseline) | 196 pass, 9 fail, 7 skipped | — | Baseline failures came from parallel runs sharing one local Mongo |
| Backend `tsc --noEmit` | clean | clean | |
| Frontend `tsc` | clean | clean | |
| Frontend `vite build` | — | succeeds | Only chunk-size warnings |
| Frontend vitest | — | 29 files / 265 tests pass | With Node's native web storage off (§3.2) |
| python-agent pytest | 1,134 pass, 17 fail, 114 skipped | 1,167 pass, 17 fail | The same 17 failures before and after (§3.3) |
| `uv pip check` (python deps) | — | compatible | crewai and sentence-transformers not installed (stubbed), so unverified |
| `npm audit --omit=dev` backend | 4 critical / 17 high / 16 moderate | 4 critical / 10 high / 15 moderate | The rest need major upgrades |
| `npm audit --omit=dev` frontend | 7 high | 1 high | zod major |
| pip-audit (pinned requirements) | 12 packages flagged | pyjwt, requests, python-multipart, python-dotenv, pymongo, cryptography fixed | pypdf, mcp, langchain*, langgraph, sentence-transformers remain. pyjwt has 1 advisory with no fix |
| Shell scripts `bash -n` | — | pass | `mongo-backup.sh`, `verify-restore.sh` |
| Workflow/dependabot YAML parse | — | pass | Parsing only. Not executed |
| Restore test (`verify-restore.sh`) | — | **not executed** | No backup archive available locally |
| Secret scan (gitleaks) | — | **not executed locally** | Runs in the new CI job |
| SAST (semgrep), container scan (trivy) | — | **not executed locally** | Run in the new CI job, report-only |

## 2. New security tests

### python-agent

| File | Tests | What is proven |
|---|---|---|
| `tests/test_outbound_action_approval.py` | 17 | A prompt-injected `confirmed=true` is refused. Same-turn self-approval is refused. WhatsApp, CRM upsert, calendar invites, `crm_create_task` and `gorilladash_action` are gated. Earlier-turn approval runs exactly once. Tampered arguments are refused. Approval is bound to org/user/conversation. Reads are not gated. A missing request id fails closed. Mongo down refuses. A sub-agent preview cannot be approved. `integration_execute` GET passes, while DELETE and capability-lookup errors are gated. Autonomy pre-approval works. The flag-off switch works. A governance refusal leaves the approval unused. Specs gain `confirmed` |
| `tests/test_agent_token_acceptance.py` | 11 | Bridge/service/live-session tokens accepted. Refused: 2FA-challenge and OAuth-purpose tokens, revoked sessions, deactivated accounts, Mongo errors, forged/expired/no-`exp`/`alg: none`/no-`sub` tokens. Member-record sessions are checked via `loginUserId`. The MCP server applies identical rules |
| `tests/test_encryption_keyring.py` | 5 | Python decrypts ciphertext produced by the Node service, under the primary and the legacy JWT-derived key. Previous keys decrypt. Writes use the primary key. A tampered value fails |

### backend

| File | What is proven |
|---|---|
| `src/common/security/oauth-state.spec.ts` (6) | A state round-trips only for its own flow and expires within 10 minutes. An access token or internal token used as a state is refused. Forged/expired states are refused. A state is never accepted as a session by `JwtStrategy` |
| `src/common/encryption/encryption.service.spec.ts` (5) | Round trip. Refuses to start with no key. Legacy JWT-derived data is readable after `ENCRYPTION_KEY` is set. Rotation through `ENCRYPTION_KEY_PREVIOUS`. Tamper detection |
| `src/auth/admin-auth.spec.ts` (+5) | Tokens are short-lived and carry the version. Logout revokes every earlier token, and a new sign-in works. A pre-versioning token (no `tv`) works until the first revocation. A role change signs the account out. Re-activation does not revive old tokens. Unknown email and wrong password fail identically |
| `src/common/security/startup-checks.spec.ts` | Fatal and warning rules. Non-production is skipped. Secret values never appear in messages. Header middleware output |
| `src/common/security/query-operator-guard.spec.ts` (10 cases) | Real Express + HTTP: `status[$ne]`, `email[$regex]`, `ownerId[$in][]`, nested `filter[deep][$gt]`, top-level `$where` → 400. Normal parameters and a `$` inside a value pass |

All of these pass in the full in-band run.

### Existing isolation/security suites re-run (all pass)

These include `partners.e2e`, `reserve-execution-security`, `agent-governance.integration`,
`agent-monitoring.integration`, `work-automation.integration`, the cloud-files/gmail/outlook
controller specs, and python tenant-isolation, governance, tool-policy and Zapier approval tests.

## 3. Failures and their analysis

### 3.1 Backend — `sub-accounts.e2e.spec.ts` › "email index migration"

`E11000 duplicate key ... index: email_login_unique dup key: { email: null }` on the local
`agent.users` collection. The spec runs the index migration against the developer's real
local database, which holds legacy rows that collide. None of the files changed in this pass
are on that code path. This is a data-dependent, pre-existing failure. It was seen before the
encryption and query-guard changes, and it persists in the latest run. **Action for the team:**
point this spec at a throwaway database, as other e2e specs do. Verify that the production
migration handles null emails before running it there.

### 3.2 Frontend — `streamTelemetry.test.ts` (9 tests)

The default run fails with `Cannot read properties of undefined (reading 'setItem')`.
Node 26 defines its own global `localStorage`, which shadows jsdom's. With
`NODE_OPTIONS=--no-experimental-webstorage` (or `--no-webstorage`) all 265 tests pass.
Lockfile changes did not touch vitest or jsdom. **Action:** pin CI to the Node version in
use for development, or set that flag in the vitest config.

### 3.3 python-agent — 17 pre-existing failures

The identical set of 17 fails with the changes stashed and with them applied (for example
`test_dynamic_agents_hardening` classification, phase29 chat route billing (3), phase291
hidden SDK retry (2), phase6 catalog, roles identity validation (2)). They are attributed to the
local environment: `sentence_transformers` and `crewai` stubbed, some optional SDKs at
different versions. They were not investigated further, and they should be re-checked in CI
with the full requirements installed.

### 3.4 Regressions found and fixed during this pass

- Existing python route tests minted tokens without `exp` → fixtures updated, because the stricter check is intended.
- The main-chat `send_email` tool-policy test hit the new gate → it now runs with the explicit pre-approval marker.
- `billing-invoice.spec` hung because `EncryptionService` refuses to start keyless → the spec now supplies a key.
- Running pytest rewrote tracked `.pyc` files → restored, then untracked.

## 4. What has not been tested

- Any behaviour against a deployed environment (staging or production), including Nginx, TLS and real OAuth providers.
- The approval UX end to end with a real LLM. The tests drive `execute_tool` directly.
- Restore from a real backup.
- Load and performance impact of the per-request session check in python-agent (bounded by the 15 s cache).
- Penetration testing / DAST.

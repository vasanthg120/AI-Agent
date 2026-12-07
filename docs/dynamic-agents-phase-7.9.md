# Dynamic agents, Phase 7.9: CRM security hardening, patch isolation, release readiness

2026-12-02. Nothing was committed, staged, pushed or deployed. No production flag, price, margin or charge was touched. No
stored credential was read or decrypted. No historical record was changed. The production server and Qdrant were not
accessed.

## 1. Executive summary

**Verdict: not production-ready.** Two of the strict completion conditions are unmet: the historical Qdrant audit is
**BLOCKED** (no Qdrant reachable here), and the isolated patch is only **partly** separable (section 5).

* The Phase 7.7 and 7.8 fixes were re-audited against the code. Credentials, search, cache keys, manual sync and the
  workflow context are organization-scoped. No cross-organization path remained in them.
* The audit found **one new gap class** and fixed it: the `/business-knowledge/*` routes trusted an `organizationId`
  from the request body instead of the signed token. Details in section 2.
* The Qdrant audit tool now also reports every collection with exact counts, duplicate record references and an explicit
  `auditComplete` flag. It could only be tested against Qdrant's in-memory engine.
* A safe, approval-gated tool for the 3,518 repeated CRM ids was added. It has **not** been run.
* Python: **1,060 tests run: 946 passed, 0 failed, 114 skipped** (the 114 need a throwaway MongoDB and were not run).

## 2. Existing vulnerabilities

| # | Finding | Status |
|---|---|---|
| V1 | `POST /business-knowledge/profile/sync`: `organizationId` from the body. Any signed-in user could delete and replace **another organization's** business-profile points and re-write them under that organization | **Fixed** (new) |
| V2 | `POST /business-knowledge/chat`: same. Retrieved another organization's catalogs, price lists and profile, and billed the answer to that organization | **Fixed** (new) |
| V3 | `POST /business-knowledge/documents/discard-source`: deleted any point set by `documentId` with no organization condition. Needs a guessed UUID, but nothing tied it to the caller | **Fixed** (new) |
| V4 | `POST /workflows/{name}`: the request body's `context` was applied **after** the token's identity, so a body could name another `organization_id` or `user_id` | Fixed in `f38095d`; verified, and included in the patch |
| V5 | Everything in `docs/dynamic-agents-phase-7.7.md` and `7.8.md` | Already fixed; re-verified here |
| V6 | Qdrant point ids come from source type and record id, not organization (7.8 risk 4) | **Open, by design** (section 14) |

The NestJS callers of V1 to V3 all sign their token with the caller's own `organizationId` (checked in
`business-profile.service.ts`, `business-knowledge-chat.service.ts` and `business-knowledge-documents.service.ts`), so
legitimate traffic is unaffected.

## 3. Fixes implemented and verified

| File | Change |
|---|---|
| `python-agent/app/security.py` | New `assert_organization_matches(body_org, user)`. 403 unless the body organization equals the token's. A token with no organization fails closed |
| `python-agent/app/routes/business_knowledge.py` | Profile sync and chat call it. `discard-source` takes the organization from the token only (400 without one) and passes it to the delete |
| `python-agent/app/rag/vector_store.py` | `delete_by_document_id(document_id, organization_id=None)`. With an organization the delete also requires `organization_id` to match. Without it, behaviour is unchanged for the internal callers (role deletion, draft discard, call recordings) |
| `python-agent/scripts/crm_isolation_audit.py` | Adds `collections` (names, exact counts), `searchIndex.totalPoints`, `duplicateRecordReferences`, `recordReferencesInSeveralOrganizations`, `auditComplete`. Still read-only; ids only, no record text |
| `python-agent/scripts/crm_credential_compare.py` (new) | Section 9 |
| `python-agent/tests/test_phase79_security_hardening.py` (new) | 25 tests, section 11 |

No existing test, price, margin, billing rule or flag was edited. Line endings were preserved.

## 4. Files changed

Uncommitted: the six files above, this document and `docs/dynamic-agents-phase-7.9-security.patch`.
Nothing under `backend/` or `frontend/` changed.

## 5. Git working-tree analysis

The tree was clean at the start. Phases 7.7 and 7.8 are **already committed and pushed** (`f38095d`, on
`destination/vasanthg`) inside one 141-file commit together with the governance, monitoring, autonomy, billing and
dynamic-agent work. (7.8 described them as uncommitted; that is out of date.) `main` and `develop` still lack them.

| Class | Files |
|---|---|
| **A. 7.7 security** | `integrations/prospectconnect.py`, `memory/integration_store.py`, `tools/crm_{tool,deal,note,quote,account}_tool.py`, `rag/business_sync.py` (credentials), `agent/todo_eod.py` and `workflows/definitions.py` (organization threading only), `routes/workflows.py` (context order only) |
| **B. 7.8 security** | `rag/retriever.py`, `rag/business_sync.py` (`sync_for_organization`), `routes/sync.py`, `tools/document_tool.py`, `integrations/crm_mongo_sync.py` (`sync_due_for_org` only), `scripts/crm_isolation_audit.py` |
| **7.9 security** | `security.py`, `routes/business_knowledge.py`, `rag/vector_store.py`, `scripts/crm_credential_compare.py`, audit tool additions |
| **C. Regression tests** | `tests/test_phase77_crm_isolation.py`, `test_phase78_tenant_isolation.py`, `test_phase79_security_hardening.py` |
| **D. Unrelated** | autonomy, governance, monitoring, dynamic agents, billing client, observability, Langfuse, call copilot, chat route, staging scripts, ~20 other test files, `backend/` and `frontend/` |
| **E. Documentation** | `docs/dynamic-agents-phase-7.7.md`, `7.8.md`, `7.9.md` |
| **F. Needs review** | The security hunks inside `agent/todo_eod.py`, `workflows/definitions.py`, `routes/workflows.py`, `integrations/crm_mongo_sync.py`, `tools/registry.py`, `memory/working_memory.py`: each also carries governance or monitoring changes |

### Isolated patch: partly possible

`docs/dynamic-agents-phase-7.9-security.patch` (23 files, untracked, not staged) is built from the pre-security commit
`a8c623d` plus only the security changes. The six mixed files were cut to their security hunks by hand. It applies
cleanly to `a8c623d` (`git apply --check` passed, from a scratch copy).

**Run against that isolated copy: 55 of 60 security tests pass. 5 fail.** They are exactly the To-Do/EOD checks that
depend on code shared with the governance and billing-attribution work:

* `test_unattended_research_cannot_write`: needs `read_only` handling in `tools/registry.py` and `agent/graph.py`.
* `test_each_run_reads_only_its_own_organizations_crm` (4 cases): needs the organization passed into report
  attribution (`anthropic_client`, `crew_reports`).

So the credential, search, cache, sync and workflow-context fixes **do** stand alone. The "unattended agents can't
write" rule and its attribution do not, without taking governance code with them. I stopped there instead of
extracting those, because hand-cutting `registry.py` and `anthropic_client.py` is the kind of change that needs a
reviewer. **Decision for you:** release the patch as is (To-Do/EOD get organization scoping but not the read-only
rule), or ship the 7.7 to 7.9 security work together with the governance phases it is entangled with.

## 6. CRM credential isolation results

Verified in code and tests:

* `resolve_credentials(None | "")` returns `("", "")`. There is no `.env` or global fallback anywhere.
* `integration_store` lookups with no organization return nothing; the query is always `{provider, organizationId}`
  (backed by the unique index `{organizationId, provider}`).
* `deployment_crm_credentials` returns the deployment `CRM_BASE_URL` / `CRM_API_KEY` only for the organization named by
  `CRM_RAG_ORGANIZATION_ID`, and none at all when the variable is empty.
* All `crm_*` tool entry points pass the token's organization; the sync job passes the configured organization's
  credentials explicitly.
* CRM response cache keys include a hash of the credential identity, never the key itself.
* Static sweep: every route in `app/routes` authenticates; the only body-supplied organization ids were the three
  routes fixed above. `call-copilot/search` and `business-knowledge/documents/extract` read the token.

## 7. Qdrant audit results

**BLOCKED.** No Qdrant server was reachable (port closed; Docker/Qdrant not running), so no live collection was read.
The tool correctly reports this as `auditComplete: false` and `incomplete: ["search index: <ErrorClass>"]`, without the
address or key.

Verified only against Qdrant's in-memory engine: collection configuration (payload indexes on `user_id`,
`source_type`, `document_id`, `organization_id`), filters, the new scoped delete, and the audit counters. Not verified
against a real server: filter performance at scale, legacy shared collections in production, real point counts.

Run it on staging and production (read-only): `python -m scripts.crm_isolation_audit --out crm-audit.json`. Exit 2
means incomplete.

## 8. Historical data findings

Unchanged from `docs/dynamic-agents-phase-7.8.md` section 3: on the development database, no record disagrees with the
organization of the connection that wrote it and no reference crosses organizations. The search index, embeddings and
production data are unexamined. **Do not report this as "no exposure".**

## 9. Duplicate CRM ID investigation

The 3,518 ids are still split as in 7.8: 2,201 across ORG03 + ORG05 (sub-accounts of one parent, Hoops) and 1,317 across
ORG01 + ORG05 (744) and ORG01 + ORG02 (573) with no recorded relationship.

Nothing was compared. The verification tool is ready:

```
python -m scripts.crm_credential_compare --org-a <id> --org-b <id> --approved-in-memory-comparison
```

It refuses (exit 3) without that flag. It resolves both connections through the application's own lookup, compares
address and key in memory with a constant-time comparison, and prints one word: `match`, `no-match` or `unavailable`.
It never prints or stores a credential or address, never changes anything, and merges nothing. **It needs your
approval before it is run**, once per pair, against the database holding the real connections. A `match` supports
"same CRM account connected twice"; it does not by itself prove either connection should exist.

## 10. Mailbox and document search verification

Verified by the existing 7.8 tests (re-run, passing) and the new ones:

* Manual business sync: 400 without an organization; syncs only the caller's organization's mailboxes; starts the CRM
  index only for the configured organization (new test: another organization never starts it).
* Scheduled `sync_all` unchanged.
* Document search as `"*"`: needs the run's organization, returns nothing without one; a person's own search is
  unchanged. Role-based document access is untouched.
* CRM deal and quote manual syncs: the caller's organization only.

Not verified: real mailboxes (Microsoft Graph) and a real Qdrant.

## 11. AI agent security results

Audited the To-Do and EOD agents, workflow agents, scheduled reports, dynamic delegation, specialist agents, tool
execution, approvals and the cached tool-result path. No alternate permission or execution path was created.

* Organization context comes from the signed token on every route that runs an agent; a body can no longer override
  it (V4, V1 to V3).
* Tools resolve credentials only from the context's organization; missing organization fails closed.
* Tool-result and CRM caches are keyed by organization or credential identity (7.7/7.8 tests, re-run).
* Governance, approval and billing checks sit in `execute_tool` and `chat.py` and were not touched.

Remaining: I could not run agents against a real model or real CRM, and the 114 database-backed tests (governance
and approvals integration) were skipped.

## 12. Test results

| Run | Result |
|---|---|
| Full Python suite, isolated (closed ports for MongoDB, Redis, Qdrant) | **1,060 run: 946 passed, 114 skipped, 0 failed** (1,035 run before 7.9) |
| `test_phase79_security_hardening.py` | 25 of 25 pass |
| 7.7 + 7.8 + 7.9 security tests inside the isolated patch copy | 55 of 60 pass; 5 expected failures (section 5) |
| `py_compile` of the changed files | ok |

New 7.9 coverage: body-organization mismatch refused on all three routes with nothing read or written; scoped delete
leaves other organizations' points; unscoped delete unchanged; credential, deployment-credential and cache-namespace
rules; manual sync refusal and CRM-index restriction; audit extension (counts, duplicates, no record text, incomplete
reporting); credential-compare verdicts, no leakage on failure, refusal without approval.

**Skipped or not run, not "passed":**

* 114 database-backed Python tests (need a throwaway MongoDB; the in-`.env` database must not be used).
* Integration tests with real MongoDB, Redis and Qdrant: **unavailable**.
* NestJS and frontend tests, type checks and production builds: **not run**, nothing under `backend/` or `frontend/`
  changed.
* Mutation check of the new tests (confirming they fail without the fix): not run.

## 13. Performance results

By inspection only; nothing was measured.

* The new Qdrant delete filter uses `document_id` and `organization_id`, both with keyword payload indexes created by
  `ensure_collection`.
* Credential lookups use the unique `{organizationId, provider}` index.
* No index, migration or schema change was added.
* The audit extension adds one exact `count` per collection and one dictionary of record references: read-only, run
  off-line, memory proportional to distinct CRM record ids.
* Cache hit rates, CRM search latency and sync timing: **not measured** (no Redis, Qdrant or CRM).

## 14. Remaining risks

1. Qdrant history unexamined; production unexamined (BLOCKED).
2. The isolated patch cannot carry the To-Do/EOD read-only rule without governance code.
3. Point ids ignore the organization (V6). Safe with one indexed organization. Fixing it would duplicate every point
   until a full re-index; not done.
4. Indexing never removes points for records deleted in the source CRM.
5. `CRM_RAG_ORGANIZATION_ID` empty means the CRM index and its `.env` CRM are off, which is the safe state but changes
   behaviour for anyone who relied on the old global fallback.
6. Six security hunks live in mixed files (class F).
7. No staging validation with a real CRM, Qdrant and Redis.
8. Tests drop databases; python-agent's database name is fixed. Run them only against throwaway servers.

## 15. Exact deployment requirements

**Order (staging first):** backup, deploy the Python agent and NestJS together, run the audit, verify, then production.

1. Back up: `mongodump` of `integration_credentials`, all `crm_*` collections and `royalty_invoices`; a Qdrant
   snapshot of the `documents` collection (and any legacy collection the audit lists).
2. Backend and Python compatibility: no API contract changed. Only the three `/business-knowledge` routes now require
   the body `organizationId` to equal the token's; the NestJS code already sends both. A deploy of Python alone is
   safe; NestJS needs no change.
3. Environment (verify, don't add): `CRM_RAG_ORGANIZATION_ID` = the one organization allowed to use the deployment CRM
   (or empty to index no CRM); `JWT_SECRET` identical on both sides; `QDRANT_URL` / `QDRANT_COLLECTION` as today.
   No new variables.
4. Deploy the security patch (section 5 decision) or the full branch.
5. Run the audit tool (read-only) and keep the report private. Then decide on the historical steps in 7.8 section 7.
6. Post-deployment checklist: (a) a signed-in user of organization A calling `/business-knowledge/chat` with B's id gets
   403; (b) the same user with their own id works and is billed once; (c) business profile save still syncs; (d) a
   business document delete removes its points; (e) `POST /sync/business-context/run` with a token lacking an
   organization gets 400; (f) an organization other than the configured one sees no CRM search hits; (g) To-Do and EOD
   run and cite their own organization's CRM; (h) the audit reports `auditComplete: true`.

## 16. Rollback instructions

All 7.9 changes are code only; nothing migrated. Redeploy the previous Python image. Restoring the earlier behaviour
reopens V1 to V3, so do it only if legitimate traffic is refused. If a legitimate caller is refused (403), check that
its token carries `organizationId`. Collections need no restore unless a historical cleanup (7.8 section 7) was run;
that is what the section 15 snapshots are for.

## 17. Actions requiring my approval

1. Commit and push this phase, and the choice in section 5 (isolated patch vs shipping with the governance branch).
   `main` and `develop` still lack the 7.7 and 7.8 fixes: merging is urgent.
2. Run the Qdrant audit on staging and production (or start Qdrant locally to audit this machine's index).
3. Run `crm_credential_compare` for each of the three organization pairs, then decide on the 1,317 ids with no recorded
   relationship.
4. Provide a throwaway MongoDB (and Redis) to run the 114 skipped tests and the integration tests.
5. Take the backups in section 15.
6. Any cleanup of historical points or records (7.8 steps 3 to 9). Nothing destructive has been run.

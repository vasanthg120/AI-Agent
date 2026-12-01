# Dynamic agents, Phase 7.8: historical CRM data security audit

Audit and dry-run remediation plan, 2026-12-01.

No historical data was changed or deleted. Nothing was committed, pushed or deployed. No production flag, price,
margin or charge was touched. No stored credential was read or decrypted. All database access for the audit was
read-only. **The production server was not accessed.**

## 1. Summary

| Question | Answer |
|---|---|
| Is the credential fix live anywhere? | **Not from any committed code I checked.** `HEAD`, `main`, `destination/main`, `destination/vasanthg` and `develop` still look up credentials without an organization. The Phase 7.7 fix is uncommitted |
| Could another organization retrieve CRM data in the past? | **Yes, by the code**, in the windows in section 2. The widest one didn't need the credential bug |
| Did it happen? | **Unknown.** The search index couldn't be read, and no production data was available |
| Confirmed contamination in what could be read | **None found.** No record disagrees with the organization of the connection that wrote it, and 0 of 8,345 checked references cross organizations |
| Needs a person to confirm | 3,518 source record ids are each held by two organizations (section 3.2) |
| Gaps found in current code | Two, neither exposing CRM records. Both fixed (section 5) |

**This audit is incomplete.** Don't report it to anyone as "no exposure". Actions needing approval are in section 8.

## 2. Historical configuration and code paths

Dates are **commit dates**. A deployment kept the old behaviour until it ran newer code, so check them against the
real deployment log.

### 2.1 `CRM_RAG_ORGANIZATION_ID`

| Where | Finding |
|---|---|
| Introduced | `39d9e3f`, 2026-11-02. Documented in `417e6b2` the same day. It didn't exist before |
| `deploy/env/python-agent.env.production.example` | Present, empty |
| This machine's `python-agent/.env` and `backend/.env` | Not set. `CRM_BASE_URL` and `CRM_API_KEY` are empty |
| Local logs | The warning for "`CRM_BASE_URL` set without the variable" never appears. That fits either an empty URL or a set variable, and covers only the logged periods |
| Production server (`deploy.sh`, `/var/www/AI-Agent`) | **Unknown.** Its environment files aren't in the repository and weren't accessed |

**No deployment can be shown to have configured it.** None can be ruled out beyond this machine's current files.

### 2.2 Old credential lookup and index job

`business_sync.sync_all` runs every `RAG_SYNC_INTERVAL_MINUTES` (default 20). `sync_crm` read contacts, notes,
deals, accounts and quotes, embedded them, and upserted them into the Qdrant collection (`QDRANT_COLLECTION`,
default `documents`) with `user_id: "*"`. It only upserts: **it never removes a point.**

| Period | Whose credential the job used | Who could search the result |
|---|---|---|
| 2026-07-19 to 07-31 | One global lookup: the first stored `crm` credential, else `.env` | Everyone |
| 07-31 to 11-02 | Called with no organization. A stored legacy `crm` credential (`apiKey` + `baseUrl`) of **any** organization, else `.env` | **Everyone.** The filter was `user_id in [caller, "*"]` with no organization condition |
| 11-02 until the 7.7 fix is deployed | Only runs with the variable set. Still the unscoped lookup, so **another organization's** legacy `crm` credential could be used | The configured organization's users, who could then see another organization's records |
| With 7.7 (uncommitted) | The configured organization's own connection, else `.env` | The configured organization |

Two points that narrow or widen Phase 7.7's description:

* **Wider:** before 11-02, even a correct `.env` CRM was searchable by every organization. No wrong credential was
  needed.
* **Narrower:** with no organization, only a **legacy `crm` apiKey connection** could be returned. The loop that
  reads newer connections (`prospectconnect`, bearer, custom headers) required an organization. Hoops, Gorilla Dash
  and the data-source adapters always passed their own organization.

### 2.3 Other paths in the same period

| Path | Period | What could happen |
|---|---|---|
| Live CRM tools | 07-31 to 09-30 (`380a36a`) | An organization with no usable CRM connection of its own fell back to the deployment's `.env` CRM. It could **read** it. `crm_contact` defaults to `upsert`, so it could also **write its own contacts into it** |
| MongoDB CRM mirror | 07-31 to 09-30 | Looped only over organizations with a CRM credential. One whose connection produced no usable key could have the `.env` CRM mirrored into its `crm_deals` and `crm_quotes`. The oldest version also filled a missing URL or key from `.env`, one field at a time |
| CRM response cache | 07-28 to 11-02 | Keyed by CRM **address** only. The built-in CRM has one address for everyone, as does each hosted CRM. An identical request within the cache lifetime (default 90 s) got another organization's answer |
| Tool result cache | until 11-02 | Keyed by user id. Scheduled runs in every organization act as `"*"` |

The live-tool and mirror paths need `CRM_BASE_URL` and `CRM_API_KEY` to have been set. The cache paths need Redis
running. All cache entries have long expired.

## 3. Database findings

**Source:** this machine's development MongoDB (database `agent`, 45 organizations). It is not production. A backend
was running against it during the audit. Its earliest CRM rows were inserted on 2026-10-20, so it holds **no CRM data
from before 09-30**. All counts are exact counts (`estimatedDocumentCount` was wrong by up to 45 on this database).
Organizations are shown by the pseudonyms the audit tool assigns.

### 3.1 Affected collections and integrity

"Pre-fix" means inserted from 09-30 to 11-01, dated by MongoDB id.

| Collection | Records | Organizations | Pre-fix | Organization doesn't exist |
|---|---|---|---|---|
| `crm_deals` | 2,527 | 11 | 612 | 2 |
| `crm_quotes` | 1,966 | 21 | 103 | 0 |
| `crm_contacts` | 10,656 | 30 | 909 | 0 |
| `crm_accounts` | 6,938 | 3 | 0 | 0 |
| `crm_activities` | 7,508 | 26 | 0 | 0 |
| `royalty_invoices` | 1,265 | 4 | 56 | 0 |
| `crm_deal_owner_mappings` | 5 | 4 | 2 | 3 |
| `crm_source_samples` | 407 | 254 | 141 | 387 (their data source is missing too) |
| `crm_sync_runs` | 1,057 | 254 | 292 | 624 (same) |
| `crm_quote_counters` | 886 | 886 | 397 | 869 |
| `crm_mapping_versions`, `customer_profiles`, `crm_products`, `crm_decorations` | 3, 5, 5, 11 | | 2, 1, 0, 0 | 0 |

`crm_notes`, `crm_tags` and `crm_quote_payments` are empty.

| Check | Result |
|---|---|
| Missing `organizationId` | 0 |
| Record's organization differs from its data source's | 0 |
| Duplicate source id within one organization and data source (deals, quotes, contacts, accounts) | 0 |
| `crm_quotes.dealId` to another organization | 0 of 1,949 |
| `royalty_invoices.quoteId` / `dealId` to another organization | 0 of 1,265 / 0 of 1,265 |
| `crm_activities.dealId` to another organization | 0 of 3,866 |
| Legacy `crm` connections stored **now** (what the unscoped lookup could return) | **0**. Deleted ones leave no trace |

The rows of organizations that don't exist are probably left over from test runs against this database. That is an
inference, not verified, and they aren't evidence of contamination.

**Limit:** these checks compare records with the connection that wrote them. If a connection itself used another
organization's credential, its records would still look consistent.

### 3.2 Source records held by two organizations

| Pair | Relationship | CRM | Deals | Quotes | Contacts | Accounts | Total ids | First inserted |
|---|---|---|---|---|---|---|---|---|
| ORG03 + ORG05 | Sub-accounts of one parent (ORG02) | Hoops | 374 | 374 | 755 | 698 | 2,201 | 2026-11-19 |
| ORG01 + ORG05 | **None recorded** | ProspectConnect | 108 | 111 | 525 | | 744 | 2026-10-20 |
| ORG01 + ORG02 | **None recorded** | Gorilla Dash | 289 | | 284 | | 573 | 2026-10-26 |

That is 3,518 ids in 7,036 documents. `crm_activities` derived from them aren't counted.

In each pair, both organizations have their own saved connection to the same host, and each copy was written through
that organization's own data source. The likeliest explanation is that the same CRM account was connected to both.
**This is not verified.** A shared host proves nothing on a hosted CRM, and I didn't decrypt keys to compare them.
The two pairs with no recorded relationship matter most. The scoped lookup these adapters use dates from 09-30, before
the first of these rows.

### 3.3 Derived data (chat, reports, usage)

| Store | Finding |
|---|---|
| `daily_reports` (146), `notifications` (123), `work_eod_reports` (1) | Each one's organization matches its user's |
| `conversations` | 158 match their user's organization. 5 couldn't be checked. No stored message lists a CRM tool |
| `agent_executions`: CRM tools before 11-02 | 12 calls, all from one organization, so no cross-organization cache hit is recorded |
| `agent_executions`: `search_business_context` | 190 calls, **all recorded as failed**, with no error text. 6 were before 11-02, from 2 organizations |
| `agent_roles` | 4, none with a source document |

A matching organization id doesn't prove the **text** inside came from that organization's CRM.

### 3.4 Search index, embeddings, cache

**Not examined.** Qdrant wasn't running, Docker Desktop was stopped, and I found no Qdrant data directory outside
Docker. Embeddings live only in these points, so **nothing is known about historical search points or embeddings,
here or in production.** Redis was also down. Old cache entries would have expired within minutes.

Local logs (2026-10-13 to 11-26, with gaps) show about 105 `sync_all` runs, no CRM sync failure, and no logged
request to Qdrant's port, although other HTTP requests are logged. This **suggests** no CRM was indexed during those
runs. It doesn't prove it: the old code returned an empty result without an error when it had no credential, failed
connections log no request line, and there are gaps.

## 4. Exposure assessment

| # | Exposure | Level | Evidence |
|---|---|---|---|
| E1 | Any organization could search the shared CRM index (to 11-02) | **Possible** | Code. Needs CRM points to have existed. Index not read |
| E2 | Another organization's CRM indexed under the configured one | **Possible** where the variable was set and another organization had a legacy `crm` connection | Code. None stored locally now |
| E3 | `.env` CRM read or written by other organizations (to 09-30) | **Possible** where `.env` CRM was set | Code. No local data from then |
| E4 | CRM response shared through the cache (to 11-02) | **Possible**, short-lived | Code. No local record of it |
| E5 | Mirrored MongoDB records in the wrong organization | **Not found**; shared accounts unconfirmed | Section 3 |
| | **Confirmed exposure** | **None** | |

Whether to notify anyone depends on running the audit on production. Whoever owns privacy and legal obligations should
decide that with its result.

## 5. Changes made in this phase

The Phase 7.7 fixes weren't rewritten. Both changes below are to **code**, not data.

**A. Manual business sync is now organization-scoped.** `POST /sync/business-context/run` let any signed-in user run
the platform-wide job: every organization's mailboxes, returning a platform-wide count. It now syncs only the caller's
mailboxes, and the CRM index only if the caller is the configured organization. The scheduler still runs `sync_all`,
whose behaviour is unchanged.

**B. Document search fails closed for the shared id.** `search_documents` filtered on user id alone. Run as `"*"`
(the fallback for unattended To-Do, EOD and autonomous runs with no user), it matched **every organization's** shared
AI role documents. `"*"` now also needs the run's organization, and gets nothing without one. A person's search is
unchanged. This never exposed CRM records, which use other source types. I didn't establish that it happened.

**Behaviour changes to check**
* A caller of the manual sync with no `organizationId` in its token now gets 400. I found no caller in this
  repository. An outside job that used it to sync everyone would now sync one organization or be refused.
* A role document with no `organization_id` is no longer found by `"*"`. `stamp_role_documents` adds it at startup.

**C. New read-only audit tool**, `python-agent/scripts/crm_isolation_audit.py`. Run from `python-agent/`:

```
python -m scripts.crm_isolation_audit --out crm-audit.json
```

It repeats section 3 and also checks the search index: unstamped CRM points, points of missing organizations, each
point's organization against the MongoDB CRM mirror, sync dates and windows, and shared documents with no
organization. It has no write option. It doesn't request record text, vectors or stored secrets. Organizations are
pseudonyms unless `--show-organization-ids` is given (pseudonyms can change if the data changes). Exit 2 means a store
couldn't be read.

Its limits: it checks only against the MongoDB mirror, which isn't the source CRM. CRM notes aren't mirrored, so they
are always unverifiable. It can't see content already copied into chats or reports.

On this machine it exited **2** (search index unreachable). Its only proposed action was to confirm the shared CRM
accounts (9 groups across the 3 pairs).

**Files:** modified `app/rag/{retriever,business_sync}.py`, `app/routes/sync.py`, `app/tools/document_tool.py`. New
`scripts/crm_isolation_audit.py`, `tests/test_phase78_tenant_isolation.py` and this document. No existing test was
edited. Line endings were kept.

## 6. Security tests and regression results

| Requirement | Covered by |
|---|---|
| A can't access B's CRM data | 7.7: all 7 CRM tools, against recorded requests. 7.8: search through Qdrant's in-memory engine |
| Missing organization ids fail closed | 7.7: credentials, tools, workflows, index job. 7.8: business and document search, manual sync |
| Indexing uses the right credentials | 7.7: index job |
| Manual sync stays organization-scoped | 7.7: CRM deal sync. 7.8: business sync, sync and discover of another organization's data source |
| To-Do and EOD agents | 7.7: through the real workflow engine and agent graph. 7.8: their document search as `"*"` |
| Cached results can't cross organizations | 7.8: both search tools, including ids forged in the tool input. Existing: CRM cache namespace and tool cache keys |

| Run (Python) | Result |
|---|---|
| Full suite before the changes | 1,016 run: 902 passed, 114 skipped |
| Full suite after | **1,035 run: 921 passed, 114 skipped, 0 failed** |
| New 7.8 tests | 19 of 19 pass |
| New tests with changes A and B reverted in memory | 7 fail, as they should |

**How it was run:** MongoDB, Redis, Qdrant and the backend were pointed at a closed port, with the database-test
variables unset, so no test could reach the data under audit. An earlier unisolated attempt was stopped by the
editor's permission check before it ran.

**Not run:** the 114 database-backed tests (they need a throwaway MongoDB), and the NestJS and frontend suites (no
backend or frontend file changed in this phase). Nothing was tested against a real CRM or a real Qdrant server.

## 7. Dry-run remediation plan

**None of this has been run.** Order matters: close the hole, measure, then change data.

| Step | Action | Selection | Local count | Reversible by |
|---|---|---|---|---|
| 0 | Close the open path. Either deploy 7.7 + 7.8, or until then clear `CRM_RAG_ORGANIZATION_ID` (stops CRM indexing) | | | Redeploy / restore the value |
| 1 | Run the audit tool on each deployment. Keep the report private | read-only | | n/a |
| 2 | Before any change: Qdrant collection snapshot and `mongodump` of affected collections. Restrict access: they hold the suspect data. Keep them as evidence | | | n/a |
| 3 | **Unstamped CRM points:** delete | `source_type` in `crm_contact, crm_deal, crm_note, crm_account, crm_quote` AND `user_id = "*"` AND `organization_id` empty | Unknown | Snapshot |
| 4 | **Wrong organization mappings, search:** where the source is another organization, treat as an incident. Delete that organization's CRM points, all of them, since ids alone can't clear the rest | the CRM types AND `organization_id = <affected>` | Unknown | Snapshot |
| 5 | **Points of missing organizations:** delete | CRM types AND that `organization_id` | Unknown | Snapshot |
| 6 | **Embeddings:** no separate step. Each point holds its text and vector together, so deleting removes both. Re-indexing makes new ones | | | |
| 7 | **MongoDB mappings:** only for a pair that turns out not to share an account. Disconnect the wrong connection, then remove that organization's records for that data source, including derived activities and invoices. **Don't reassign `organizationId` by hand.** Royalty invoices are financial records: review them with finance, don't delete them automatically | `organizationId` AND `dataSourceId` | 0 shown wrong | `mongodump` |
| 8 | **Cached results:** nothing needed; they have expired. If step 0 happens during an incident, wait 90 s (or your `CRM_CACHE_TTL_SECONDS`) after deploying | | | |
| 9 | **Re-index** after 0 and 3 to 5, because indexing never removes old points. Only the one configured organization can be indexed. It is capped at `RAG_SYNC_MAX_PAGES` × 100 records per module (default 4,000): check the counts against the source CRM | | | Delete the points |
| 10 | **Source CRM (E3):** if `.env` CRM was set before 09-30, have its owner look for contacts they don't recognize. The CRM's own logs are the best evidence | | | Owner's decision |
| 11 | **Chats and reports:** only if 1 or 4 confirms exposure. Find affected conversations and reports in the window for review | | | |
| 12 | **Evidence of use:** collect server, Qdrant and CRM access logs for the windows before they rotate away | | | |

**Credential rotation:** the evidence doesn't require it. The paths found **used** a credential on another
organization's behalf; I found none that showed its value to anyone (cache keys never held the raw key). Rotate if
step 1 shows another organization's connection was used (its owner's key), if the deployment `CRM_API_KEY` served
other organizations (as a precaution), or if logs or backups may have exposed a key. I didn't audit historical logs
for secrets.

## 8. Actions that need your approval

| # | Decision | Why it matters |
|---|---|---|
| 1 | **Urgent:** commit and deploy 7.7 + 7.8, or clear the variable in production meanwhile | The committed code still has the unscoped lookup. Review the whole uncommitted tree first: it holds several earlier phases |
| 2 | Give access to, or run yourself, the audit on production (read-only), with its release history and environment history | The real answer is there |
| 3 | Start Docker/Qdrant here, or say this machine never indexed CRM data you care about | The local index is unexamined |
| 4 | Confirm with the owners that each pair in 3.2 connected the same CRM account, or approve an in-memory comparison of decrypted keys that prints only match or no match | Decides whether 3,518 shared ids are normal |
| 5 | Approve snapshots (step 2) | They copy the data |
| 6 | Approve each of steps 3, 4, 5, 7 and 9 **after** seeing production counts | Destructive |
| 7 | Decide on rotation and on notifying anyone | Depends on 2 |

I stopped here. No historical data will be changed without your approval.

## 9. Remaining risks

1. The fix isn't deployed from any committed branch I checked (section 1). `develop` also lacks the 11-02 search
   filter.
2. The search index, production data and production configuration are unexamined.
3. Deleted credentials, rotated logs and expired cache entries leave nothing to examine. Parts of the history may
   never be provable either way.
4. A search point's id comes from source type and record id, **not** organization. Records with the same id in two
   organizations would overwrite each other. With one indexed organization this doesn't leak, but changing the
   variable re-stamps matching points and leaves the rest under the old one. Not changed: new ids would duplicate
   every point until a full re-index.
5. The index never removes records deleted in the source CRM.
6. Isolation hasn't been validated on staging with real CRMs, Qdrant and Redis.
7. Tests drop databases and python-agent's database name is fixed, so run them only against throwaway servers.
8. Phase 7.7's other open items remain.

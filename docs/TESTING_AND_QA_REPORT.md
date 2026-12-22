# Testing and QA report: stabilisation work

All runs on 2026-12-18, on the development machine (Windows, local MongoDB). Nothing here was run in staging or production.

## Results

| Suite | Command | Result |
|---|---|---|
| Backend typecheck | `npx tsc --noEmit -p tsconfig.json` | Clean |
| Backend tests (full) | `npx jest --maxWorkers=5 --forceExit` | **226 suites, 2,893 tests passed, 0 failed**; 7 suites and 43 tests skipped. The skipped suites are switched on only when an outside service they need is configured, such as the cross-service suites below. |
| Backend cross-service billing | `call-copilot-billing.cross-service.spec.ts` against a throwaway `mongod` and the real Python service | Passed (10 tests, the coaching test in a separate run) |
| Frontend typecheck | `npx tsc -b` | Clean |
| Frontend tests (full) | `npx vitest run` | **39 files, 351 tests passed** |
| Frontend production build | `npx vite build` | Passed (only the existing chunk-size warning) |
| Python (full, this machine) | `python -m pytest -q tests --continue-on-collection-errors` | **1,160 passed, 17 failed, 93 skipped; 8 modules not collected.** Every failure and collection error comes from the environment (below). |
| Python, the areas changed | governance, dynamic agents, knowledge access, Outlook paging, insights tools | **459 passed**, 0 failed |

### Python failures on this machine, and why they are not code failures

The machine has Python 3.15 and package versions that differ from `requirements.txt`. CI uses Python 3.12 and the pinned versions.

| Cause | Tests affected |
|---|---|
| The installed Anthropic SDK uses `httpx2`; the tests build an `httpx.Client` | 10 tests (`test_phase291_pricing_accounting`, `test_org_context`, `test_roles_identity_validation`) |
| `mcp` 2.x installed instead of the pinned 1.9 (`Server.list_tools` was removed) | 5 tests, plus 6 modules not collected (`test_agent_token_acceptance`, `test_mcp_role_authorization`, `test_graph_error_handlers`, `test_outlook_token_refresh`, `test_phase61_scheduled_governance`, `test_zoho_mail`) |
| `crewai` not installed | 2 modules not collected (`test_phase77_*`) |
| The embedding model is replaced by a stub that refuses to embed | 2 tests |

Before this work, 22 Python tests failed. The 5 that had code causes are fixed:

- Two tools had no governance classification.
- A test payload lacked `page_context`.

**Action:** confirm the whole Python suite in CI on the pinned versions before release.

## New and changed tests

| Area | Tests | Kind |
|---|---|---|
| Live call audio (3.1) | `live-call.spec.ts` (22), `liveCall.test.ts` (9) | Real Mongo with two simulated servers; browser client with a fake socket |
| Call context (3.2) | `live-call.spec.ts` "the customer on the call" | Real Mongo |
| Knowledge audiences (3.3) | `knowledge-access.spec.ts` (7), `test_knowledge_access.py` | Real Mongo; Python with a stubbed vector store |
| Email statuses (3.4) | `email-action-status.spec.ts` (7) | Real Mongo |
| Email sync (3.5) | `email-sync-lifecycle.spec.ts` (including 10,000 emails across interrupted runs), `test_outlook_paging.py` (8) | Real Mongo |
| Finance totals and overdue (3.6, 3.7) | `finance-totals.spec.ts` (20) | Real Mongo |
| Vendor profitability (3.8) | `quote-costing.spec.ts` (8), `vendor-profitability*.spec.ts` | Real Mongo |
| File serving (3.9) | `stored-files.spec.ts` (3) | Unit |
| Metering (3.10) | `finance-totals.spec.ts` "reading a file", cross-service billing spec | Real Mongo and the real Python service |
| Margin and overdue-bill findings | `detectors.spec.ts` (9 new) | Unit |
| Who sees finance findings | `insight-access.spec.ts` (7), `test_insights_tools.py` (2 new) | Unit; real Mongo (Python) |
| Quote suggestions | `quote-suggestions.spec.ts` (6), `finance-quote-link.spec.ts` (2 new, including across organisations), `finance.test.tsx` | Unit; real Mongo; React |
| Finance screens | `finance.test.tsx` (10) | React |

## Tests changed because the required behaviour changed

These tests were updated, not weakened. Each now asserts the behaviour the brief requires.

- `live-call.spec.ts`: a resume reply now also returns the saved transcript lines, so the browser can show what was already heard.
- `call-copilot-billing.cross-service.spec.ts`: the coaching review is held and charged once on its own hold. The call's own charge is unchanged. More transcript was added so the call can be reviewed at all.
- `test_dynamic_agents_phase29.py`: the payload includes `page_context`, which the endpoint already takes.

## CI changes

- `deploy.yml`: the frontend job runs `npx vitest run` before the build.
- `security.yml`: `test_knowledge_access.py` and `test_outlook_paging.py` are added to the Python security tests.

## Not tested

- Load and latency (for example, many live calls at once, or a 50,000-message mailbox).
- Real browsers and devices: the live call client was tested with a fake socket, not over a real flaky network.
- AI output quality: there are no evaluation sets.
- Third-party integrations that need live accounts.

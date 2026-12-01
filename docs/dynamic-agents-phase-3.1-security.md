# Dynamic agents, Phase 3.1: billing security fix

Date: 2026-11-30. Nothing was deployed, committed or pushed. No feature flag was enabled. No paid AI call was made.

This closes remaining risk 1 of the [Phase 3 report](dynamic-agents-phase-3.md) (also carried in the Phase 4 report).

## 1. The vulnerability

`POST /billing/credits/reserve-execution` enlarges a chat turn's credit hold before a delegated execution. It was meant
for `python-agent` only, but any signed-in member or `pat_` API token could call it, and it sized the hold from model
rates in the request body. Very low rates inflated the credits-per-dollar factor until the organization's whole
available balance was held until the reservation expired (about 10 minutes, repeatable on each new reservation). It
could not charge credits or reach another organization's wallet.

The audit found these further problems:

| # | Problem | Effect |
|---|---|---|
| A | `release` accepted any member of the organization | Releasing a turn that was still running made its `settle` charge 0: **unbilled AI use**. This needs the turn's `requestId`. |
| B | `reserve` accepted any member and any `requestId` | Members could hold credits directly, and a repeated `requestId` returned another organization's reservation ID and amount. |
| C | The reservation's user was never checked | A member could enlarge a colleague's hold. |
| D | An expired reservation not yet swept could be enlarged | The call also extended its expiry, reviving the hold. |
| E | The only server-side maximum was the request validator's USD 100 | The platform limit, the organization's limit and its opt-in were enforced only in Python. |
| F | A repeat call with different values was accepted | It was answered from the new caller's values. |
| G | If the write enlarging a hold landed but its response was lost, the extra was freed anyway | Settlement then freed it a second time, eating into other turns' holds on the same wallet. |

## 2. Root cause

* `JwtAuthGuard` proves **who** is calling, not **what kind** of caller it is. `JwtStrategy` already labelled each
  request `session`, `api_token` or `service`, but no billing route read the label. "Internal" existed only in comments.
* The route trusted the intended caller's inputs (prices, limit) because the design assumed only that caller existed.

## 3. Protection implemented

### Who can call

| Route | Requires |
|---|---|
| `reserve`, `settle`, `release` | `JwtAuthGuard` + `ServiceAuthGuard` (`authMethod === 'service'`) |
| `reserve-execution` | the same, + `InternalExecutionGuard` |

Every user session (user, admin or owner) and every API token gets 403. No credentials gets 401.

`InternalExecutionGuard` requires a second token in `X-Haive-Internal-Execution`:

* signed with a key that signs no user token: `INTERNAL_EXECUTION_SECRET` (at least 32 characters) if set, otherwise
  HMAC-SHA256 of `JWT_SECRET` with the label `haive/internal/execution-budget/v1`;
* HS256 only, fixed issuer and audience, lifetime at most 120 seconds (`python-agent` uses 60), with 30 seconds of
  clock tolerance;
* bound to this user, organization, `requestId`, cost limit and model list.

`JwtStrategy` now also refuses the service shortcut to any token with a `jti`. Login tokens have one and service tokens
don't. No current API can give an account the `service` role; this covers a direct database edit or a future mistake.

### Pricing

* The request carries model IDs only. Prices, rates, credit amounts and any other field are refused with 400.
* Rates come from `backend/src/billing/execution-model-rates.ts`, which mirrors the estimator in
  `python-agent/app/observability/cost.py`. Both test suites check `execution-model-rates.contract.json`.
* The response returns the rates used. If they differ from its own, `python-agent` does not delegate.
* These rates only turn a USD limit into a hold. **Customer pricing, margins, `ProviderPricing` and settlement are
  unchanged.**

### Ownership

All of these must hold. Ownership failures answer 404, so they don't reveal that a reservation exists.

* The parent execution (the turn's reservation) exists, on the caller's wallet, **made by the same user**.
* Every model call (`agent_executions`) and delegated-execution record under that `requestId` belongs to the same
  organization and user. A blank value on a call row is allowed, as such a call recorded none.
* The organization exists, isn't suspended or archived, has delegation turned on, and passes the sub-account
  subscription check. The user is an active member of it. Otherwise 403.

Sub-agents have no reservation of their own. They spend under the parent's `requestId`.

### Limits

* The cost limit is lowered to the smaller of the platform maximum (`DYNAMIC_AGENTS_MAX_COST_USD`, default 2) and the
  organization's `maxCostUsd`. A blank or non-numeric platform setting means the default.
* The hold still never exceeds the wallet's available credits, never changes the balance and never triggers Auto
  Recharge.

### Repeats, expiry and failures

* The reservation stores what was authorized. An identical repeat returns the stored answer and holds nothing more.
  A different one gets 409. A repeat never extends the expiry.
* Closed or expired reservations get 409. The write itself also requires an unexpired, pending reservation, and any
  extra just held is freed if it doesn't apply.
* If the write throws, the service reads the row back and frees the extra only if the row doesn't hold it.
* `reserve` answers 409 for a `requestId` that belongs to another wallet.
* Cancelled and failed turns close as before: settled if delegated model calls were made, otherwise released.
  `settle`, `release`, the expiry sweep and wallet arithmetic are unchanged.

## 4. Callers and bypass review

| Checked | Result |
|---|---|
| HTTP callers of the four routes | Only `python-agent/app/billing/client.py`. Its existing service token satisfies `ServiceAuthGuard`. |
| Frontend | Calls none of the four (only `credits/purchase` and `credits/confirm-purchase`). No change. |
| NestJS features (business knowledge, finance, email, CRM and others) | Call `ReservationService` in process with server-generated IDs, so route guards don't affect them. |
| Other routes to `authorizeExecutionBudget` | None. |
| Ways for a user to get a service token | None found. `python-agent` sends service tokens only to `BACKEND_URL`; external CRM connections use their own stored keys. |
| Ways to assign the `service` role | None. Role inputs are validated against fixed lists. |

## 5. Files changed by this phase

The working tree already held uncommitted Phase 2.8 to 4 work, which this phase leaves as it was apart from these.

| File | Change |
|---|---|
| `backend/src/billing/guards/service-auth.guard.ts` | New |
| `backend/src/billing/guards/internal-execution.guard.ts` | New |
| `backend/src/billing/execution-model-rates.ts`, `.contract.json` | New: server-side rates and the shared contract |
| `backend/src/billing/billing.controller.ts` | Guards on four routes; rates chosen on the server |
| `backend/src/billing/dto/execution-budget.dto.ts` | `rates` replaced by `models` |
| `backend/src/billing/reservation.service.ts` | Ownership, expiry, limits, repeats, lost-write handling, cross-wallet `requestId` |
| `backend/src/billing/schemas/credit-reservation.schema.ts` | Optional `executionBudget` field; no migration |
| `backend/src/auth/strategies/jwt.strategy.ts` | Service shortcut refused to tokens with a `jti` |
| `python-agent/app/service_token.py` | Mints the execution token |
| `python-agent/app/billing/client.py` | Sends models and the token; checks the returned rates |
| `python-agent/app/config.py` | Optional `INTERNAL_EXECUTION_SECRET` |
| `deploy/env/*.env.production.example` | The optional settings, left empty |
| `backend/src/billing/reserve-execution-security.spec.ts` | New security tests |
| `backend/src/billing/execution-budget.spec.ts` | New signature and request shape. The older arithmetic tests stub only the organization-limit lookup. |
| `python-agent/tests/test_phase31_execution_auth.py` | New |
| `python-agent/tests/test_dynamic_agents_phase29.py` | One test updated to the new request |

## 6. Tests

The new NestJS spec uses real HTTP, the real `JwtAuthGuard`, `JwtStrategy`, new guards, validation pipe, services and
MongoDB. Account and session lookup is faked. When Python's virtualenv is present, it also runs the **real Python
billing client** against that server: reserve, authorize twice, settle. Without the virtualenv that one test is skipped.

It covers: no credentials; user, admin, owner and API-token callers; forged, expired, long-lived and mismatched
internal tokens; caller-supplied prices; other organizations and users; invalid parent and child records; opt-in and
membership; every maximum; concurrent, later and replayed duplicates; expiry; write failures; settlement; release; and
`reserve`, `settle` and `release` called by users.

To check that the tests detect the hole, the new route guards were temporarily removed: 23 tests failed. The file was
then restored byte for byte.

Results:

| Run (final code) | Result |
|---|---|
| NestJS, full suite, fresh database | **158 suites passed, 2 skipped, 0 failed. 1790 tests passed, 7 skipped.** |
| NestJS, billing, auth, sub-account, permission and organization specs, on a database other specs had already used | 29 suites, 323 passed |
| `reserve-execution-security.spec.ts` and `execution-budget.spec.ts` alone | 104 passed |
| Python, full suite (includes the 8 new tests) | **695 passed, 0 failed** |
| `tsc --noEmit`, both backend TypeScript configs | No errors |

Two problems came up while testing, both fixed:

* Reviewing the env template showed that an empty `DYNAMIC_AGENTS_MAX_COST_USD=` would have capped delegation at USD 0.
  A blank value now means the default, with tests.
* On a used database, 8 new tests failed because another spec had left an `anthropic` catch-all pricing row, which
  correctly enlarges the hold. The new spec now has its own pricing collection, and one test covers the catch-all case.

The full suite was run with `--forceExit`. In two earlier runs without it, Jest didn't exit. The first had printed an
all-pass summary. The second, a subset, was stopped after 10 minutes with its output not captured. The two budget specs
exit cleanly on their own. Which spec leaves the process open wasn't investigated.

Test runs used throwaway local databases, with SMTP settings blank and live-test variables unset. The live-AI and
live-email specs are therefore skipped. The Python run had no stored Anthropic key to call with, and its Groq and
search keys were blank. Frontend tests weren't run because no frontend file changed in this phase.

## 7. Deployment notes

* **Deploy `backend` and `python-agent` together.** With only one updated, normal chat billing still works, but
  `reserve-execution` is refused and turns are answered without delegating.
* No new setting is required. If you set `INTERNAL_EXECUTION_SECRET`, or any `ANTHROPIC_*_COST_PER_MTOK` or
  `DYNAMIC_AGENTS_MAX_COST_USD` value, give **both** services the same value. A mismatched secret or rate stops
  delegation. A lower backend maximum shrinks its budget.
* Refused calls are logged by `InternalExecutionGuard`. A turn that falls back logs
  `Dynamic delegation failed while reserving its budget`.
* Any private automation that called `reserve`, `settle` or `release` with a user or API token now gets 403. None
  exists in this repository.

## 8. Remaining risks

1. **`JWT_SECRET` is still the root of trust.** Anyone holding it can mint a service token for `reserve`, `settle` and
   `release`. They can also derive the execution key unless `INTERNAL_EXECUTION_SECRET` is set. Setting it protects
   `reserve-execution` only.
2. The ordinary service token lasts 5 minutes and isn't bound to a request. Binding was added only to
   `reserve-execution`.
3. **A process crash can still strand a hold:** between holding credits and writing the reservation (`reserve` and
   `reserve-execution`), or between marking a reservation released and freeing its credits. No row then tells the sweep
   what to free. A periodic check of each wallet's `reservedCredits` against its pending and settling reservations
   would find these. This predates this phase.
4. If a write fails and the reservation can't be read back either, the extra stays held and a `CRITICAL` line is logged
   for manual checking. This avoids freeing it twice.
5. Unchanged earlier behaviour: a turn that outlives its reservation and is swept settles at 0, and a reservation stuck
   at `settling` needs manual repair.
6. The rate table exists in two places. Tests cover the listed models, and the runtime check stops delegation on any
   difference, so a mismatch disables delegation instead of mis-sizing a hold.
7. Not verified: a deployed environment or real model calls.
8. Phase 3 risks 2 to 4 and the other open items from earlier phases are outside this fix.

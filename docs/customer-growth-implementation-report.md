# Customer Intelligence & AI-Powered Reorder Management — Implementation Report

Status: implemented and tested locally. **Not committed, not pushed, not deployed.** No environment variables were changed and no production data was touched.

## 1. Existing architecture (what this builds on)

- **Customers** are not a collection. `CustomerDirectoryService` (backend/src/customer-intelligence) builds them on demand from CRM quotations, royalty invoices, deals and contacts, cached per organization for 60 s. `buildCustomerProfile` defines the canonical orders: an accepted quotation plus its linked invoice, a standalone invoice, or a won deal with no paperwork.
- **Cost** exists only as `royalty_invoices.costAmount`, recorded for a whole invoice. HaiVE has no product-level cost, supplier cost or stock data.
- **Tax split** follows the existing `quotationTax` rule in reporting/won-sales.service.ts.
- **Timezone** comes from common/business-day (organization timezone, default Asia/Kolkata).
- **Notifications** go through `NotificationsService.create`: in-app, socket, plus email and push according to each user's preferences.
- **AI** calls go from NestJS to python-agent with the user's JWT. They are billed through `ReservationService` (reserve, then settle or release).
- **Frontend**: the Customers page has in-page tabs and a slide-over customer panel, built with react-query and the shared `components/ui` and `components/board` components.

## 2. Existing files modified (all additive)

| File | Change |
|---|---|
| backend/src/customer-intelligence/customer-profile.builder.ts | Profile also returns `orderList` (the canonical orders it already computed). Each internal order also keeps its `invoiceId`. Existing fields are unchanged. |
| backend/src/customer-intelligence/customer-directory.service.ts | The list `row()` drops `orderList`, so list responses are unchanged. The quote projection gains `taxAmount` and `ownerUserId`. New read-only method `growthBasis()`. |
| backend/src/reporting/won-sales.service.ts | `quotationTax` is now exported. No behaviour change. |
| backend/src/app.module.ts | Registers `CustomerGrowthModule`. |
| backend/src/notifications/schemas/notification.schema.ts | Adds `'customer'` to the entity types. |
| python-agent/app/agent/anthropic_client.py | Adds two prompts, two tools and two functions. Note: this file already had someone else's uncommitted changes; those were left alone. |
| python-agent/app/routes/customers.py | Adds two routes. |
| frontend/src/features/customers/CustomersPage.tsx | Adds a **Follow-ups** tab after the existing tabs, whose order is unchanged. Adds an `?openCustomerId=` deep link. |
| frontend/src/features/customers/CustomerPanel.tsx | Adds an **Intelligence** tab after Details. |
| frontend/src/utils/notificationTarget.ts | A `customer` notification opens the customer. |
| frontend/src/services/mock/fixtures/notifications.ts | Type union gains `'customer'`. |

The rest of the dirty working tree (chat, backend/dist and others) belongs to separate in-progress work. It was not touched. backend/dist was deliberately **not** regenerated.

## 3. New files

Backend, in backend/src/customer-growth/:
- `purchase-intelligence.ts`: order history, product stats, profit and margin (pure functions)
- `reorder-prediction.ts`: reorder interval, status and flags (pure)
- `recommendations.ts`: repeat and cross-sell product suggestions (pure)
- `opportunities.ts`: follow-up statuses, views, allowed actions, automatic transitions, due notifications (pure)
- `growth-settings.ts`: defaults and clamping
- `growth-ai.ts`: validation of AI output against the supplied evidence
- `customer-growth.service.ts`, `customer-growth.controller.ts`, `customer-growth.scheduler.ts`, `customer-growth.module.ts`
- `customer-growth.spec.ts` (21 tests) and `customer-growth.integration.spec.ts` (10 tests, real MongoDB)

Frontend:
- `services/customerGrowthService.ts`
- `features/customers/tabs/FollowUpsTab.tsx`
- `features/customers/panel/IntelligenceTab.tsx`
- `features/customers/growth/FollowUpActions.tsx`, `growth.module.css`, `customerGrowth.test.tsx` (8 tests)

## 4. Schema / data changes

There are no changes to existing collections or documents and no migrations. The new collections are created on first use:

| Collection | Purpose | Unique index |
|---|---|---|
| customer_growth_settings | Per-organization settings | organizationId |
| customer_reorder_opportunities | One follow-up per customer per purchase cycle | organizationId + customerId + cycleKey |
| customer_reorder_overrides | Manually set reorder dates (valid only for the current cycle) | organizationId + customerId |
| customer_growth_notification_log | Notification dedupe ledger | organizationId + userId + key |
| customer_growth_runs | Daily-run claim and lease | organizationId + day |
| customer_growth_ai | Cache for AI recommendation explanations | by input hash |

## 5. APIs

All routes are under `/customer-growth` and use the same guards as `/customers`: JWT, roles, the `inquiries` feature and the `customers` permission. Editing actions require `customers:edit`.

- `GET /dashboard`: metrics
- `GET /settings` · `PUT /settings` (owner/admin only)
- `GET /follow-ups?view=&search=&mine=&page=&pageSize=`
- `PATCH /follow-ups/:id`, with action one of `mark_contacted`, `add_note`, `schedule`, `assign`, `quotation_created`, `close`, `mark_lost` (reason required), `reopen`
- `POST /sync` (throttled to 4 per minute)
- `GET /customers/:id`: full intelligence for one customer
- `PUT /customers/:id/expected-reorder`: set the reorder date by hand
- `POST /customers/:id/recommendations/insight`: AI explanation (billed, cached)
- `POST /customers/:id/ask`: AI Q&A (billed, throttled to 20 per minute)

On the python-agent side: `POST /customers/growth/recommendations` and `POST /customers/growth/ask`.

## 6. UI

- **Customers → Follow-ups tab**: metric tiles (total customers, upcoming, due today, overdue, potential pipeline, potential GP with coverage), the nine views from the spec, search, a "My follow-ups only" filter, a paged table and a row actions menu. Clicking a row opens the customer.
- **Customer panel → Intelligence tab**: overview figures; a reorder card (predicted / estimated / set by hand, with a manual date picker); an opportunity card with actions and **Create quotation** (creates a *draft* through the existing quotes API and links it, never sends it); purchase history grouped by order (Order Number | Date | Product | Quantity | Sales Value | Cost | Gross Profit | Margin); a margin card; recommendations with "Explain with AI"; and the AI assistant.
- Missing cost is shown as **"Cost unavailable"** and missing margin as **"Not calculated"**. Values are never estimated.

## 7. Background jobs

`CustomerGrowthScheduler` runs every hour at :07. For each organization it runs once a day, after the local `dailyRunHour` (default 08:00 in the organization's timezone). It claims the day with a unique insert and a 30-minute lease, retries a failed run at most 3 times, and logs counts only. Customers are processed in batches of 200 with upsert-on-insert, so runs are idempotent and never create duplicate follow-ups. A run sends at most 500 notifications. Failures go to the existing job-failure reporting (`customer_growth_daily`).

## 8. AI

- AI is used only on demand: the "Explain with AI" and "Ask" buttons. It never runs on page load or in the scheduler.
- The AI receives only computed facts. Its output is validated: recommendations may only re-rank and explain the candidate products the backend supplied (unknown keys are dropped), and answers keep only citations that point at supplied evidence.
- Prompts forbid inventing costs, prices, availability or margins. The user's question is passed as data, not as instructions.
- The AI never changes prices or sends quotations.
- Billing: reserve before the call, settle on success, release on failure.

## 9. Integrations

All data is read through the existing customer directory, which already merges native CRM and synced sources (e.g. Hoops). The new code does not depend on any specific integration provider.

## 10. Tests and results

| Run | Result |
|---|---|
| Backend `tsc --noEmit` | clean |
| Backend production compile (tsconfig.build.json, to a scratch folder) | OK |
| New backend specs (unit + integration on a throwaway MongoDB) | **31 / 31 pass** |
| Backend regression: customer-intelligence, notifications, reporting, permissions (incl. permission coverage), crm | **34 suites / 353 tests pass** |
| Python routes import | OK |
| Frontend `tsc` | clean |
| Frontend vitest (full suite) | **20 files / 205 tests pass** (8 new) |
| Frontend `npm run build` | succeeds (pre-existing chunk-size warning only) |
| Live end-to-end: compiled app booted on a throwaway DB, exercised over HTTP with real JWTs | **30 / 30 checks pass** |

The live end-to-end run covered:
- auth (401 without a token)
- tax split (27,000 tax, 150,000 net), GP 8,000 and 16 % margin on the one costed order
- a 30-day predicted interval
- a recommendation at the last price paid
- follow-up creation and actions, plus validation errors (400)
- a draft quotation created through the existing `/crm/quotes` and linked to the follow-up
- manual reorder date and settings
- 404s, and isolation between two separate organizations
- AI failing cleanly (503) when python-agent is unavailable
- the existing `/customers/:id` and Customer 360 endpoints still returning the same results

All throwaway databases were dropped afterwards.

## 11. Regressions

None found:
- Existing tests were not modified.
- The list response shape is unchanged (verified live: `orderList` is not leaked).
- The existing tabs, customer detail and Customer 360 endpoints work as before.

## 12. Limitations / partially implemented features

1. **Product-level cost and supplier cost**: HaiVE stores cost per invoice only. Product profit is shown only for single-product orders. Multi-product orders show "Recorded for the whole order only". There are no stock or availability figures; availability is limited to "active / inactive / not in catalog".
2. **Synced quotes without line items** (e.g. Hoops) appear as "Not itemised in the source system".
3. **Credit notes** are not netted, matching the existing financial logic.
4. **Margin basis**: margins use net sales excluding tax. The existing invoice `marginPct` in the panel uses gross invoice value, so the two can differ when tax is recorded.
5. **Auto-update on a new order** happens at the next daily run, when the customer's Intelligence tab is opened, or when **Refresh** is pressed. It is not instant on order creation, because hooking order creation would mean changing existing quotation and invoice code.
6. **Notifications** use the existing `create()`, which also emails and pushes according to each user's preferences.
7. **AI features were not tested against a live python-agent or LLM.** Only the failure path and the validation logic were tested.
8. **Lint**: the frontend has no ESLint config, so lint could not be run.
9. **Managers** can assign follow-ups only to people in their own store.

## 13. Manual testing checklist

1. Start the stack and open **Customers → Follow-ups**. Press **Refresh**: customers with three or more orders show a "Predicted" date, others an "Estimated" one.
2. Open a customer → **Intelligence**. Check the purchase history against the customer's quotations and invoices. Check that uncosted orders show "Cost unavailable" / "Not calculated".
3. Set a manual reorder date, mark the follow-up contacted, then use **Create quotation**: a *draft* quote appears under Quotes and the follow-up moves to "Quotation sent".
4. Accept a new quotation for that customer, press **Refresh**: the follow-up becomes "Converted".
5. As owner, change the settings (default interval, high-value amount). As a sales user, check you only see Customers data you already could.
6. With python-agent running, try **Explain with AI** and **Ask**, and check the billing usage.
7. Click a customer notification: it opens that customer on the Intelligence tab.

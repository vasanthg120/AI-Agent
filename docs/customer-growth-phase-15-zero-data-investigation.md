# Customer Growth – Phase 15: Zero Customer Data Investigation

Date: 2026-12-03 · Database: local `agent` (read-only queries; no record was inserted, changed or deleted)

## Summary

There are **two separate causes**. Neither is a frontend problem.

| Business | Why the dashboard is zero | Kind |
|---|---|---|
| **Fully Promoted Tnager** (sub-account) | The business has **no customer or order records at all**. Its only CRM (Pantheras) is `disconnected` and has never synced. | Data / configuration, not code |
| Fully Promoted, SurryHills, sydcbdnorth (sub-accounts with data) | Customers and orders load, but **every historical order is dated on the day of the CRM import** (19–24 Nov 2026). Every next reorder therefore falls in Feb 2027 ("scheduled"), and **no follow-up is raised**. | **Implementation bug**, fixed (see §9) |

Organisation isolation is correct throughout. Every query is filtered by the caller's `organizationId`, which is the sub-account's own id after a business switch. Nothing needs a tenant filter removed.

## 1. Exact root cause

**A. Tnager has nothing to show.** Totals: `crm_contacts` 0, `crm_quotes` 0, `crm_deals` 0, `royalty_invoices` 0, `square_payment_transactions` 0. Its data sources:

| Source | Status | Last sync |
|---|---|---|
| HaiVE workspace (native) | active | never (nothing entered in HaiVE) |
| Pantheras CRM (prospectconnect) | **disconnected** | **never** |

It has no Hoops connection and no Square credentials (`integration_credentials`: none). The existing Customers page shows 0 customers for this business too.

**B. Wrong order dates for CRM-imported history (the bug).**

1. When the CRM sync imports an already-approved quotation, it auto-drafts an invoice with `invoiceDate: now` and `createdBy: 'system:crm-sync'` (`python-agent/app/integrations/crm_mongo_sync.py`, `_draft_invoice_for_approved_quote`).
2. The customer profile builder dates an order by its invoice ahead of its quotation: `date: invoice?.date ?? q.date` (`backend/src/customer-intelligence/customer-profile.builder.ts`, order construction).
3. As a result, a year of Hoops history (quote `createdAt` correctly stored from Hoops, spread from Sep 2025 to Nov 2026) reads as "everyone bought this week".
4. `predictReorder` then gives `lastPurchase + 90 days` = Feb 2027, i.e. status `scheduled`. `syncCustomers` raises a follow-up only for `overdue` / `due_today` / `upcoming`, so it creates **0**.

## 2. API responses

The browser network requests could not be captured during this investigation: there was no browser session or user token available. Instead, the exact service code behind `GET /customer-growth/dashboard` and `GET /customer-growth/follow-ups` (`CustomerDirectoryService.growthBasis` → `buildPurchaseIntelligence` → `predictReorder`) was run read-only against the real database for each business.

The dashboard figures follow directly from this:
- `totalCustomers` is the number of non-archived directory customers.
- Every other figure counts `customer_reorder_opportunities`, which held **0 documents for every organisation**.

| Endpoint | What it reads | Tnager result |
|---|---|---|
| `GET /customer-growth/dashboard` | directory customers + `customer_reorder_opportunities` | `totalCustomers: 0`, all counts 0, `potentialGrossProfit: null` ("Not calculated") |
| `GET /customer-growth/follow-ups` | `customer_reorder_opportunities` | `total: 0, items: []` |
| `POST /customer-growth/sync` (the **Refresh** button) | recalculates reorders for every customer and upserts opportunities (no notifications) | `{customers: 0, created: 0, …}` |

The Refresh button **does recalculate** reorders and follow-ups (`syncNow` → `analysis(fresh)` → `syncCustomers`). It is not just a reload. It does not re-import data from the CRM.

The frontend shows the API values unchanged. Query caches are cleared on a business switch (`authStore` → `queryClient.clear()`).

## 3. Database record counts (selected businesses)

| Business | Parent | Contacts | Quotes | Deals | Invoices | Square txns | Directory customers | Customers with orders | Opportunities |
|---|---|---|---|---|---|---|---|---|---|
| Fully promoted Shol (Main Account) | – | 284 | 0 | 289 | 0 | 0 | 251 | 0 | 0 |
| **Fully Promoted Tnager** | Main | **0** | **0** | **0** | **0** | **0** | **0** | **0** | 0 |
| Fully Promoted | Main | 755 | 377 | 377 | 225 | 109 | 686 | 132 | 0 |
| SurryHills | Main | 7,485 | 970 | 970 | 686 | 1,379 | 6,797 | 447 | 0 |
| sydcbdnorth | Main | 1,283 | 485 | 482 | 287 | 276 | 1,208 | 185 | 0 |

Other Customer Growth collections: `customer_growth_settings` 0 (defaults apply), `customer_reorder_overrides` 0, `customer_growth_runs` one per organisation.

## 4. Business and organisation IDs (redacted)

| Business | Organisation id |
|---|---|
| Fully promoted Shol (Main Account) | `6ae0…930b` |
| Fully Promoted Tnager | `6b0d…db57` (parent `6ae0…930b`) |
| Fully Promoted | `6afe…d2cf` |
| SurryHills | `6afe…f511` |
| sydcbdnorth | `6aff…978b` |

All customer records are stored with `organizationId` as a string matching their own business. No ObjectId-typed or cross-business records were found.

## 5. Historical order availability

| Check | Result |
|---|---|
| Customer ↔ order linking | Works: orders join customers through quote `clientDetails` (email/phone/company) and the quote ↔ invoice ↔ deal links. |
| Hoops customer mapping | Works: the field mapping includes `createdAt → createdAt`, and quotes keep Hoops' real creation dates. |
| Square | Stored per business (109 / 1,379 / 276 transactions). Used for payment reconciliation, not as orders. |
| Order dates | **Wrong for CRM-imported orders**: `invoiceDate` is the import time (2026-11 only). |
| Cancelled / rejected | Excluded: voided invoices are filtered out (`voidStatus ≠ true`), and rejected quotations are never orders. |
| Completed orders | Included: approved quotations and their invoices, plus won deals without paperwork. |
| Amounts | Available. |
| Line items / quantities / costs | Hoops orders arrive **without line items or cost**: "not itemised", and margin is "Not calculated". This is why Potential gross profit shows "Not calculated" even when there is a pipeline. |
| Main Account (Shol, Gorilla Dash) | 251 customers but **0 orders**: no quotations or invoices, and none of its deals is recorded as won. This is outside this fix. |

## 6. Reorder job execution status

| Check | Result |
|---|---|
| Scheduler | Registered: `CustomerGrowthScheduler.tick` runs at `7 * * * *` (every hour at :07). Each business runs once per local day from `dailyRunHour` (default 08:00). |
| Last run | 2026-12-03, ≈09:37 UTC, status `done`, for every organisation. |
| Customers examined | Tnager 0 · Fully Promoted 684 · SurryHills 6,797 · sydcbdnorth 1,206 |
| Follow-ups created | **0 everywhere**. Reorder status counts per business (before the fix): |

| Business | no_purchases | scheduled | overdue / due today / upcoming |
|---|---|---|---|
| Fully Promoted | 554 | 132 | 0 |
| SurryHills | 6,350 | 447 | 0 |
| sydcbdnorth | 1,023 | 185 | 0 |

Records are skipped for one of two reasons:
- `no_purchases`: contacts that never ordered (expected).
- `scheduled`: every customer who did order, because of the wrong dates.

## 7. Missing data mappings

1. **Order date for CRM-imported orders**: the auto-drafted invoice's import time replaces the quotation's real date. This is the bug, fixed below.
2. Hoops `acceptedAt` (when the customer approved) is in the raw quote payload but is not mapped or stored. The quotation's `createdAt` is used as the closest stored date. Mapping `acceptedAt` in the sync would make the dates more precise. This is an optional follow-up.
3. Hoops line items and costs are not imported, so there is no margin, gross profit or product-level reorder data. This is optional and separate.
4. Tnager: no CRM connected.

## 8. Why the dashboard displays zero

- **Tnager:** the business has no customers, so every figure is genuinely 0.
- **Businesses with data** (e.g. SurryHills): "Total customers" is non-zero, but every other figure was 0. No customer could be due for a reorder because every order looked two weeks old.

## 9. Files changed

| File | Change |
|---|---|
| `backend/src/customer-intelligence/customer-directory.service.ts` | New `datedForGrowth()`, used only by `growthBasis()` (Customer Growth's input). If an order's invoice was drafted by the CRM sync (`createdBy: 'system:crm-sync'`), the order takes its quotation's own date. HaiVE-made invoices keep their date, and nothing changes when the quotation has no date. Also projects `createdBy` on `royalty_invoices`. |
| `backend/src/customer-intelligence/growth-order-dates.spec.ts` | New unit tests (5). |

Not changed:
- The Customers page's own orders, invoices and "last order" figures.
- Any record in the database.
- The sync.
- Tenant filters.
- The frontend.

## 10. Safest fix and what happens next

**Applied (code):** the `datedForGrowth()` change above. It runs read-time only and is scoped to Customer Growth.

The same read-only probe after the fix gives these reorder statuses:

| Business | overdue | due today | upcoming | → follow-ups to be raised |
|---|---|---|---|---|
| Fully Promoted | 89 | 3 | 2 | **94** |
| SurryHills | 344 | 1 | 21 | **366** |
| sydcbdnorth | 112 | 5 | 7 | **124** |
| Tnager | – | – | – | 0 (no data) |

Tests: 22 suites / 293 tests in `customer-intelligence`, `customer-growth` and `reporting` pass (run on a throwaway database, dropped afterwards).

**To see the result:**

1. Restart the backend so the change loads.
2. Click **Refresh** on the Follow-ups tab of a business with data. This builds the opportunities now **without sending notifications**.

Otherwise the next daily run builds them.

**Decision needed before the next daily run (08:00 local).** The daily run sends notifications. With hundreds of newly overdue customers, it will send up to the per-run cap of **500 notifications per business**, to the assigned salesperson or, when nobody is assigned, to owners and admins. If that is not wanted, switch **Notifications** off in Customer Growth settings for those businesses first.

**Tnager (operational, no code change):** connect and sync its CRM (Settings → Integrations: reconnect Pantheras, or connect Hoops/Square for this sub-account). Its dashboard fills after the first sync and a Refresh. Do not copy another business's data into it.

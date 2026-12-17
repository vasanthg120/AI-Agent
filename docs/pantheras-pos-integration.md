# Pantheras POS integration

Integrations → Payments → **Pantheras POS**. An owner or admin enters the POS API address
(`https://pos.pantheras.io/api/v1`) and an API key. A read-only key is enough; HaiVE never writes to the POS.
Not to be confused with Pantheras **CRM** (`pantheras`): the POS is a separate provider, `pantheras_pos`.

Code: `backend/src/pantheras-pos/`, `frontend/src/features/integrations/PantherasPosCard.tsx`.

## What it does

| Step | Behaviour |
|---|---|
| Connect | Checks the key against the API root and one read of `/quotations`, then stores it encrypted |
| Sync | Everything on connect and on "Sync now"; every 30 minutes, what changed since the last good run (6-hour overlap) |
| Customers page | Payments match a customer by email or phone, and a quote by exact quotation number, never by amount |
| AI agent | `integration_capabilities` / `integration_execute` can list and open POS quotations live (GET only) |
| Disconnect | Deletes the key and the agent's access; synced payments stay as history |

## What the POS API offers (checked 2026-12-17)

- `Authorization: Bearer <key>` (or `X-API-Key`); 120 requests a minute; HTTP 429 is retried.
- Only `GET /quotations` and `GET /quotations/{id}` are available. `sales`, `orders`, `customers`, `products`,
  `inventory` and `reports` answer **501, planned**. There are no webhooks.
- `/quotations` honours `page`, `limit` (max 100), `number`, `createdFrom`, `createdTo`, `updatedSince` and `sort`.
  Any other parameter, such as `status=paid`, is **ignored without an error** and returns every quotation.

## Consequences

- The POS states a total received per quotation, not separate transactions. HaiVE keeps one payment row per quotation
  with money received and rewrites it from the POS each time. `pending` and `failed` quotations are not payments.
- Counter sales without a quotation do not appear until the POS releases `sales` or `orders`.
- A part payment has no `paidAt`, so it is dated by the quotation's last change.
- The API does not describe refunds. If the paid amount returns to 0, the payment is marked `cancelled` and stops counting.

## Adding `sales` / `orders` later

Write them to `pantheras_pos_payments` through `PantherasPosSyncService`, and add the endpoints to
`POS_AGENT_RESOURCES`. Check first whether a sale raised from a quotation carries its number; if it does, the sale must
replace that quotation's payment row, or the same money is counted twice.

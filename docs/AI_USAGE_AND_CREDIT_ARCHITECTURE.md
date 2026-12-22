# AI usage and credit architecture

How an AI operation is paid for, as of 2026-12-18. The code is the reference: [reservation.service.ts](../backend/src/billing/reservation.service.ts).

## The rule

An AI operation holds credits before any model is called. It is charged once, for what its model calls really used, and the hold is given back if it fails.

- **No credits:** no call. The caller receives HTTP 402 and the screen says why.
- **No double charge:**
  - A settled reservation settles again as a no-op and returns the earlier charge.
  - A released one settles as zero.
  - Every model call is recorded under the operation's `requestId`, so a retry with the same id cannot add a second charge.
- **No invented usage:** the charge comes from the provider usage recorded for the `requestId`. If none was recorded, nothing is added.

## The pieces

| Piece | What it does |
|---|---|
| `ReservationService.reserve(tenantKey, userId, requestId, label)` | Holds an estimate against the wallet. Refuses when the balance is too low. |
| `ReservationService.touch(requestId)` | Extends a long operation's hold (a live call, a long sync) so the sweep does not release it while it is still running. |
| `ReservationService.settle(requestId)` | Charges what the operation's model calls recorded, and gives the rest of the hold back. Idempotent. |
| `ReservationService.release(requestId)` | Gives the hold back after a failure. |
| `ReservationService.metered(org, user, label, op)` | Reserve, run, settle (or release on error) in one call. **Use this for any new AI operation.** |
| python-agent | Records each model call's real token usage and provider under the `requestId` the backend passed. It never charges by itself. |

## Coverage (audit of 2026-12)

Every place the backend calls the AI service was checked.

| Operation | Metering |
|---|---|
| Chat, specialists, dynamic agents | Held per request; dynamic agents also have execution budgets |
| Email reading, drafts, follow-ups | Held per operation |
| Finance file reading | `metered`, under its own request id ("reading a file" tests) |
| Finance AI summary | Held; a forced regeneration is rate-limited (5 per minute) |
| Vendor Profitability AI compare, BI follow-up summary | Held (`BillingModule`) |
| Call Copilot: live analysis, summary, review | Held and settled once per call. The review after the call has its own hold (`call review <id>`). Charged **only when `CALL_COPILOT_USAGE_METERING=true`** (see below). |
| Background findings (Command Center) | No AI call: detectors only count records |
| Business profile and knowledge indexing (embeddings) | **Not charged.** Local embedding model, no provider cost per call. |
| Voice: speech-to-text and text-to-speech | **Not charged.** python-agent records `service_usage`, but nothing settles it against the wallet. |

## Decisions needed

1. **`CALL_COPILOT_USAGE_METERING`.** This setting existed before this work and is off by default. While it is off, call analysis costs HaiVE money and the customer nothing. Turning it on charges calls like every other AI operation; the tests cover both settings.
2. **Voice.** Either charge from the recorded `service_usage` (this needs a per-second or per-character price in the pricing table) or leave voice free and say so in the plan description.
3. **Embeddings.** Recommend leaving these uncharged while they use the local model. If a paid embedding provider is introduced, they must go through `metered`.

## Adding a new AI operation

```ts
return this.reservations.metered(organizationId, userId, 'what it is, for the usage log', async (requestId) => {
  // pass requestId to python-agent; every model call it makes is recorded under it
  return this.callTheAiService({ ...input, requestId });
});
```

Never call the AI service without a `requestId` that has a hold, and never settle twice for the same work.

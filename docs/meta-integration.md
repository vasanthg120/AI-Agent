# Meta Business Integrations

Super Admin configures Meta once (Admin → Settings → **Meta Business Integrations**). Each customer then connects their
own Meta business account from Settings → Integrations → **Meta Business**. Code: `backend/src/meta/`,
`frontend/src/features/admin-haive/MetaBusinessTab.tsx`, `frontend/src/features/integrations/MetaIntegrationsSection.tsx`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `PUBLIC_API_BASE_URL` | yes (already used by Zoho/Calling) | Public https base of the backend. Default OAuth redirect = `<base>/meta/callback`, default webhook = `<base>/meta/webhooks`. |
| `META_INTEGRATION_ENABLED` | no (default on) | Set to `false` to hide every Meta service from customers (rollout switch). |
| `ENCRYPTION_KEY` | yes in production (already used) | Encrypts the App Secret, verify tokens and every customer token (AES-256-GCM, `EncryptionService`). Safe to introduce on a live system: anything encrypted earlier under the `JWT_SECRET`-derived key stays readable (decrypt tries the primary key, then the JWT-derived key, then `ENCRYPTION_KEY_PREVIOUS`). Keep `JWT_SECRET` unchanged. Nothing is re-encrypted automatically. |
| `ENCRYPTION_KEY_PREVIOUS` | no | Comma-separated retired keys, decrypt-only. Put the old `ENCRYPTION_KEY` here when rotating. |
| `WHATSAPP_LEGACY_GLOBAL_CREDENTIALS` (python-agent) | no | `true` re-enables the old single global `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` for the AI agent when an organization has no Meta connection. Off by default because one account would be shared by every organization. |

No Meta App ID, secret, token or ID is read from the environment or source code; all of it lives in MongoDB.

## Admin setup (per product)

1. Admin → Settings → Meta Business Integrations → **Configure** on a product.
2. Enter App Name, App ID, App Secret, Graph API version, permissions. WhatsApp also needs the **Embedded Signup
   configuration ID**; products with webhooks (WhatsApp, Pages, Messenger, Instagram, Lead Ads) need a verify token
   (use *Save and generate* — it is shown once).
3. **Verify App ID & Secret with Meta** (calls Meta's client-credentials grant).
4. Record each permission's App Review state, then switch the product **on**. Enabling is refused while anything required is missing.

Products in the same `appGroup` (every product except Threads) share one Meta app: enter App ID, App Secret, redirect/webhook URLs and the
verify token once, on any Facebook-group product, and the others inherit them (the modal says which fields are inherited; a value typed on a
product overrides the shared one for that product). Permissions, graph version, environment, the enable switch and the WhatsApp Embedded Signup
configuration id stay per product. A product with no row yet can be enabled straight away once the shared app is complete.

Threads uses its own Meta app (a separate App ID/Secret from the Facebook one) and its own permissions.

## Meta Developer Dashboard

* **Facebook Login / Facebook Login for Business** → Valid OAuth Redirect URIs: the *OAuth Redirect URI* shown in the admin modal (default `<PUBLIC_API_BASE_URL>/meta/callback`).
* **WhatsApp** → Embedded Signup (v4 — chosen by the Login for Business configuration, not by a request parameter): create a Login configuration with the WhatsApp Embedded Signup products and paste its ID. Add the Haive app domain under *Facebook Login for Business → Settings → Allowed domains for the JavaScript SDK*, and enable *Login with the JavaScript SDK*. Subscribe the app to the `account_update` webhook field as well as `messages`. Webhooks → WhatsApp Business Account → callback URL `<PUBLIC_API_BASE_URL>/meta/webhooks` + the verify token, subscribe `messages`.
* **Page / Instagram** webhooks → same callback URL and verify token; objects `page` and `instagram`. Fields are subscribed per customer asset automatically on selection.
* **Threads** → Threads use case → redirect URI as above.
* App Secret is the HMAC key for `X-Hub-Signature-256`; all apps' secrets saved in Haive are accepted for signature checks.

## API surface

Admin (Super Admin only — `AdminJwtAuthGuard` + `SuperAdminGuard`): `GET meta/admin/products`, `GET meta/admin/dashboard`,
`GET|PUT meta/admin/products/:product`, `POST meta/admin/products/:product/enabled`, `POST meta/admin/products/:product/verify`.

Customer (`integrations` module permission; organization taken from the session): `GET meta/connections`,
`GET meta/connect/:product`, `GET|POST meta/connections/:product/assets`, `POST meta/connections/:product/disconnect`,
`POST meta/whatsapp/send`.

Public: `GET meta/callback` (single-use state authenticates it), `GET|POST meta/webhooks`, `POST meta/deauthorize`,
`POST meta/data-deletion`, `GET meta/data-deletion/status?code=`.

**Public URLs.** The backend has no global prefix; in production Nginx serves it under `/api/` and strips that prefix, so
the URL Meta calls is `<PUBLIC_API_BASE_URL>/meta/...` where `PUBLIC_API_BASE_URL` already ends in `/api`. Locally the
backend answers directly: `http://localhost:3000/meta/...` (`PUBLIC_API_BASE_URL=http://localhost:3000`). Plain `http` is
accepted only for localhost and only when `NODE_ENV` is not `production`. `NODE_ENV` must be defined once per env file
(dotenv keeps the *last* duplicate).

After the OAuth callback the browser is redirected to `${APP_URL}/settings/integrations?meta=connected|denied|error`
(`APP_URL`, else the first valid `CORS_ORIGIN` entry — never the raw comma-separated list).

## Meta Dashboard values (copy from Admin → Settings → Meta Business Integrations → Configure)

| Meta setting | Value |
|---|---|
| Facebook Login → Valid OAuth Redirect URIs | `<PUBLIC_API_BASE_URL>/meta/callback` (or the override saved in the modal) |
| Facebook Login → Deauthorize Callback URL | `<PUBLIC_API_BASE_URL>/meta/deauthorize` |
| App settings → Data Deletion Request URL | `<PUBLIC_API_BASE_URL>/meta/data-deletion` |
| Webhooks → Callback URL / Verify token | `<PUBLIC_API_BASE_URL>/meta/webhooks` + the token shown once by *Save and generate* |

The modal shows each of these as copyable text, lists anything still missing, and never shows the App Secret or verify token again after saving.

## WhatsApp Embedded Signup

The customer's **Connect** button on the WhatsApp card does not redirect. The SPA (`frontend/src/services/whatsappSignup.ts`):

1. `GET meta/whatsapp/signup/config` → `{appId, configurationId, graphApiVersion, state}` (all public; `state` is single-use, 10 minutes, bound to the user and organization; the App Secret never leaves the server).
2. Loads `https://connect.facebook.net/en_US/sdk.js`, `FB.init({appId, version, xfbml, autoLogAppEvents})`, then `FB.login(cb, {config_id, response_type:'code', override_default_response_type:true, extras:{setup:{}}})`.
3. Listens for Meta's `message` event (`type: 'WA_EMBEDDED_SIGNUP'`; origin must be exactly `facebook.com` or a subdomain over https) to get `waba_id`, `phone_number_id`, `business_id` and the `FINISH` / `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` / `CANCEL` / `ERROR` outcome; the exchangeable code comes from the `FB.login` callback.
4. `POST meta/whatsapp/signup/complete {state, code, wabaId?, phoneNumberId?, businessId?, flowType?}`. The server: consumes the state (must match user, organization, product and flow), exchanges the code **server-side without `redirect_uri`**, validates the token with `debug_token`, **requires every id the browser reported to be covered by that token** (otherwise 400), discovers the WABA and numbers, stores the encrypted business token, registers the number (`POST /{phone}/register` with a generated 6-digit PIN kept encrypted; skipped for a coexistence number), subscribes the WABA (`POST /{waba}/subscribed_apps`), and selects the number. A registration failure does not undo the connection; it is returned as a warning.

Meta's current docs do not require the old `sessionInfoVersion` override, so it is not sent. The old redirect route (`GET meta/connect/whatsapp` + `/meta/callback`) is kept for backward compatibility but the UI does not use it, and a signup `state` is refused there.

## Messages, leads and the AI agent

Verified webhook events are processed by `MetaEventProcessor` (organization-scoped, idempotent):

* WhatsApp / Messenger / Instagram inbound messages → `meta_messages` (`direction:'in'`, `handoff:'pending'`). Delivery statuses move outbound messages `sent → delivered → read` (never backwards) or `failed` with Meta's error. Echoes are ignored.
* Lead Ads `leadgen` → `meta_leads` (unique per organization + leadgen id), details fetched with the Page token, written to the organization's own Haive workspace contacts (by email/phone, no duplicates, tag `meta-lead`; never a connected CRM's contacts).
* Events nothing handles (feed changes, comments, …) are stored with status `ignored`, never `processed`. A handler error leaves the event `failed`; it is retried by Meta's redelivery and every 5 minutes (max 5 attempts, then `dead`).

Outbound policy: free-form WhatsApp / Messenger / Instagram messages are only sent within 24 hours of the contact's last inbound message (`WHATSAPP_OUTSIDE_WINDOW` / `MESSAGING_WINDOW_CLOSED`); WhatsApp templates are allowed any time.

**AI agent.** `python-agent/app/tools/whatsapp_tool.py` now calls `POST meta/agent/whatsapp/send` with the agent's service token; the backend takes the organization from that token (`MetaAgentController`, `ServiceAuthGuard` — a user session is refused). `GET meta/agent/inbox` returns the organization's pending inbound messages and `POST meta/agent/inbox/handled` acknowledges them. Nothing replies to customers automatically: that is a product/billing decision, not code.

## Per-product API (customer, `integrations` permission; writes need `manage`)

| Product | Endpoints |
|---|---|
| Pages | `GET meta/pages/:id`, `…/feed`, `…/posts/:postId/comments`; `POST meta/pages/posts`, `meta/pages/comments/:id/reply` |
| Messenger | `POST meta/messenger/send` |
| Instagram | `GET meta/instagram/:id`, `…/media`, `…/media/:mediaId/comments`, `…/insights`; `POST meta/instagram/send`, `…/publish`, `…/comments/:id/reply` |
| Threads | `GET meta/threads/:id`, `…/insights`; `POST meta/threads/publish` |
| Ads (read-only) | `GET meta/ads/:account/campaigns\|adsets\|ads`, `…/insights?since&until&level&datePreset` |
| Lead Ads | `GET meta/lead-ads/leads`, `meta/lead-ads/:page/forms`; `POST …/forms/:form/import` |
| Catalog | `GET meta/catalog/:id/products[/:productId]`, `…/sync`, `…/items`; `POST …/sync` (pull-only; never writes to Meta) |
| WhatsApp | `GET meta/whatsapp/numbers`, `…/templates`; `POST …/send` (text, template, media), `…/templates`, `…/numbers/:id/register` |

There is no customer UI for these yet beyond connect / choose accounts / disconnect — they are the API the AI agent and future screens use.

## Background jobs (`MetaJobsService`)

Hourly: mark lapsed tokens `expired`; refresh Threads tokens expiring within 10 days (failure → `needs_reauth`). Every 5 minutes: retry failed webhook events.

## Deauthorization and data deletion

Both callbacks are public `POST`s whose only credential is Meta's `signed_request`
(`base64url(HMAC-SHA256(payload, appSecret)).base64url(payload)`). It is verified against every saved App Secret in constant
time; the payload's `user_id` must be a plain id and `algorithm` must be `HMAC-SHA256`. Anything else → `401 Invalid signed request.`
and nothing changes. The body accepts **only** `signed_request` (other fields, e.g. an `organizationId`, are rejected with 400),
and the organization is never taken from the request: matching connections are found by `metaUserId` **and** the app
configuration whose secret signed the request, and each organization is taken from its own connection row.

**Deauthorize** (`POST /meta/deauthorize`, → `200 {received:true}`): for each matching, not-yet-disconnected connection —
delete its discovered assets, mark its webhook subscriptions `removed`, set `connectionStatus=disconnected` and remove the
stored tokens. No call is made to Meta (the grant is already revoked). The customer sees the service as available to reconnect.
Other organizations, other Meta users and connections made through a different Meta app are untouched.

**Data deletion** (`POST /meta/data-deletion`, → `200 {url, confirmation_code}`) lifecycle:

1. Verify `signed_request` (invalid → 401, nothing recorded). If `PUBLIC_API_BASE_URL` is unset → 503 *before* anything is deleted,
   because Meta needs a status URL.
2. Create a `meta_deletion_requests` row: random 192-bit `confirmationCode`, SHA-256 of the Meta user id (the id itself is not
   stored), `status=processing`.
3. For each connection of that Meta user (any status), scoped to its own organization + product: delete its stored webhook events
   (only those routed to that single organization for its asset ids), its assets, its webhook subscriptions and finally the
   connection row itself (which holds the tokens, names and Meta ids). Nothing else of the organization is touched.
4. `status=completed` with counts (`connections`, `assets`, `subscriptions`, `webhookEvents`) and `completedAt`; an unknown user
   completes with zero counts. If anything throws the row becomes `failed` (the code is still returned to Meta; the failure is
   visible on the status URL and a repeat request from Meta re-runs the deletion, which is idempotent).
5. `GET /meta/data-deletion/status?code=<confirmation_code>` (public, unauthenticated): returns `status`, `requestedAt`,
   `completedAt`, counts and a plain-language message — no organization, user or asset identifiers. Malformed code → 400,
   unknown → 404.
6. Audit-log entries (`meta.connection.deauthorized`, `meta.data.deleted`) carry the organization and product only. Request rows
   expire after one year (TTL index).

Haive's own business records (customers, CRM data, messages already imported elsewhere) are not Meta connection data and are not
deleted by this callback.

## Collections

`meta_app_configs` (unique `productKey`), `meta_organization_connections` (unique `organizationId+productKey`),
`meta_business_assets` (unique `organizationId+productKey+assetType+assetId`; partial unique `productKey+assetType+assetId`
where `selected` — one owning organization per asset), `meta_webhook_subscriptions`, `meta_webhook_events` (unique
`eventKey`, 30-day TTL), `meta_oauth_states` (hashed state, TTL), `meta_deletion_requests` (unique `confirmationCode`, 1-year TTL). All additive; no existing collection is changed.

## Permissions and App Review

Defined once in `backend/src/meta/meta-products.ts`. Scopes that need App Review / Advanced Access before non-tester users
can grant them: all WhatsApp scopes, `pages_read_engagement`, `pages_manage_metadata`, `pages_messaging`,
`pages_read_user_content`, the `instagram_manage_*` / `instagram_content_publish` scopes, `threads_content_publish`,
`threads_manage_insights`, `ads_read`, `business_management`, `leads_retrieval`, `pages_manage_ads`, `catalog_management`.
Business Verification is required for WhatsApp production messaging and for Advanced Access to business-owned data.

## Not covered by this implementation (needs real Meta credentials and approved assets)

* Everything here has been tested against mocks only (unit tests with fake Graph responses). **None of it has run against
  live Meta**: Embedded Signup, OAuth, asset discovery, webhook delivery and every product call still need a real app,
  approved permissions and a real customer asset.
* Threads: Meta does not return granted scopes on the token response, so `grantedScopes` records the requested ones.
* Product features exist as backend APIs only (see the table above); the Instagram insight metrics, Threads metrics and the Ads
  field list follow Meta's docs at the time of writing and must be checked against the live API version in use.
* Catalog sync is a full, idempotent pull — Meta's product edge has no reliable "changed since" filter.
* No automatic AI reply loop: inbound messages are queued for the agent (`handoff: pending`), not answered unattended.
* No customer-facing inbox, lead or catalog screens yet.
* Facebook long-lived user tokens (~60 days) cannot be refreshed; customers reconnect when the card shows *Connection expired*.

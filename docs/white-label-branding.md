# White label & co-branding — implementation report

Settings → **Branding & White Label** lets an organization run Haive AI under its own brand. It has three modes:

- **HaiVE-branded:** HaiVE's look, plus the organization's primary colour and logo.
- **Co-branded:** the organization's identity, credited "with HaiVE".
- **White label:** the organization's product name, logo, favicon and theme throughout, with optional "Powered by HaiVE".

On top of the modes, organizations can set up an industry template, configure their AI, connect custom domains and brand their emails.

Nothing has been deployed. Every change is in the working tree, and none of it is committed.

---

## 1. Architecture assessment (what existed)

| Concern | Already in the repo | How it was used |
|---|---|---|
| Tenant | `Organization`; every org-scoped document carries `organizationId`, taken from the JWT | Every branding collection is keyed by `organizationId`, and no route accepts an organization id from the request |
| AuthZ | `JwtAuthGuard`, `RolesGuard` + `@Roles`, `@Permission(module, action)`, `permission-coverage.spec.ts` | New permission module `branding` (view / edit / manage). The AI configuration reuses `ai_roles` |
| Plans | `billing_entitlements`, plan grants, `EntitlementsService` | Nine new entitlement keys, seeded into the catalog at startup. Plans grant them in Admin → Billing |
| Audit | `audit_logs` + `AuditService` | Named events (`branding.*`, `domain.*`, `industry.*`, `ai_config.*`), plus a partial index for reading them |
| Files | `GridFsService` | Separate bucket `branding_asset_files` |
| Email | `MailService` + `mail/templates.ts`, hardcoded HaiVE | Every template now takes an `EmailBrand`; HaiVE stays the default |
| AI | python-agent `resolve_persona` → system prompt | The organization's context block is appended after the persona prompt |
| Frontend theme | Design tokens in `styles/variables.css`; about 40 hardcoded orange values across CSS modules | Hardcoded values replaced with tokens; the theme engine sets the tokens |

What was missing: branding storage, draft/publish, a theme engine, host-to-tenant resolution, custom domains, email branding, tenant AI configuration and industry templates.

## 2. Final architecture

```
Browser ──(signed out)── GET /v1/branding/public?host=…  → HaiVE default, or the published look of a VERIFIED, entitled custom domain
        ──(signed in)─── GET /v1/branding/effective      → the caller's own organization (from the JWT), plan applied
                          ↓
              BrandingProvider → applyBranding(): CSS variables on <html>, title, favicon, data-brand-mode
              Logo / Sidebar / SidebarNav / AuthLayout read useBranding()

Admin UI (Settings → Branding & White Label)
   draft (PUT /v1/branding/draft, expectedRevision) → publish (expectedRevision) → versions → rollback
   industry (/v1/industry/*) · AI configuration (/v1/ai-configuration) · domains (/v1/branding/domains)

MailService ──EMAIL_BRAND_RESOLVER──► TenantBrandingResolver.emailBrand(orgId)   (falls back to HaiVE on any error)
python-agent ──service token──► GET /v1/ai-configuration/runtime → fenced context block appended to the persona
CORS ──► CustomDomainService.isAllowedOrigin(): only https, verified, entitled custom domains
```

Backend code is in `backend/src/branding/` (a global `BrandingModule`). The frontend is split across:

- `frontend/src/features/branding/`: the provider, theme engine and types.
- `frontend/src/features/settings/tabs/branding/`: the admin page.
- `frontend/src/services/brandingService.ts`.

The plan is applied **when serving**, as well as when publishing. If a plan lapses, the next request falls back to what the plan still allows, and no stored data is lost.

## 3. Database changes

All of these are new collections. No existing document changes shape, so no migration is needed. An organization without a branding document gets HaiVE's defaults.

| Collection | Contents | Indexes |
|---|---|---|
| `organization_brandings` | `draft`, `draftRevision`, `published`, `publishedVersion`, timestamps and users | unique `organizationId` |
| `organization_branding_versions` | an immutable snapshot of each publish or rollback | unique `{organizationId, version}` |
| `branding_assets` (+ GridFS `branding_asset_files`) | image metadata; bytes are in GridFS | `organizationId` |
| `custom_domains` | domain, verification token and status, SSL status, primary flag | unique `{organizationId, domain}`; partial unique `domain` where `verificationStatus: 'verified'` (`domain_verified_unique`) |
| `industry_configurations` | the organization's copy of a template, edited | unique `organizationId` |
| `tenant_ai_configurations` | tone, name, instructions, glossary, model tier, disabled agents, `version` | unique `organizationId` |
| `audit_logs` (existing) | new named actions | new partial index `org_action_recent` |
| `billing_entitlements` (existing) | 9 catalog entries, inserted with `$setOnInsert` (never overwritten) | — |

## 4. APIs

All new routes are URI-versioned (`/v1/...`), so existing unversioned routes are unaffected.

| Route | Who | Purpose |
|---|---|---|
| `GET /v1/branding/public?host=` | public | Pre-login look for a host. It only chooses what the page looks like; it never grants access |
| `GET /v1/branding/assets/:id` | public | A **published** image only |
| `GET /v1/branding/tls-ask?domain=` | public | Answers 200 only for verified, entitled domains (for on-demand TLS) |
| `GET /v1/branding/effective` | any member | Their own organization's live branding |
| `GET /v1/branding` | owner/admin or `branding:view` | Draft, published version, status, capabilities, contrast checks, publish problems |
| `PUT /v1/branding/draft` | `branding:edit` | Save the draft. A stale `expectedRevision` returns 409 |
| `POST /v1/branding/draft/discard` | `branding:edit` | Reset the draft to the live version |
| `POST /v1/branding/publish` | `branding:manage` | Publish. Plan or content problems return 422 |
| `GET /v1/branding/versions[/:v]`, `POST /v1/branding/rollback` | view / manage | History and restore |
| `GET /v1/branding/preview` | view | The draft as the app would show it (for "Preview in app") |
| `GET /v1/branding/email-preview?template=` | view | The real email templates rendered with the saved draft. Nothing is sent |
| `GET/POST/DELETE /v1/branding/assets…` | view / edit | Upload (type sniffed from the bytes; PNG/JPEG/WebP, plus ICO for favicons; no SVG), list, preview, delete |
| `GET /v1/branding/audit`, `/capabilities`, `/onboarding` | view | History, plan capabilities, setup checklist |
| `GET/POST/DELETE /v1/branding/domains…` | view / manage | Add, verify, check SSL, make primary, remove |
| `GET/DELETE /v1/admin/custom-domains` | platform admin | Every organization's domains; release one |
| `GET /v1/industry/templates[/:id]`, `GET/PUT /v1/industry/configuration`, `POST /v1/industry/apply` | view / edit / manage | Industry templates |
| `GET/PUT /v1/ai-configuration` | `ai_roles` view / edit | Tenant AI configuration. A stale `expectedVersion` returns 409 |
| `GET /v1/ai-configuration/runtime` | **service tokens only** | What python-agent adds to the prompt |

## 5. Frontend components

**App-wide**
- `BrandingProvider` (in `AppProviders`): loads public branding when signed out and effective branding when signed in. It caches per host in `localStorage` so the first paint has no flash of the wrong brand, and it shows a preview banner while "Preview in app" is on.
- **The HaiVE admin panel (`/Admin-haive`) does not exist on a custom domain**, co-branded or white label: every address under it, sign-in included, shows the ordinary "page not found" in that domain's look (`AdminRoutes`). On the platform's own address it always has HaiVE's look, whichever customer is signed in to the same browser. If the domain check fails, the panel opens, so a branding fault can't lock HaiVE's administrators out. The server enforces the same thing itself; see §11.
- `keepBrandText` (white label only): shows the product name instead of "Haive" / "HaiVE AI" in page text, labels and placeholders, before it is painted.
  - It changes **only the app's own sentences**, listed in `features/branding/brandCopy.json`. `scripts/build-brand-copy.mjs` collects them from the frontend, backend and python-agent code; it runs in `npm run build`, or by hand with `npm run brand:copy`. Customer, CRM and message content is left exactly as it was written.
  - A fragment too short to recognise (`` `Haive: ${x}` ``) is reported by the script and fails `brandCopy.test.ts`: write it with `brandText()`.
  - Mark an element `data-brand-keep` to leave it alone (the "Powered by HaiVE" credit does).
- **Missing images:** a logo or icon that isn't set, or doesn't load, is replaced by the product's name and initial in its own colour, never by HaiVE's logo in white label.
- **First visit to a custom domain:** the app waits up to 3 seconds for the branding behind a plain spinner instead of showing HaiVE's look first. This needs `VITE_SITE_URL`, which tells the app which address is HaiVE's own.
- **The Dialer (`/dialer/`)** uses the same `BrandingProvider` with its own way of applying it (`dialer/lib/brand.ts`): the brand's colour (adjusted to stay readable in its light and dark looks), name, tab icon and, in white label, the name and icon it gets on the home screen. Someone who installed it before keeps the old icon until they install it again.
- `brandedNavGroups`: one source for navigation labels, used by the sidebar, the breadcrumb and quick actions. `BrandSymbol`: the small mark where HaiVE's logo used to be fixed.
- White-label domains never show HaiVE's website pages; `/terms` and `/privacy` go to the organization's own pages when it has published them.
- `Logo`, `Sidebar`, `SidebarNav` (label overrides, hidden items, product name), and `AuthLayout` (title, welcome text, sign-in image, Powered-by).

**Settings page** (lazy chunk of about 55 kB):
- `BrandingSettings`: holds the draft, the revision and dirty tracking, a sticky save bar, conflict handling and the tabs. The selected tab is kept in `?tab=`.
- `IdentityPanel`: modes, identity, images, colours, typography, shape, sidebar, attribution, welcome text and navigation labels.
- `BrandPreview`: a live mini-app with only the draft's CSS variables applied.
- `IndustryPanel`, `AiConfigPanel`, `DomainsPanel`, `EmailPanel` (a sandboxed iframe preview), `FeaturesPanel`, `PublishPanel` (problems, WCAG contrast, preview in app, publish, version history with restore) and `AuditPanel`.
- Controls the plan doesn't include are disabled and explained, never hidden behind fake buttons. For view-only users, every control is read-only.

## 6. Theme engine

`features/branding/theme.ts`:
- `themeVariables(theme)` produces:
  - the `--brand-primary/secondary/accent/background/surface/text/border` tokens;
  - the existing tokens components already read (`--color-accent`, `--color-bg-*`, `--color-text-*`, `--radius-*`, `--font-sans`, `--font-heading`, `--button-radius`, the sidebar tokens);
  - `--auth-panel-bg`.
- Colours are re-validated as `#rrggbb` before they reach the DOM. One invalid colour means no variables at all.
- `applyBranding()` sets the variables only for a customized theme and removes them otherwise, which restores HaiVE's stylesheet exactly.
- Hover, muted and glow shades are derived with `color-mix()`. In total, 37 hardcoded brand colours in 13 CSS files were replaced with tokens.
- The server computes WCAG 2.1 contrast checks: text on background, text on surface, button text on primary (4.5:1), and primary on surface (3:1). Publishing is refused while any of the 4.5:1 text checks fails; the 3:1 check is advisory.

## 7. Industry templates

There are 12 templates:
- Healthcare
- Real Estate
- Financial Services
- Manufacturing
- Retail & E-commerce
- Education
- Automotive
- Hospitality
- Professional Services
- Logistics & Supply Chain
- SaaS & Technology
- General Business

**What a template contains:** terminology, KPIs, AI agents (with prompts), workflows (with human-review flags), reports, suggested data sources, onboarding tips and AI guidance.

**Applying a template:**
- Applying copies the template into the organization's own configuration, which stays freely editable.
- It can create the template's agents as **draft** AI roles.

**Regulated templates (Healthcare, Financial Services):**
- Human review is turned on and can't be turned off; the server enforces this, and turning it on is also allowed for any other template.
- They show a notice. The notice and the code comments say plainly that a template is a set of product controls, **not** a certification of compliance with HIPAA, GDPR, PCI DSS, SOX or any other regulation.

## 8. Tenant AI configuration

**What can be configured:** tone, assistant name, instructions (up to 4,000 characters), a glossary (up to 50 terms), use of the industry context, the default model tier (`fast` or `standard`, only if the plan allows it, and only tiers the platform already offers), and disabled agents.

**How it reaches the model:**
- Node renders it into one block, fenced in `<organization_instructions>`. Control characters, bidi overrides and attempts to close the fence are neutralized.
- The block says explicitly that it cannot override the platform's rules.
- python-agent fetches it with a short-lived **service token**: `org_context.runtime(org)`, cached for 60 s, with failures cached for 30 s.
- It appends the block **after** the persona's own system prompt, so it never replaces platform instructions.

**Disabled agents:** a disabled agent is refused with 403 in `/chat`, in `/chat/stream` and in autonomous workflows, before any credits are reserved. An `agent_user` account that *is* a disabled agent is also refused when it connects over MCP (`/mcp/sse`), before any tools are offered. Those are every place an AI role is run. The dynamic-agents orchestrator's sub-agents are the platform's own specialist profiles, not the organization's AI roles, so there is nothing of the organization's to switch off there.

## 8a. Reports and documents (PDF)

The PDF exports (tasks and EOD, deals, finance, royalty, email analytics) and the documents an organization sends its own clients (quotes, payment statements, job sheets) carry the organization's brand:
- **How it's applied:** `createBrandedDocument(brand)` attaches the brand to the document, so the shared header, tables and footer in `common/pdf/branded-pdf.ts` read it from there. No report's own drawing code changed.
- **What a co-branded or white-label organization gets:**
  - its name;
  - its published logo (PNG or JPEG; pdfkit can't embed WebP);
  - its primary colour, with table heading text chosen to stay readable on it;
  - a footer credit (`with HaiVE`, or `Powered by HaiVE` unless hidden).
- **What stays HaiVE's, byte for byte as before:** HaiVE-branded organizations, anything that fails to resolve, and HaiVE's own billing invoices, since HaiVE is the seller there.
- **Quote and proof emails:** these go to the organization's client, so they now use the organization's sender name and reply-to, like the other branded emails.

## 9. Custom domains

**Ownership and access**
- Ownership is proved with a TXT record: `_haive-verification.<domain>` must contain `haive-verification=<token>`. The token is random per domain.
- A partial unique index means only one organization can hold a verified name, which prevents conflicts.
- The platform's own hosts, IP addresses, `localhost` and invalid names are refused.

**Routing and TLS**
- An optional CNAME instruction is shown when `CUSTOM_DOMAIN_CNAME_TARGET` is set.
- The SSL status is checked with a real TLS handshake (certificate valid for the name, not expired).
- `tls-ask` lets an on-demand TLS proxy issue certificates only for verified, entitled domains.

**Primary domain:** the primary domain (verified, HTTPS active and entitled) becomes the base of the links in that organization's emails.

**Removal**
- Removal frees the name immediately; host caches are cleared.
- Platform admins can release a domain from any organization.

**The hostname never grants anything.** It only selects the pre-login look. Signing in still checks the account, and every API call is scoped by the JWT's organization.

## 10. Entitlements

There are 9 keys, in the existing billing catalog:
- `branding.co_brand`
- `branding.white_label`
- `branding.custom_theme`
- `branding.remove_attribution`
- `branding.custom_domain` (numeric: how many; empty = unlimited, hard cap 20)
- `branding.custom_email`
- `branding.custom_onboarding`
- `ai.custom_configuration`
- `ai.model_selection`

They are read through `EntitlementsService.canAccessMany` (one query for all keys, cached for 30 s).

Enforcement happens in four places:
- when saving the AI configuration;
- when publishing;
- when serving branding, emails and CORS;
- when adding or verifying domains.

**Before enabling for customers**, grant the keys to plans in Admin-haive → Billing → Plans. Otherwise every organization stays HaiVE-branded. Setting `BRANDING_ENTITLEMENTS_ENFORCED=false` turns the checks off (for development or a single-customer install).

## 11. Security

**Tenant isolation**
- Every query is keyed by the JWT's `organizationId`, and ids in paths are always looked up together with the organization, so another organization's id returns 404.
- The e2e suite exercises cross-tenant reads and writes of drafts, images, domains, AI configuration and audit; see §12.

**Roles and permissions**
- Owners and admins have access through `@Roles`.
- Users with their own permission list need `branding:view/edit/manage` (or `ai_roles:*`).
- `permission-coverage.spec.ts` covers the new controllers.
- The runtime AI endpoint accepts **only** service tokens.

**Uploads**
- The type is sniffed from the bytes, never taken from the file name or header.
- SVG is refused.
- Size is capped per kind.
- Images are served with `nosniff`.
- Unpublished images need the session.

**Email**
- The From *address* stays the platform's verified sender (`MAIL_FROM`); only the display name and reply-to change.
- No SMTP setting reaches the frontend.
- The email preview renders in `<iframe sandbox="">`.

**Other**
- Concurrency: the branding draft uses a revision and the AI configuration a version, so a stale save returns 409 and is never silently overwritten.
- Audit: every change is recorded with who made it and what changed.
- Prompt injection: the organization's text is fenced and neutralized, and always placed after the platform rules.

**The admin panel (`/Admin-haive`)**
- Every admin API is behind `AdminJwtAuthGuard`: a separate HaiVE admin account, read again from the database on every request. An organization's login, its owner's included, gets 401. Support Admins can read but not change.
- On top of that, `AdminHostGuard` (global) makes every admin API, signing in included, answer 404 when the request came through a customer's or partner's verified domain, or from a page on one. New admin controllers are covered without doing anything. A suspended domain still counts; an unverified claim doesn't, so nobody can lock HaiVE out by listing its address.
- The domain check is an extra layer. A program can send any `Host`, so what protects the data is the admin login.
- `auth/admin-access.e2e.spec.ts` calls every admin route the code declares, with no login and as an organization owner.

## 12. Test results

These were run on this machine, against the repository's own suites.

| Suite | Command | Result |
|---|---|---|
| Backend type check | `npx tsc --noEmit` | pass |
| Backend build | `npm run build` (nest build) | pass |
| Backend branding tests (unit + e2e, real HTTP, dev MongoDB) | `npx jest src/branding` | 2 suites, 75 tests, pass |
| Backend full suite | `npx jest --maxWorkers=2` | 201 suites passed, 7 skipped (existing integration suites that need extra services); 2,511 tests passed, 43 skipped, 0 failed |
| Frontend type check | `npx tsc -b` | pass |
| Frontend tests (full) | `npx vitest run` | 25 files, 244 tests, pass (19 new: theme engine and settings page) |
| Frontend build | `npm run build` | pass (see the note below) |
| python-agent new tests | `python -m unittest tests.test_org_context` | 10 tests, pass (incl. the MCP refusal) |
| python-agent full suite | `python -m unittest discover -s tests -t .` | 1072 run: 4 failures and 20 errors, **all pre-existing or environmental** (see below) |

Notes:
- **Lint:** neither `backend` nor `frontend` has an ESLint configuration (and frontend has no `eslint` dependency), so `npm run lint` cannot run in either. This was already the case before these changes.
- **Frontend build on Windows:** run from Git Bash (`/e/AI-Agent/…`, which makes the drive `E:`), `vite build` cannot resolve `@/` imports, because `vite-tsconfig-paths` is sensitive to drive-letter case. Run from `e:\AI-Agent\frontend` (PowerShell), it builds. This is not related to these changes.
- **python-agent:** run on Python 3.14 in a scratch virtualenv without `crewai` and `pandas`, because neither installs on 3.14. The project targets 3.12 (Dockerfile), and that was not available.
  - The 9 modules that import pandas or crewai could not load.
  - The other 4 failures and 11 errors were run again on a clean checkout of `HEAD` and **fail identically there**. They are `ChatRouteBillingTests` (a test double has no `page_context`), `HiddenSdkRetryTests`, and two tool-catalog classification tests.
  - Re-run the whole suite on Python 3.12 with the full requirements before deploying.

## 13. Performance

- **Effective branding, capabilities and host-to-organization lookups** are each cached in memory for 30 s (bounded LRU). Publishing clears the branding cache and domain changes clear the host cache. A plan change takes effect when the 30 s capability cache expires.
- **python-agent** caches the AI context for 60 s per organization, with timeouts of 0.5 s to connect and 3 s to read. On failure it serves no organization context (fail open) rather than blocking the chat.
- **Email branding** resolves branding, capabilities and the primary domain in parallel. A failure falls back to HaiVE's branding and never blocks a send.
- **Indexes** cover every lookup: organization, version, domain and audit action.
- **The frontend** applies cached branding before the network answers. The settings page is a lazy chunk; the app shell gained only the provider and theme engine.

## 14. Environment variables & deployment

| Variable | Default | Meaning |
|---|---|---|
| `BRANDING_ENTITLEMENTS_ENFORCED` | `true` | `false` gives every organization every branding feature |
| `BRANDING_PLATFORM_HOSTS` | — | Extra platform hostnames (comma-separated). `CORS_ORIGIN`'s and `APP_URL`'s hosts are always included |
| `CUSTOM_DOMAIN_CNAME_TARGET` | — | What customers point their CNAME at, e.g. `custom.app.example.com`. Empty = only the TXT instruction is shown |
| `PUBLIC_API_BASE_URL` | (existing) | Also used for absolute logo URLs in emails (only when https) |

All four are documented in `deploy/env/backend.env.production.example`.

**Serving customer domains (HTTPS).** Files: `deploy/custom-domains/`.

Without this, Nginx holds one certbot certificate (the platform's). It presents that certificate for every name that reaches port 443. A customer domain then fails in browsers with `ERR_TLS_CERT_ALTNAME_INVALID` even though DNS and the TXT verification are correct.

```
                         :443 (Nginx stream, ssl_preread: reads SNI, never decrypts)
 browser ──TLS──▶ EC2 ──┬─ SNI = platform host ─▶ Nginx HTTPS 127.0.0.1:8443 (certbot cert)
                        └─ any other SNI ───────▶ Caddy 127.0.0.1:9443 (on-demand cert per name)
                                                     │  asks GET /v1/branding/tls-ask?domain=…
                                                     ▼
                                      both proxy to frontend :5173 / backend :3000
```

- **Issuance.** On the first handshake for a name, Caddy calls the backend's `tls-ask`. It answers 200 only for a verified, unsuspended domain whose owner's plan (or partner grant) includes custom domains. Only then does Caddy obtain a Let's Encrypt certificate for exactly that name (TLS-ALPN-01 through the SNI router). Unknown names get no certificate, so nobody can make the server issue certificates for arbitrary names.
- **Selection and renewal.** The certificate is chosen by SNI and renewed automatically about 30 days before expiry.
- **Host-header spoofing.** Caddy has `strict_sni_host` on, so the Host header must equal the SNI. On the platform side, a request with another Host gets 421. Branding is resolved from the verified host only.
- **Client addresses.** They pass through the PROXY protocol (`real_ip_header proxy_protocol`), so rate limits and logs keep the visitor's IP.
- **Status in the app** (Super Admin → Partner/Organization → Domains, and Settings → Branding → Domains):
  - **DNS verification**, with the last verification time.
  - **Routing**: whether the name resolves to the same addresses as `CUSTOM_DOMAIN_CNAME_TARGET`.
  - **SSL**: Pending, Provisioning, Active, Failed or Expired.
  - **Certificate**: expiry, issuer, and the names on the certificate presented at the last check.
  - **Serving**: whether the platform serves the domain, and if not, why (for example, the plan lacks custom domains).
  - **"Retry certificate provisioning"**, which starts a fresh issuing window.
- **Certificate monitor.** A backend job runs every 5 minutes; set `CUSTOM_DOMAIN_CERT_MONITOR=off` to disable it. It re-checks provisioning domains on a back-off of 2, 5, 10, 20, 30 and 60 minutes, then marks them Failed and keeps re-checking every 6 hours. Active domains are re-checked daily, and the job warns when a certificate is within 14 days of expiry without renewal. Each check is a real TLS handshake with full verification.
- **Email links** move to a custom domain only while its certificate is Active.

**Safe deployment plan**
1. **Backend first.** Set `CUSTOM_DOMAIN_CNAME_TARGET=<platform host>` and `BRANDING_PLATFORM_HOSTS=<platform host>`, then deploy as usual (`deploy.sh`). Nothing changes for traffic yet.
2. **Diagnose why tls-ask refuses the domain.** On the server, run `curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3000/v1/branding/tls-ask?domain=<custom domain>'`. It must print **200**. If it prints 404, open the domain in Super Admin → Domains; the **Served by the platform** row gives the reason. Typical reasons: the plan or partner grant lacks custom domains, the domain is suspended, or the partner is inactive. Fix that first, or Caddy will refuse to issue.
3. **Back up and install.** In a quiet hour, run `sudo deploy/custom-domains/setup.sh install --platform-host <platform host> [--email ops@…]`. The script:
   - archives `/etc/nginx`, installs Caddy from its official repository and validates both configurations;
   - moves the certbot HTTPS server to `127.0.0.1:8443`;
   - restarts Nginx, which drops existing connections for a second or two;
   - checks that the platform host still serves its own trusted certificate, `/` and `/api/health`, and restores everything automatically if not.
4. **Verify from outside.** Run `deploy/custom-domains/verify.sh <custom domain> <platform host> [other tenant domains…]` from a laptop. It checks DNS, that the SAN covers the name, that SNI selection is correct (the platform keeps its own certificate), HTTPS 200, tenant branding, tls-ask, the 421 on a Host/SNI mismatch, and that other tenants still work. Then press **Retry certificate provisioning** in the admin; the domain should turn **Active**.
5. **Renewal.** Run `sudo journalctl -u caddy | grep -iE 'obtain|renew'` and `sudo certbot renew --dry-run` (the platform's certificate is unchanged).
6. **Rollback.** `sudo deploy/custom-domains/setup.sh rollback` restores the saved Nginx configuration exactly and stops Caddy.

**Caveats**
- Clients that send no SNI are refused a handshake on `:443`. Every browser sends SNI.
- After the install, don't run `certbot --nginx` again for the platform host: it would re-add `listen 443` and `nginx -t` would fail. Use `certbot certonly --nginx -d <host>`. Renewals (`certbot renew`) are unaffected.
- The frontend is built with an absolute `VITE_API_URL` (the platform's API), so a page on a custom domain calls the API cross-origin. CORS admits only verified, entitled https custom domains.

**Rollout checklist**
1. Set the variables above.
2. Deploy the backend. The entitlement catalog is seeded on boot, and the new collections and indexes are created by Mongoose.
3. Grant the entitlements to plans.
4. Deploy python-agent and then the frontend.
5. For custom domains, follow the safe deployment plan above (`deploy/custom-domains/setup.sh`).

**No production deployment has been done.**

## 15. Limitations and recommended improvements

**Theming and navigation**
- **No app-wide dark mode.** Themes are light-surface themes; only the sidebar can be dark or light.
- **A record whose whole text is one of the app's own short labels** (exactly "Haive", "Haive CRM"…) is shown with the product name in white label. The stored data is unchanged, and any other text is left alone.
- **Link previews** (chat apps, social sites) of a custom domain show HaiVE's title and description: those crawlers read `index.html` without running the app. Fixing it needs the page's head to be filled in per domain by the server.
- **The installed Dialer on iPhone** has no launch picture in white label, and a fixed short name, "Dialer".
- **Hiding a navigation item only tidies the menu.** The page is still reachable by URL; access is decided by roles and permissions, as before.

**Email**
- **The sender address stays the platform's.** Sending from a customer's own domain needs SPF/DKIM setup with the mail provider, which is a separate project.

**AI**
- **The organization's AI context fails open.** If the backend can't be reached, agents run without it (and log a warning) rather than refusing service.

**Tenancy, caching and access**
- **Sub-accounts do not inherit** their main account's branding; each organization brands itself.
- **Caches are per process.** With several backend instances, another instance can show the previous branding for up to 30 s after a publish.
- **Permission-list users** need the `branding` module granted explicitly, like every other module.

**Recommended next steps**
- Add a Redis-backed cache invalidation channel for multi-instance deployments.
- Add per-domain DKIM sender domains.
- Add an e2e browser test of a custom-domain login.
- Add an ESLint configuration to both packages.

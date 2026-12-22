// Gmail OAuth callback URL — resolved here, never defaulted to localhost.
// Silently generating a wrong redirect_uri produces a confusing Google
// "redirect_uri_mismatch" instead of a clear Haive config error; see
// GmailService.resolveCallbackUrl, which refuses outright (a real,
// user-facing error) when this comes back empty or invalid rather than ever
// reaching Google with it. Prefers an explicit GOOGLE_REDIRECT_URI; falls
// back to this backend's own public address — the same
// PUBLIC_API_BASE_URL/CALLING_PUBLIC_BASE_URL/PLIVO_PUBLIC_BASE_URL
// convention already used by dataSources.webhookBaseUrl below — plus the
// fixed /gmail/callback path. Empty when neither is set.
function resolveGmailRedirectUri(): string {
  const explicit = (process.env.GOOGLE_REDIRECT_URI ?? '').trim();
  if (explicit) return explicit;
  const publicBase = (process.env.PUBLIC_API_BASE_URL ?? process.env.CALLING_PUBLIC_BASE_URL ?? process.env.PLIVO_PUBLIC_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  return publicBase ? `${publicBase}/gmail/callback` : '';
}

export default () => ({
  port: parseInt(process.env.PORT ?? '3000', 10),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  mongoUri: process.env.MONGO_URI ?? 'mongodb://localhost:27017/agent',
  pythonAgentUrl: process.env.PYTHON_AGENT_URL ?? 'http://localhost:8000',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379/0',
  // Plivo call recording. `publicBaseUrl` is the address Plivo can reach this
  // backend on from the internet (e.g. an ngrok/cloudflared URL in development,
  // the real API domain in production) — with no trailing slash. Plivo signs
  // each webhook against the exact URL it called, so this must match what was
  // given to Plivo; while it is unset every Plivo webhook is refused.
  plivo: {
    publicBaseUrl: (process.env.PLIVO_PUBLIC_BASE_URL ?? process.env.CALLING_PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    apiBaseUrl: (process.env.PLIVO_API_BASE_URL ?? 'https://api.plivo.com').trim().replace(/\/+$/, ''),
    // Prepended to a bare national number (10 digits) typed without one.
    defaultCountryCode: process.env.PLIVO_DEFAULT_COUNTRY_CODE ?? '91',
  },
  // Twilio calling (international numbers). Same public address as Plivo unless
  // set separately — one tunnel/domain serves both providers' webhooks.
  twilio: {
    publicBaseUrl: (process.env.TWILIO_PUBLIC_BASE_URL ?? process.env.CALLING_PUBLIC_BASE_URL ?? process.env.PLIVO_PUBLIC_BASE_URL ?? '')
      .trim()
      .replace(/\/+$/, ''),
    apiBaseUrl: (process.env.TWILIO_API_BASE_URL ?? 'https://api.twilio.com').trim().replace(/\/+$/, ''),
    defaultCountryCode: process.env.PLIVO_DEFAULT_COUNTRY_CODE ?? '91',
  },
  // The backend's public address, for webhook data sources (records pushed
  // from Zapier). Empty: the app shows the address it talks to itself.
  dataSources: {
    webhookBaseUrl: (process.env.PUBLIC_API_BASE_URL ?? process.env.CALLING_PUBLIC_BASE_URL ?? process.env.PLIVO_PUBLIC_BASE_URL ?? '')
      .trim()
      .replace(/\/+$/, ''),
  },
  // Documents attached in the AI chat (ChatAttachmentsService). Only the
  // extracted text is kept, encrypted, for `retentionDays` after it was sent.
  chat: {
    attachments: {
      maxFileBytes: parseInt(process.env.CHAT_ATTACHMENT_MAX_MB ?? '25', 10) * 1024 * 1024,
      maxPerMessage: parseInt(process.env.CHAT_ATTACHMENT_MAX_PER_MESSAGE ?? '5', 10),
      maxPerConversation: parseInt(process.env.CHAT_ATTACHMENT_MAX_PER_CONVERSATION ?? '10', 10),
      retentionDays: parseInt(process.env.CHAT_ATTACHMENT_RETENTION_DAYS ?? '30', 10),
    },
  },
  gorilladash: {
    apiBaseUrl: (process.env.GORILLADASH_API_BASE_URL ?? 'https://api.gorilladash.com').trim().replace(/\/+$/, ''),
  },
  // White-label / co-branding (src/branding). Platform policy only — no tenant
  // can change any of these.
  branding: {
    // false: every organization gets every branding capability (development,
    // or a deployment without billing). Default: decided by plan entitlements.
    entitlementsEnforced: (process.env.BRANDING_ENTITLEMENTS_ENFORCED ?? 'true').trim().toLowerCase() !== 'false',
    // Hostnames that are the platform itself (comma-separated). Never claimable
    // as a custom domain, and always served Haive's default branding. The
    // hostnames of CORS_ORIGIN and APP_URL are added automatically.
    platformHosts: (process.env.BRANDING_PLATFORM_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    // What a customer points their domain's CNAME at (shown in the DNS
    // instructions). Empty: the instructions say to ask the platform team.
    cnameTarget: (process.env.CUSTOM_DOMAIN_CNAME_TARGET ?? '').trim().toLowerCase(),
    // Where public branding assets (logos) can be fetched from outside the app,
    // for emails: the backend's public address, same as webhooks use.
    publicApiBaseUrl: (process.env.PUBLIC_API_BASE_URL ?? '').trim().replace(/\/+$/, ''),
    // Migration switch for "branding is managed centrally by HaiVE Super Admin".
    // Default (unset/false): customers can no longer change branding or domains
    // (those routes answer 403). Set BRANDING_CUSTOMER_EDITING=true to restore the
    // old self-service behaviour instantly, without a deploy of new code.
    customerEditingEnabled: (process.env.BRANDING_CUSTOMER_EDITING ?? 'false').trim().toLowerCase() === 'true',
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '1d',
  },
  // Platform admin (Admin Haive) token lifetime; AdminAuthService defaults to 8h.
  adminJwtExpiresIn: (process.env.ADMIN_JWT_EXPIRES_IN ?? '').trim(),
  // See common/encryption/encryption.service.ts. Falls back to a key derived
  // from jwt.secret when unset (logged as an error in production); data written
  // under that fallback stays readable after ENCRYPTION_KEY is set.
  encryptionKey: process.env.ENCRYPTION_KEY ?? '',
  // Earlier ENCRYPTION_KEY values (comma separated), only used to read data
  // written before a rotation. Remove a key once nothing uses it.
  encryptionKeyPrevious: process.env.ENCRYPTION_KEY_PREVIOUS ?? '',
  mail: {
    host: process.env.SMTP_HOST ?? '',
    port: parseInt(process.env.SMTP_PORT ?? '587', 10),
    user: process.env.SMTP_USER ?? '',
    password: process.env.SMTP_PASSWORD ?? '',
    // Falls back to SMTP_USER since most providers require the From address
    // to match (or be an alias of) the authenticated account anyway.
    from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
    // Where the buttons in emails lead: the address people open HaiVE at. Falls back to the
    // first CORS origin. An address on this machine (localhost) is never put in an email —
    // the email then says where to go in words instead (see mail/templates.ts's publicAppUrl).
    appUrl: process.env.APP_URL || (process.env.CORS_ORIGIN ?? '').split(',')[0].trim(),
  },
  // The public website's Contact Us form (src/contact). Every enquiry is
  // stored in MongoDB (contact_inquiries); when CONTACT_NOTIFY_TO is set
  // (comma separated) and SMTP is configured, each one is also emailed there.
  contact: {
    notifyTo: (process.env.CONTACT_NOTIFY_TO ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  // Web Push (Settings > Notifications' Desktop/Mobile toggles) — one-time
  // generated via web-push's generateVAPIDKeys(), see backend/.env's own
  // comment. Unset publicKey/privateKey makes WebPushService fail open
  // (warns once, no-ops forever), same convention as MailService with no
  // SMTP_HOST configured.
  webPush: {
    publicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    privateKey: process.env.VAPID_PRIVATE_KEY ?? '',
    subject: process.env.VAPID_SUBJECT ?? '',
  },
  integrations: {
    crm: {
      baseUrl: process.env.CRM_BASE_URL ?? '',
      apiKey: process.env.CRM_API_KEY ?? '',
    },
    // The Microsoft app's Client ID/Secret are NOT read from env: a HaiVE admin
    // saves them in Admin → Settings → Outlook OAuth (integration_credentials,
    // see integrations/microsoft-app-credentials.ts). Only the default return
    // addresses live here, and the admin can override those too.
    msGraph: {
      redirectUri: process.env.MS_GRAPH_REDIRECT_URI ?? 'http://localhost:3000/outlook/callback',
      // Must also be registered as a Redirect URI on this same Azure App
      // Registration — Microsoft's /adminconsent endpoint redirects here
      // with ?tenant=...&admin_consent=True on success (no `code`, unlike
      // the regular OAuth callback above, hence the separate route).
      adminConsentRedirectUri:
        process.env.MS_GRAPH_ADMIN_CONSENT_REDIRECT_URI ?? 'http://localhost:3000/outlook/admin-consent-callback',
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      redirectUri: resolveGmailRedirectUri(),
    },
    // CRM OAuth connections (see ../zoho/, ../salesforce/) — same per-org
    // credential storage as every other CRM provider (integration_credentials,
    // authType 'oauth2'; see auth-methods.ts), not a dedicated per-user
    // mailbox schema like msGraph/google above, since a CRM connection here
    // is already one-per-organization.
    zoho: {
      clientId: process.env.ZOHO_CLIENT_ID ?? '',
      clientSecret: process.env.ZOHO_CLIENT_SECRET ?? '',
      redirectUri: process.env.ZOHO_REDIRECT_URI ?? 'http://localhost:3000/zoho/callback',
      // Zoho runs separate data centers per region (.com/.eu/.in/.com.au/.jp)
      // with NO single global authorize endpoint that redirects correctly for
      // every customer — unlike Microsoft/Google's one authority URL. Defaults
      // to the US DC; an org on another DC sets this to their accounts server
      // (e.g. https://accounts.zoho.eu) before connecting. See the Entra-style
      // per-tenant note in zoho.service.ts for why this can't be auto-detected
      // ahead of the very first authorize redirect.
      accountsBaseUrl: process.env.ZOHO_ACCOUNTS_BASE_URL ?? 'https://accounts.zoho.com',
    },
    // Xero — one platform-wide app (same pattern as integrations.google
    // above, not Zoho's per-org app below): Xero has a single global API
    // host with no per-region data-center fragmentation, so there's no
    // reason to ask each organization to register their own Xero app.
    xero: {
      clientId: process.env.XERO_CLIENT_ID ?? '',
      clientSecret: process.env.XERO_CLIENT_SECRET ?? '',
      redirectUri: process.env.XERO_REDIRECT_URI ?? 'http://localhost:3000/xero/callback',
    },
    // HubSpot CRM — per-organization "bring your own app" like Square/Zoho
    // (see hubspot.service.ts): customers enter only their own app's Client
    // ID/Secret. The redirect URI is generated here from the backend's own
    // address and must be registered in each customer's HubSpot developer app.
    hubspot: {
      // Public address of the versioned callback route (the proxy strips "/api"; see
      // HubspotCallbackController). Override per environment with HUBSPOT_REDIRECT_URI.
      redirectUri: process.env.HUBSPOT_REDIRECT_URI ?? 'https://pollen.haive.tech/api/v1/integrations/hubspot/callback',
    },
    // Square OAuth path — per-organization "bring your own app" like Zoho
    // below (see square.service.ts's class comment), so there's no
    // clientId/clientSecret fallback here, only the redirect URI every
    // organization's own app registers the same callback route against.
    square: {
      redirectUri: process.env.SQUARE_REDIRECT_URI ?? 'http://localhost:3000/square/callback',
    },
    // Zoho Books — same per-org "bring your own app" + regional data-center
    // pattern as integrations.zoho below (ZOHO_DATA_CENTERS is shared), but
    // a SEPARATE credential/app registration from Zoho CRM: an organization
    // connecting both products brings two app registrations (even if, in
    // Zoho's own console, they happen to pick the same one — Haive never
    // assumes that), per the explicit "independently of the existing Zoho
    // CRM integration" requirement.
    zohobooks: {
      clientId: process.env.ZOHO_BOOKS_CLIENT_ID ?? '',
      clientSecret: process.env.ZOHO_BOOKS_CLIENT_SECRET ?? '',
      redirectUri: process.env.ZOHO_BOOKS_REDIRECT_URI ?? 'http://localhost:3000/zohobooks/callback',
      accountsBaseUrl: process.env.ZOHO_BOOKS_ACCOUNTS_BASE_URL ?? 'https://accounts.zoho.com',
    },
    // Zoho Payroll — same per-org "bring your own app" + regional
    // data-center pattern as zohobooks above (confirmed against Zoho's own
    // current docs at zoho.com/payroll/api/v1/: www.zohoapis.com/payroll/v1
    // base, same Zoho-oauthtoken scheme, same per-region data centers), and
    // a SEPARATE credential/app registration from both Zoho CRM and Zoho
    // Books — same "never assume a shared registration" reasoning.
    zohopayroll: {
      clientId: process.env.ZOHO_PAYROLL_CLIENT_ID ?? '',
      clientSecret: process.env.ZOHO_PAYROLL_CLIENT_SECRET ?? '',
      redirectUri: process.env.ZOHO_PAYROLL_REDIRECT_URI ?? 'http://localhost:3000/zohopayroll/callback',
      accountsBaseUrl: process.env.ZOHO_PAYROLL_ACCOUNTS_BASE_URL ?? 'https://accounts.zoho.com',
    },
    // MYOB — one platform-wide app, same reasoning as Xero above (no
    // regional app-registry fragmentation). MYOB's own docs call this an
    // "API key", not a client_id, but it's the same OAuth2 client_id value.
    myob: {
      clientId: process.env.MYOB_CLIENT_ID ?? '',
      clientSecret: process.env.MYOB_CLIENT_SECRET ?? '',
      redirectUri: process.env.MYOB_REDIRECT_URI ?? 'https://localhost:3000/myob/callback',
    },
    salesforce: {
      clientId: process.env.SALESFORCE_CLIENT_ID ?? '',
      clientSecret: process.env.SALESFORCE_CLIENT_SECRET ?? '',
      redirectUri: process.env.SALESFORCE_REDIRECT_URI ?? 'http://localhost:3000/salesforce/callback',
      // 'login.salesforce.com' resolves both production AND sandbox orgs
      // today (Salesforce's own documented behavior: it redirects a sandbox
      // user to test.salesforce.com automatically mid-flow) — test.salesforce.com
      // only needs to be set explicitly for a deployment that ONLY ever
      // connects sandbox orgs.
      authBaseUrl: process.env.SALESFORCE_AUTH_BASE_URL ?? 'https://login.salesforce.com',
    },
  },
  // Google Drive and OneDrive (backend/src/cloud-files). OneDrive uses the same
  // Azure app registration as Outlook AND its already-registered return
  // address (/outlook/callback, which hands a cloud-files `state` over to
  // CloudConnectionsService) — no extra Azure setup for the redirect. Google
  // Drive needs its own OAuth client with the Drive API enabled; until its keys
  // are set the Integrations page shows it as not set up.
  cloudFiles: {
    google: {
      clientId: process.env.GOOGLE_DRIVE_CLIENT_ID ?? '',
      clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET ?? '',
      redirectUri: process.env.GOOGLE_DRIVE_REDIRECT_URI ?? 'http://localhost:3000/cloud-files/google/callback',
    },
    // OneDrive signs in with the Outlook app saved in the database (see msGraph above).
    microsoft: {
      redirectUri: process.env.MS_GRAPH_REDIRECT_URI ?? 'http://localhost:3000/outlook/callback',
    },
  },
  // Separate from `integrations.google`/`integrations.msGraph` above —
  // those are per-user delegated Gmail/Outlook *mailbox* connections
  // (different scopes, different app registration in most setups). These
  // are "Sign in with ..." login apps; reusing the mailbox app's client
  // ID/secret would work too (Google/Microsoft both allow multiple redirect
  // URIs per app) but keeping them distinct avoids ever having a login
  // consent screen ask for Gmail.send/Mail.Read scopes.
  oauth: {
    google: {
      clientId: process.env.GOOGLE_OAUTH_CLIENT_ID ?? '',
      clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? '',
      redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI ?? 'http://localhost:3000/auth/oauth/google/callback',
    },
    microsoft: {
      clientId: process.env.MICROSOFT_OAUTH_CLIENT_ID ?? '',
      clientSecret: process.env.MICROSOFT_OAUTH_CLIENT_SECRET ?? '',
      redirectUri: process.env.MICROSOFT_OAUTH_REDIRECT_URI ?? 'http://localhost:3000/auth/oauth/microsoft/callback',
      // 'common' accepts both personal Microsoft accounts and work/school
      // (Azure AD) accounts — narrow to a specific tenant ID via env if the
      // app registration is restricted to one organization.
      tenant: process.env.MICROSOFT_OAUTH_TENANT ?? 'common',
    },
    github: {
      clientId: process.env.GITHUB_OAUTH_CLIENT_ID ?? '',
      clientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET ?? '',
      redirectUri: process.env.GITHUB_OAUTH_REDIRECT_URI ?? 'http://localhost:3000/auth/oauth/github/callback',
    },
  },
  // Haive Credits billing — see billing/pricing.service.ts for the one place
  // creditValueUsd/targetGrossMargin actually get used (never hardcode the
  // formula elsewhere). Razorpay keys are optional: RazorpayPaymentProvider
  // falls back to a "simulated" mode (logs one warning, every charge/webhook
  // call short-circuits to a fake success) when unset — same fail-open-with-
  // warning shape as EncryptionService/MailService.
  billing: {
    // 1 Haive Credit = 1 unit of billing.currency (₹1 by default) — the
    // platform's core credit-value business rule. Not USD-pegged.
    creditValueInCurrency: parseFloat(process.env.CREDIT_VALUE_INR ?? '1'),
    targetGrossMargin: parseFloat(process.env.TARGET_GROSS_MARGIN ?? '0.5'),
    // Granted exactly once per organization, on first wallet creation (see
    // WalletService.getOrCreateWallet) — an auditable FREE_TRIAL ledger row
    // is written alongside it, only on the insert that actually created the
    // wallet, so retries/races can never grant it twice.
    freeTrialCredits: parseInt(process.env.FREE_TRIAL_CREDITS ?? '20', 10),
    // Seeds Wallet.autoPay.enabled for a newly created wallet ONLY — see
    // WalletService.getOrCreateWallet's $setOnInsert, which only ever applies
    // at first creation. Defaults to true per the product requirement that
    // new wallets start with uninterrupted AI access; an EXISTING wallet's
    // already-stored autoPay.enabled value is never touched by this default
    // changing. Auto Recharge itself still requires a saved payment method
    // before it can actually trigger, regardless of this default.
    autoRechargeDefault: (process.env.AUTO_RECHARGE_DEFAULT ?? 'true').toLowerCase() === 'true',
    // Flat per-turn reservation ceiling — a chat turn's real cost is unknown
    // until the LLM responds (it may take several tool-calling rounds), so
    // this is a deliberately generous upper bound checked before any LLM
    // call is made, not an attempt to estimate the real cost in advance.
    // The most one AI request may hold while it runs. A real request costs a
    // few credits; this used to be 500 — a whole plan's worth — so a wallet
    // with 497 credits left was reported as exhausted.
    reservationCeilingCredits: parseInt(process.env.RESERVATION_CEILING_CREDITS ?? '25', 10),
    reservationTimeoutMinutes: parseInt(process.env.RESERVATION_TIMEOUT_MINUTES ?? '10', 10),
    // Whether Call Copilot's live analysis and call summary are charged. OFF
    // unless set to "true". With it off, their model calls carry no billing
    // request id, so a call's hold settles for 0, as it always has. Turning it
    // on starts charging customers, which needs business approval first (see
    // docs/dynamic-agents-phase-7.7.md).
    callCopilotMeteringEnabled: (process.env.CALL_COPILOT_USAGE_METERING ?? '').trim().toLowerCase() === 'true',
    lowBalanceThresholdCredits: parseInt(process.env.LOW_BALANCE_THRESHOLD_CREDITS ?? '200', 10),
    // What credit packages are actually priced/charged in — provider/margin
    // accounting stays in USD internally regardless of this, bridged only
    // at the purchase-package price boundary (see PricingService.toUsd/
    // fromUsd). Not hardcoded to INR anymore — set BILLING_CURRENCY to
    // whatever ISO 4217 code the active gateway should charge in.
    currency: (process.env.BILLING_CURRENCY ?? 'INR').toUpperCase(),
    // Defaults to 1 (no conversion) when BILLING_CURRENCY is already USD,
    // so switching to USD works out of the box without also having to set
    // USD_TO_CURRENCY_RATE — only non-USD currencies need a real rate.
    usdToCurrencyRate: parseFloat(
      process.env.USD_TO_CURRENCY_RATE ?? ((process.env.BILLING_CURRENCY ?? 'INR').toUpperCase() === 'USD' ? '1' : '83'),
    ),
    autoPayMaxConsecutiveFailures: parseInt(process.env.AUTOPAY_MAX_CONSECUTIVE_FAILURES ?? '3', 10),
    // Phase 0 of the org-scoped billing extension (see
    // billing-migration.service.ts and billing.controller.ts's tenantKey()):
    // every BillingController route passes this as the wallet's tenant key.
    // Defaults to true — org-wide pooled wallets, shared by every authorized
    // user in an organization, is the intended standing model (one admin
    // connects/pays, every employee's usage draws from and is attributed
    // against the same organization wallet). Before enabling this in a
    // deployment that has existing per-user wallets (i.e. upgrading from
    // before this default changed), run a dry-run of
    // POST /billing/admin/migrate-organization-wallets first to repoint them
    // onto the real organizationId — set BILLING_ORG_SCOPED_WALLETS=false
    // explicitly to stay on the old per-user behavior until that migration
    // has been run.
    orgScopingEnabled: (process.env.BILLING_ORG_SCOPED_WALLETS ?? 'true').toLowerCase() === 'true',
    // Phase 2 (subscriptions, see subscription-renewal.service.ts): how many
    // consecutive renewal charge failures a BillingSubscription tolerates
    // (staying 'past_due', retried every cron tick) before it's marked
    // 'expired' and stops being retried at all.
    subscriptionRenewalGraceAttempts: parseInt(process.env.SUBSCRIPTION_RENEWAL_GRACE_ATTEMPTS ?? '3', 10),
    // One global toggle picks which key set every configured gateway reads
    // — same behavior for every request, changed by redeploying with a
    // different env var, not a runtime switch. 'live' processes real money;
    // 'test' (the default) uses each gateway's sandbox keys/base URLs.
    paymentMode: (process.env.PAYMENT_MODE ?? 'test').toLowerCase() === 'live' ? 'live' : 'test',
    // Which PaymentProviderAdapter is bound to the PAYMENT_PROVIDER token
    // (see billing/providers/payment-provider.factory.ts). All three can be
    // configured simultaneously (e.g. mid-migration); only this one is
    // actually used for new checkouts/AutoPay charges.
    activePaymentProvider: (process.env.ACTIVE_PAYMENT_PROVIDER ?? 'razorpay').toLowerCase(),
    razorpay: {
      live: {
        keyId: process.env.RAZORPAY_KEY_ID ?? '',
        keySecret: process.env.RAZORPAY_KEY_SECRET ?? '',
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? '',
      },
      test: {
        keyId: process.env.RAZORPAY_KEY_ID_TEST ?? '',
        keySecret: process.env.RAZORPAY_KEY_SECRET_TEST ?? '',
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET_TEST ?? '',
      },
    },
    stripe: {
      live: {
        secretKey: process.env.STRIPE_SECRET_KEY ?? '',
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? '',
        webhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
      },
      test: {
        secretKey: process.env.STRIPE_SECRET_KEY_TEST ?? '',
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY_TEST ?? '',
        webhookSecret: process.env.STRIPE_WEBHOOK_SECRET_TEST ?? '',
      },
    },
    cashfree: {
      live: {
        clientId: process.env.CASHFREE_CLIENT_ID ?? '',
        clientSecret: process.env.CASHFREE_CLIENT_SECRET ?? '',
        webhookSecret: process.env.CASHFREE_WEBHOOK_SECRET ?? '',
      },
      test: {
        clientId: process.env.CASHFREE_CLIENT_ID_TEST ?? '',
        clientSecret: process.env.CASHFREE_CLIENT_SECRET_TEST ?? '',
        webhookSecret: process.env.CASHFREE_WEBHOOK_SECRET_TEST ?? '',
      },
      // Cashfree's SDK takes its own PRODUCTION/SANDBOX enum separately
      // from key selection — derived from paymentMode by default, but
      // overridable if a deployment ever needs to decouple the two.
      env: process.env.CASHFREE_ENV ?? '',
    },
  },
  // Email SLA + AI Follow-up action layer — an isolated extension (see
  // backend/src/email-sla/). Same feature-flag idiom as
  // billing.orgScopingEnabled above: a plain boolean read via ConfigService,
  // default false, so nothing here does anything until deliberately turned
  // on in an environment that's been tested. `enabled` gates SLA-record
  // creation/tracking entirely; `escalationEnabled` lets SLA tracking run
  // without notifying anyone yet (a safer first rollout step); Email
  // Intelligence's follow-up draft-generation/send actions have their own
  // separate flag since they can be adopted independently of SLA tracking.
  emailSla: {
    enabled: (process.env.EMAIL_SLA_ENABLED ?? 'false').toLowerCase() === 'true',
    escalationEnabled: (process.env.EMAIL_SLA_ESCALATION_ENABLED ?? 'false').toLowerCase() === 'true',
    // Drafts written with nobody asking: when an email breaches its SLA, the AI drafts the reply
    // by itself (a billed AI call per breached email). Off unless set. Drafting a follow-up on a
    // click — "Draft follow-up", "Generate draft", "Regenerate" — does not depend on this.
    aiFollowupActionsEnabled: (process.env.AI_FOLLOWUP_ACTIONS_ENABLED ?? 'false').toLowerCase() === 'true',
  },
  // Haive's proactive conversations: each person's scheduled briefings and attention alerts
  // (AI Conversations settings), sent as a bell + push notification with no AI cost — the
  // briefing is written only when it's opened. On unless ASSISTANT_PROACTIVE_ENABLED=false.
  assistant: {
    proactiveEnabled: (process.env.ASSISTANT_PROACTIVE_ENABLED ?? 'true').toLowerCase() !== 'false',
  },
});

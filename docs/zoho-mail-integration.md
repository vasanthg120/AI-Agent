# Zoho Mail integration

Zoho Mail is a third mailbox provider next to Gmail and Outlook. Gmail and Outlook code is unchanged; Zoho is additive.

## One-time setup (Haive super admin)

1. Zoho API Console (api-console.zoho.com, or the console of your data centre) -> **Server-based Application**.
2. Authorized redirect URI: `https://<your-api-host>/integrations/zoho/callback` (or whatever you enter in step 4).
3. Make sure the backend has `PUBLIC_API_BASE_URL` set (or set the redirect URI in step 4). No Zoho secret goes in `.env`.
4. Admin-haive -> Settings -> **Zoho Mail OAuth**: paste Client ID + Secret, pick the data centre the app is registered in, optionally the redirect URI, save, and make sure **Enable Zoho Mail** is on.
5. Users: Settings -> Integrations -> Email -> **Zoho Mail** -> Connect.

The app's data centre only decides where the sign-in starts. Each mailbox's real data centre (India, US, EU, AU, JP, CA, SA, CN) comes back from Zoho on the callback, is checked against an allowlist, and is saved on the mailbox; every later call (backend sync and python-agent) uses that mailbox's own hosts.

## Where things live

| Concern | Place |
|---|---|
| OAuth, connection rows, revoke on disconnect | `backend/src/zoho-mail/` (collection `zoho_mail_connections`, single-use states in `zoho_mail_oauth_states`) |
| Admin app credentials | `POST/GET /integrations/admin/zoho/app-credentials`, `POST /integrations/admin/zoho/enabled` (integration_credentials, platform scope, provider `zoho_mail`) |
| Token refresh + Mail API adapter | `python-agent/app/memory/zoho_mail_store.py`, `app/integrations/zoho_mail.py` |
| Provider registry | `python-agent/app/integrations/mail_providers.py`, routes `GET /mail/connections`, `POST /mail/send-reply` |
| Mail routes | `python-agent/app/routes/zoho_mail.py` (`/zoho-mail/...`) |
| Agent tool | `zoho_mail_lookup` (read-only) |
| Customer history (CRM) | `backend/src/customer-automation/zoho-customer-sync.service.ts` -> `customer_mail_messages` with `provider: "zoho"` |

User routes: `GET /integrations/zoho/connect`, `GET /integrations/zoho/callback`, `POST /integrations/zoho/disconnect`, `GET /integrations/zoho/accounts`, `POST /integrations/zoho/accounts/:email/activate`, `GET /integrations/zoho/app-status`, and the status at **`GET /integrations/zoho/mail/status`** - `/integrations/zoho/status` already belongs to Zoho CRM (`integrations/:provider/status`), so it was not reused.

## Limitations (deliberate)

- The AI Email Inbox (email-intelligence: classification, SLA, reply drafting UI) is built on Outlook-specific python routes and is **not** switched to Zoho. Zoho mail reaches the agent (`zoho_mail_lookup`) and the customer timeline/follow-up automation (metadata only).
- The agent tool is read-only. Sending/replying/forwarding/drafting exist as python routes that, like `/outlook/send-reply`, trust a backend flow that already obtained human approval; no agent tool calls them.
- Zoho has no thread endpoint: threads are rebuilt by scanning the newest inbox + Sent messages. Forward builds a new message (quoted body, attachments re-uploaded).
- Draft saving (`mode: "draft"`), reply (`action: "reply"`) and attachment upload follow Zoho's published request shapes but were exercised only against mocks - confirm once with a live account.
- Not tested live: no Zoho account/credentials were available.

# Third-Party Risk Register

Built from the integrations present in the code (`backend/src/*`, `python-agent/app/integrations`,
`python-agent/app/tools`) and the production env templates. **Certifications, DPAs, data-residency
terms and sub-processor lists have not been verified** against each provider's official documentation
or contract. Every "Assurance" cell reads "Not verified" until someone checks the provider's
trust page and the signed agreement and records the evidence. Nothing here asserts that a provider
holds any certification.

Risk rating = likelihood × impact for HAIVE's use, on a scale of Low / Medium / High.

| Provider | Used for (in code) | Data shared | Credential held | Assurance (SOC 2 / ISO / DPA) | Risk | Notes / controls |
|---|---|---|---|---|---|---|
| Anthropic | LLM for the agent (`ANTHROPIC_API_KEY`) | User prompts, retrieved CRM/email/document content, tool results | Platform API key | Not verified | High | Customer content leaves the platform. Confirm zero-retention/training terms in the contract |
| Groq | Alternative LLM (`GROQ_API_KEY`) | Same as above when selected | Platform API key | Not verified | High | Same as Anthropic |
| ElevenLabs | TTS voices (`app/integrations/tts/elevenlabs.py`) | Text to be spoken | Platform-level key stored in the DB | Not verified | Medium | |
| Sarvam AI | TTS/STT, Indian languages (`api.sarvam.ai`) | Text/audio | API key | Not verified | Medium | |
| Langfuse | LLM tracing (`app/core/langfuse_config.py`, backend `langfuse`) | Prompts and outputs, if enabled | API keys | Not verified | Medium–High | Check whether it is self-hosted or cloud, and what is redacted before sending |
| Mem0 | Long-term agent memory (`app/memory/mem0_client.py`) | Conversation-derived memories | Depends on mode | Not verified | Medium | Confirm local (Qdrant-backed) vs hosted mode |
| Web search provider | `search_tool` (`SEARCH_API_KEY`) | Search queries | API key | Not verified | Low | Provider not fixed in code |
| Google (Gmail, Drive, Calendar, OAuth) | Mail read/send, cloud files, calendar | Customer mailbox/file access via OAuth | Per-user OAuth tokens (encrypted) | Not verified | High | Scope minimization review recommended |
| Microsoft (Graph / Outlook) | Mail, calendar, admin consent | Mailbox access via OAuth | Per-user/tenant OAuth tokens (encrypted) | Not verified | High | Admin-consent flow hardened (H-1) |
| Xero, Zoho (CRM/Books/Payroll), Salesforce, Square, MYOB | CRM/accounting/payroll integrations | Customer financial, payroll and CRM data | Per-org OAuth tokens (encrypted) | Not verified | High | Payroll data is sensitive personal data |
| Zapier (MCP) | Customer-defined automations | Data passed to Zaps | Per-org credentials | Not verified | Medium | Actions require approval in an earlier turn |
| GorillaDash, Hoops, ProspectConnect, CRM API (`CRM_API_KEY`) | CRM sources/actions | CRM records | API keys | Not verified | Medium | Outbound actions gated (C-1) |
| Twilio, Plivo | Calling, call recordings | Phone numbers, call audio/transcripts | Account credentials. Webhook signatures verified | Not verified | High | Call recordings are sensitive |
| WhatsApp Business (Meta) | Outbound messages (`WHATSAPP_ACCESS_TOKEN`) | Phone numbers, message content | Platform access token | Not verified | Medium | Gated (C-1) |
| SMTP provider (`SMTP_HOST`) | Platform email | Recipients, email content | SMTP credentials | Not verified | Medium | Gated (C-1). Configure SPF/DKIM/DMARC |
| Razorpay | Payments (`RAZORPAY_*`) | Billing data. Card data stays with the provider | API keys, webhook secret | Not verified | Medium | Webhook signature verified |
| Web push (VAPID) | Browser notifications | Notification text | VAPID key pair | n/a | Low | |
| AWS (EC2, S3, KMS) | Hosting, backups | All data | IAM (not in repo) | Not verified | High | IAM, S3 policies and account hardening not reviewed (no access) |
| GitHub (Actions) | Source, CI/CD, deploy over SSH | Source code, deploy key | Repo secrets | Not verified | High | Restrict who can change workflows. Pin actions by SHA (open) |
| Open-source packages (npm, PyPI, Docker Hub images) | Runtime dependencies | n/a | n/a | n/a | High | Dependabot and audits added. Majors outstanding (D-1) |

## Actions

1. For each provider: record trust-page links, certification report dates, the signed DPA,
   the data region, and the sub-processor list. Owner: compliance. Review yearly.
2. Confirm LLM provider data-retention and training terms in writing before production use with customer data.
3. Review OAuth scopes requested for Google and Microsoft against actual features.
4. Inventory which providers receive personal data, for the privacy notice and the record of processing.

# Incident Response Plan

**Status: DRAFT.** Technical playbooks below are based on controls that exist in this
repository. Roles, contacts, legal notification duties and customer commitments must be
completed and approved by the organization. This plan has **not been exercised**.

## 1. Severity levels

| Level | Examples | Response start | Updates |
|---|---|---|---|
| SEV-1 | Confirmed cross-tenant data exposure, credential/secret leak, production compromise, AI agent sending data externally without approval | Immediately | Hourly |
| SEV-2 | Suspected compromise of one account or integration, exploitable vulnerability in production with no evidence of use | Within 4 h | Daily |
| SEV-3 | Vulnerability in a non-exposed component, failed attack attempts, policy breach without data impact | Next business day | Weekly |

## 2. Roles

Incident commander, technical lead, communications lead, legal/privacy contact, scribe.
Contact details are kept outside this repository.

## 3. Phases

1. **Detect & report.** Sources: alerts, backend and agent logs (`RedactingLogger`), the
   failed admin-login log lines, the agent-governance audit trail, customer reports, CI
   security jobs, dependabot alerts. Anyone can raise an incident.
2. **Triage.** Assign a severity, open an incident record, start a timeline.
3. **Contain** (playbooks in §4).
4. **Preserve evidence.** Copy relevant logs and a MongoDB snapshot before changing data.
   Export the audit trail (`AuditTrailService.export`) for affected organizations and run
   `verify` on it.
5. **Eradicate & recover.** Patch, rotate secrets, restore if needed (DISASTER_RECOVERY_PLAN.md).
6. **Notify.** Customers, partners and regulators as required by contract and applicable law.
   Legal must determine the deadlines (for example GDPR Art. 33: 72 hours to the supervisory
   authority where it applies).
7. **Review.** Blameless post-incident review within 10 business days. Track the actions to closure.

## 4. Technical containment playbooks

| Scenario | Containment actions available today |
|---|---|
| Customer account compromised | Revoke the user's sessions (remove the entries from `users.sessions`). Every token with that `jti` stops working in the backend and the python-agent (within 15 s for the agent's cache). Revoke the user's API tokens (`pat_`). Force a password reset |
| Organization compromised / abusive | Suspend the organization. `JwtStrategy` then rejects all its users |
| Platform admin compromised | `POST /auth/admin/logout` as that admin, or increment `tokenVersion` on the `adminaccounts` record. Deactivate the account (this also revokes). Review the admin's audit actions |
| `JWT_SECRET` leaked | Rotate it (signs everyone out). Before rotating, put the old value in `ENCRYPTION_KEY_PREVIOUS` if `ENCRYPTION_KEY` was never set. See SECURITY_CONFIGURATION.md §3 |
| `ENCRYPTION_KEY` leaked | Rotate (new key primary, old key in `ENCRYPTION_KEY_PREVIOUS`), re-encrypt, then revoke and re-connect the affected third-party OAuth grants at each provider, because the stored tokens must be assumed stolen |
| Third-party OAuth token leaked | Disconnect the integration in the app and revoke the grant at the provider (Google, Microsoft, Xero, Zoho, Salesforce, ...) |
| AI agent misuse / prompt injection | Make sure `AI_OUTBOUND_APPROVAL` is on (default). Turn on `AGENT_GOVERNANCE_ENABLED` for stricter ticket approvals. Turn off `DYNAMIC_AGENTS_AUTONOMY_ENABLED`. Review the `ai_action_approvals` collection and the agent monitoring records |
| Provider API key leaked (Anthropic, Groq, SMTP, WhatsApp, Razorpay, …) | Rotate it at the provider, update `.env`, restart, and review provider usage logs for abuse |
| Secret committed to git | Rotate the secret first (history rewriting does not make it secret again), then purge it from history if required. gitleaks in CI detects new occurrences |
| Vulnerable dependency actively exploited | Patch or upgrade. If that isn't possible, block the vulnerable route at Nginx |

## 5. Gaps that limit response today

- No central log aggregation or alerting is defined in this repository. Logs are per container on the host.
- No automated detection of anomalous cross-tenant access.
- Platform admins have no MFA, so a phished admin password is enough to take over an admin account.
- No exercised tabletop. Run one before production and record it below.

## 6. Exercise record

| Date | Scenario | Participants | Findings |
|---|---|---|---|
| — | Not yet performed | — | — |

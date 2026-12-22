# Security assessment: stabilisation changes

This covers the security-relevant parts of the 2026-12 stabilisation work. It is not a full penetration test or audit of the application. The existing security notes are in [docs/security](security).

## What was checked and changed

| Area | Finding | Change | Test |
|---|---|---|---|
| Business Knowledge reaching customers | Documents had no audience. Internal rules, margins and AI instructions could be quoted in customer emails. | Five audiences, filtered **in the search query** (backend and Python), not by prompt. The business profile is split into an internal half and a customer half. If a document cannot be removed from the AI search first, its audience does not change. | `knowledge-access.spec.ts`, `test_knowledge_access.py` |
| Department-restricted knowledge | — | A person's department is read only in their own business. If the person cannot be read, no restricted knowledge is given (fails closed). | the same |
| Call context across customers | Context could be matched by a similar customer name | Only the picked deal or contact id is used, checked to belong to the business | `live-call.spec.ts` |
| Live call takeover | — | Nobody else can resume or add to a call; a reconnect is checked against the call's owner | `live-call.spec.ts` "nobody else can pick up or add to the call" |
| Finance files | The download used the upload's own content type and file name | Content type comes from the extension, the file name is header-safe, and errors end the response | `stored-files.spec.ts` |
| Finance errors | — | An internal service address is never shown in an error | `finance-totals.spec.ts` |
| Margin and vendor-bill findings | Whole-business visibility includes the Revenue & Analytics permission, which does not open Finance | New finance findings are hidden unless the person is owner or admin, or holds Finance (`finance:view`) or Vendor Profitability (`vendors:view`). This is enforced in the database filter (`IntelligenceAccessService`), in the chat context (`chat-context.service.ts`) and in the Python chat tool (`insights_tool.py`). | `insight-access.spec.ts`, `test_insights_tools.py` |
| Quote suggestions | — | Read-only. Only the organisation's own quotations and bills are read. Linking still needs `finance:edit` and a person's confirmation. | `finance-quote-link.spec.ts` (across organisations) |
| Mailbox token | — | The Graph continuation link is followed only on the Graph host, so the token is never sent elsewhere | `test_outlook_paging.py` |
| AI tool governance | Two tools had no classification and fell back to "unknown, external" | Classified as internal and read-only on both sides | Contract tests |
| Payments | Recording a payment is bookkeeping only | No money moves. It needs `finance:edit`, is idempotent by key and is written to the audit trail. | `finance-totals.spec.ts` |

## Rules kept

- No tenant id is hard-coded. Every new query carries the caller's `organizationId`.
- No authentication or authorisation check was weakened. New routes sit inside existing guarded controllers (`JwtAuthGuard`, `RolesGuard`, `@Permission`).
- No email is sent automatically. The email status work changes what is shown, not what is sent.
- No secret was added to code or logs.

## Open items

- `python-agent/.env` is missing on the development machine; the Python service was tested through its test suite only.
- Semgrep in `security.yml` reports findings but does not block (this was already the case). Review and tighten it.
- The installed Python packages differ from the pinned ones (`mcp` 2.x and the Anthropic SDK on httpx 2 locally). Some security tests could not run here; they run in CI on the pinned versions.
- Not done: a penetration test, a dependency upgrade review, and a review of rate limits on the new routes. The new routes are read-only or reuse the controllers' existing limits.

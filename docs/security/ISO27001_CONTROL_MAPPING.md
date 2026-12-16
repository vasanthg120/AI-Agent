# ISO/IEC 27001:2022 Control Mapping

**This is a readiness mapping, not a statement of compliance.** HAIVE AI is not ISO 27001
certified. Certification requires an operating ISMS (clauses 4–10), a Statement of
Applicability, risk assessment and treatment, internal audit, management review and an
accredited certification audit. None of these exist yet as evidence.

Status key:
- **Implemented:** a technical control exists in this repo and has an automated test or verifiable configuration.
- **Partial:** some of the control exists, and the gaps are listed.
- **Planned:** not implemented. A recommendation exists.
- **Org:** an organizational process or policy that the code cannot satisfy. Evidence must come from the organization.

## ISMS clauses 4–10

| Clause | Status | Evidence / gap |
|---|---|---|
| 4 Context, scope | Org | Define ISMS scope (product, hosting, teams) |
| 5 Leadership, policy | Org | Information security policy, roles (CISO or equivalent) |
| 6 Risk assessment & treatment | Partial | SECURITY_AUDIT.md is a technical risk input. A formal risk register, risk owners and a Statement of Applicability are needed |
| 7 Support (competence, awareness, documented information) | Org | Training records, document control |
| 8 Operation | Partial | Fixes tracked in SECURITY_IMPLEMENTATION.md |
| 9 Performance evaluation | Org | Metrics, internal audit, management review |
| 10 Improvement | Org | Nonconformity and corrective-action process |

## Annex A — organizational controls (5.x)

| Control | Status | Evidence / gap |
|---|---|---|
| 5.1 Policies for information security | Org | Not present |
| 5.2–5.4 Roles, segregation, management responsibilities | Org | Platform roles exist in code (super/support admin), but org roles are undefined |
| 5.7 Threat intelligence | Partial | Dependabot and audits (CI, not yet run) |
| 5.9 Inventory of assets | Partial | Component and provider inventory in SECURITY_AUDIT.md §1 and THIRD_PARTY_RISK_REGISTER.md |
| 5.12–5.13 Classification & labelling | Org | No data classification scheme |
| 5.15 Access control | Partial | Tenant scoping, `RolesGuard`, module permissions, read-only support role. No documented access policy |
| 5.16 Identity management | Partial | Session `jti` revocation, admin token versioning. No joiner/mover/leaver process |
| 5.17 Authentication information | Partial | bcrypt, encrypted OAuth tokens, secrets in env. No admin MFA |
| 5.18 Access rights review | Org | No periodic review |
| 5.19–5.22 Supplier security | Partial | THIRD_PARTY_RISK_REGISTER.md. Assurance not verified |
| 5.23 Cloud services | Planned | AWS configuration not reviewed |
| 5.24–5.28 Incident management, evidence | Partial | INCIDENT_RESPONSE_PLAN.md (draft, not exercised). Audit trail with `verify()`/export |
| 5.29–5.30 Continuity / ICT readiness | Partial | DISASTER_RECOVERY_PLAN.md (draft). **Restore not tested** |
| 5.31–5.34 Legal, IP, records, privacy/PII | Org | Privacy assessment, DPAs, retention schedule needed |
| 5.35–5.36 Independent review, compliance | Org | No internal audit or pen test yet |
| 5.37 Documented operating procedures | Partial | `docs/deployment/`, this folder |

## Annex A — people controls (6.x)

| Control | Status | Evidence / gap |
|---|---|---|
| 6.1–6.8 Screening, terms, awareness, discipline, remote work, event reporting | Org | Not evidenced in repo |

## Annex A — physical controls (7.x)

| Control | Status | Evidence / gap |
|---|---|---|
| 7.1–7.14 | Org | Inherited from the hosting provider (AWS) for data centres; assurance **not verified**. Office and endpoint controls are the organization's to evidence |

## Annex A — technological controls (8.x)

| Control | Status | Evidence / gap |
|---|---|---|
| 8.1 User endpoint devices | Org | — |
| 8.2 Privileged access rights | Partial | Admin tokens revocable, 8 h lifetime, login throttled and logged, support admin read-only (tested). **No MFA** |
| 8.3 Information access restriction | Implemented (sampled) | Organization scoping in backend queries, Qdrant filters by user/org, Redis keys scoped. Tenant-isolation specs pass. Not exhaustively proven for every query |
| 8.4 Access to source code | Org | GitHub permissions not reviewed |
| 8.5 Secure authentication | Partial | HS256 pinned, `exp` required, purpose tokens refused, session revocation across services, customer 2FA exists, login throttles. Gaps: per-account lockout (M-3), admin MFA |
| 8.6 Capacity management | Org | — |
| 8.7 Protection against malware | Planned | Uploaded files are not scanned |
| 8.8 Management of technical vulnerabilities | Partial | Audits run, non-breaking fixes applied, CI gates and Dependabot added. Critical advisories open (D-1) |
| 8.9 Configuration management | Partial | Env templates, production startup checks (tested) |
| 8.10 Information deletion | Planned | Retention and deletion schedule not defined. TTLs exist for approvals and monitoring |
| 8.11 Data masking | Partial | `RedactingLogger`. Telemetry excludes message text (tests exist) |
| 8.12 Data leakage prevention | Partial | AI outbound actions need human approval in an earlier turn (tested). SSRF guard |
| 8.13 Information backup | Partial | Nightly encrypted Mongo backup with checksum. Qdrant/files not covered. Restore untested |
| 8.14 Redundancy | Planned | Single host |
| 8.15 Logging | Partial | Application logs, admin login failures, governance audit trail (HMAC chain). No central aggregation |
| 8.16 Monitoring activities | Planned | No alerting defined |
| 8.17 Clock synchronization | Org | Host configuration |
| 8.18 Privileged utility programs | Org | — |
| 8.19 Software installation on operational systems | Partial | Containerized deploys via CI |
| 8.20–8.21 Network security, network services | Partial | Datastores bound to localhost. **No datastore authentication (M-4)** |
| 8.22 Segregation of networks | Partial | Docker network. Restore test uses `--network none` |
| 8.23 Web filtering | Partial | SSRF guard for server-side fetches |
| 8.24 Use of cryptography | Implemented | AES-256-GCM with a keyring and rotation (tested cross-language). TLS at Nginx (not reviewed). Backups SSE-KMS/S3 |
| 8.25–8.29 Secure development lifecycle, testing | Partial | Extensive test suites, security tests added, SAST/secret scan in CI (not yet run). No formal SDLC policy |
| 8.26 Application security requirements | Partial | This audit |
| 8.27 Secure architecture | Partial | Defense in depth (agent re-checks tokens, platform-level approval gate) |
| 8.28 Secure coding | Partial | Query operator guard. DTO validation incomplete |
| 8.30 Outsourced development | Org | — |
| 8.31 Separation of environments | Partial | Test suites use local or throwaway DBs. One spec touches the dev DB (see test report §3.1) |
| 8.32 Change management | Partial | Git and CI. Approval process not documented |
| 8.33 Test information | Partial | Tests use synthetic data |
| 8.34 Protection during audit testing | Implemented | No production systems touched during this audit |

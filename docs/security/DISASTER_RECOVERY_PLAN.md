# Disaster Recovery Plan

**Status: DRAFT. Not validated.** No restore from a real backup has been performed or
recorded. The recovery objectives below are *proposed targets*, not demonstrated capabilities.
This plan becomes valid only after the restore test in §5 passes and is recorded in §7.

## 1. Scope and what is (and is not) backed up

| Data store | Contents | Backed up? | How |
|---|---|---|---|
| MongoDB `agent` database | Users, organizations, CRM, finance, documents metadata, encrypted OAuth tokens, audit logs, AI conversations | **Yes** | `deploy/backup/mongo-backup.sh`, nightly cron at 21:30 server time (per `docs/deployment/AWS-EC2.md` §7.1) |
| Qdrant | Document/knowledge vectors | **No** | Can be rebuilt by re-ingesting source documents (re-embedding takes time and model cost) |
| Redis | BullMQ queues, caches | **No** | Ephemeral. Queued jobs in flight at the time of loss are lost |
| Uploaded files | Depends on storage configuration | **Not assessed** | Confirm where uploads live (local disk vs S3) and add them to scope |
| Secrets (`.env` on EC2) | Keys, including `ENCRYPTION_KEY` | **No (must be held separately)** | Without `ENCRYPTION_KEY` (and previous keys), restored OAuth tokens cannot be decrypted. Keep the keys in a secrets manager or offline vault, never alongside the backups |

Backup handling (as implemented): `mongodump --archive --gzip`, `umask 077`, empty-archive
refusal, SHA-256 sidecar, upload to `BACKUP_BUCKET` with SSE-KMS (`BACKUP_KMS_KEY_ID`) or
SSE-S3. Local copies are kept for 2 days. S3 retention is governed by the bucket's lifecycle
policy, which is **not defined in this repository** and must be confirmed.

## 2. Proposed objectives

| Objective | Proposed target | Basis |
|---|---|---|
| RPO (MongoDB) | 24 hours | Nightly dump. Lower RPO needs a replica set + oplog/point-in-time backups |
| RTO (full service on a new host) | 8 hours | To be measured during the first restore drill |
| RTO (Qdrant rebuild) | Unknown | Depends on document volume. Measure it |

The business must approve these targets. Shorter targets need architectural change (managed
MongoDB with PITR, multi-AZ).

## 3. Roles

| Role | Responsibility |
|---|---|
| Incident commander | Declares the disaster, owns decisions and communication |
| Restore operator | Runs the procedure in §4 |
| Verifier | Independently runs §4 step 6 checks |
| Communications | Customer and stakeholder updates (see INCIDENT_RESPONSE_PLAN.md) |

Names and contact details must be filled in by the organization. They are not stored here.

## 4. Restore procedure (MongoDB)

1. Declare the incident and stop writes (stop the backend and python-agent containers).
2. Choose the backup: the newest archive in `s3://$BACKUP_BUCKET/` taken before the incident
   (for corruption or ransomware, choose one *before* the compromise).
3. Download the archive and its `.sha256`, then verify with `sha256sum -c`.
4. **Rehearse first:** run `deploy/backup/verify-restore.sh <archive>`. It restores into a
   network-isolated throwaway `mongo:7` container and reports collection counts.
5. Restore into the target: `mongorestore --archive=<file> --gzip --drop` against the production
   MongoDB. **This overwrites production data and requires explicit approval from the incident
   commander.**
6. Verify: collection counts match the rehearsal. A test user can log in. An organization's
   integrations still decrypt (proves the keys are correct). The agent-governance audit chain verifies for a sample of organizations (`AuditTrailService.verify`).
7. Restore the secrets (`.env`) from the vault, start the services, and watch error rates.
8. Rebuild Qdrant if lost (re-ingest documents) and record the time taken.
9. Record the event in §7.

## 5. Testing

- **Restore drill:** quarterly at minimum, and after any change to the backup script.
  Use `verify-restore.sh` on the latest S3 archive and record the result in §7.
  A drill passes only when the script prints PASS and the step-6 checks succeed on the
  isolated copy.
- **Full failover drill:** yearly. Rebuild a host from scratch using `docs/deployment/AWS-EC2.md`.

## 6. Known gaps

1. Restore never tested. **Blocks production readiness for DR.**
2. Qdrant and uploaded files are not backed up.
3. RPO of 24 h with a single nightly dump. No point-in-time recovery.
4. S3 lifecycle, versioning and Object Lock (protection against ransomware deleting backups)
   are not configured from this repo. Verify them in AWS.
5. Backups are in the same AWS account as production. Consider a separate account or
   cross-region copy.

## 7. Test record

| Date | Archive | Operator | Result | Duration | Notes |
|---|---|---|---|---|---|
| — | — | — | Not yet performed | — | — |

"""Phase 7.8: what one organization can retrieve, who a manual sync works for,
and that the audit tool only reads.

Search filters are evaluated by Qdrant's own in-memory engine. Embeddings,
reranking, MongoDB, Redis and mailboxes are replaced. No model or network.
"""

import json
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from qdrant_client import QdrantClient  # noqa: E402
from qdrant_client.http import models as qmodels  # noqa: E402

from app.config import settings  # noqa: E402
from app.integrations import crm_mongo_sync  # noqa: E402
from app.memory import working_memory  # noqa: E402
from app.rag import business_sync, hybrid_search, retriever, vector_store  # noqa: E402
from app.routes import sync  # noqa: E402
from app.tools import business_search_tool, registry  # noqa: E402
from scripts import crm_isolation_audit as audit_tool  # noqa: E402

ORG_A, ORG_B = str(ObjectId()), str(ObjectId())
COLLECTION = "phase78"


def _index(rows: list[dict]) -> QdrantClient:
    client = QdrantClient(location=":memory:")
    client.create_collection(COLLECTION, vectors_config=qmodels.VectorParams(size=2, distance=qmodels.Distance.COSINE))
    client.upsert(COLLECTION, points=[qmodels.PointStruct(id=i, vector=[1.0, 0.5], payload=row) for i, row in enumerate(rows, 1)])
    return client


def _point(text, source_type, user_id, organization_id=None, **extra):
    row = {"text": text, "source_type": source_type, "user_id": user_id, "filename": f"{text}.txt", **extra}
    if organization_id:
        row["organization_id"] = organization_id
    return row


class _SearchBase(unittest.TestCase):
    def setUp(self):
        client = _index([
            _point("crm-of-a", "crm_deal", "*", ORG_A),
            _point("crm-of-b", "crm_deal", "*", ORG_B),
            _point("crm-unstamped", "crm_deal", "*"),
            _point("role-doc-of-a", "document", "*", ORG_A),
            _point("role-doc-of-b", "document", "*", ORG_B),
            _point("role-doc-unstamped", "document", "*"),
            _point("upload-of-user-b", "document", "user-b"),
        ])
        self.cache: dict = {}
        patches = [
            patch.object(vector_store, "get_client", return_value=client),
            patch.object(vector_store, "_collection_ready", True),
            patch.object(settings, "qdrant_collection", COLLECTION),
            patch.object(hybrid_search, "embed_one", return_value=[1.0, 0.5]),
            patch.object(hybrid_search, "rerank", side_effect=lambda q, rows, text_key, top_k: rows[:top_k]),
            patch.object(business_search_tool.compression, "compress", side_effect=lambda q, text: text),
            patch.object(business_search_tool.mem0_client, "search", return_value=[]),
            patch.object(registry, "rate_limit_allow", return_value=True),
            patch("app.observability.execution_store.record_tool_execution"),
            patch.object(working_memory, "get_json", side_effect=self.cache.get),
            patch.object(working_memory, "set_json", side_effect=lambda key, value, ttl: self.cache.__setitem__(key, value)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def found(self, name, user_id, organization_id, cached=False) -> set[str]:
        run = working_memory.cached_execute_tool if cached else registry.execute_tool
        reply = run(name, {"query": "anything"}, {"user_id": user_id, "organization_id": organization_id})
        texts = ["crm-of-a", "crm-of-b", "crm-unstamped", "role-doc-of-a", "role-doc-of-b", "role-doc-unstamped", "upload-of-user-b"]
        return {text for text in texts if text in reply}


class SearchIsolationTests(_SearchBase):
    def test_business_search_returns_only_the_callers_organization(self):
        for user in ("user-a", "*"):
            with self.subTest(user=user):
                self.assertEqual(self.found("search_business_context", user, ORG_A), {"crm-of-a", "role-doc-of-a"})

    def test_business_search_without_an_organization_returns_nothing_shared(self):
        for organization_id in (None, ""):
            self.assertEqual(self.found("search_business_context", "*", organization_id), set())
            self.assertEqual(self.found("search_business_context", "user-a", organization_id), set())

    def test_document_search_as_the_shared_id_stays_inside_the_organization(self):
        # The id unattended runs (To-Do, EOD, autonomous) act as when no person is behind them.
        self.assertEqual(self.found("search_documents", "*", ORG_A), {"role-doc-of-a"})
        self.assertEqual(self.found("search_documents", "*", ORG_B), {"role-doc-of-b"})

    def test_document_search_as_the_shared_id_without_an_organization_asks_nothing(self):
        with patch.object(hybrid_search, "search") as search:
            for organization_id in (None, ""):
                self.assertEqual(self.found("search_documents", "*", organization_id), set())
            search.assert_not_called()

    def test_a_persons_own_documents_are_found_as_before(self):
        for organization_id in (ORG_B, None):
            self.assertEqual(self.found("search_documents", "user-b", organization_id), {"upload-of-user-b"})
        self.assertEqual(self.found("search_documents", "user-a", ORG_A), set())

    def test_the_default_filter_for_a_person_is_unchanged(self):
        conditions = {c.key: c.match.value for c in retriever._document_filter("user-1").must}
        self.assertEqual(conditions, {"source_type": "document", "user_id": "user-1"})


class CachedSearchIsolationTests(_SearchBase):
    def test_a_cached_answer_is_never_given_to_another_organization(self):
        for name in ("search_business_context", "search_documents"):
            with self.subTest(tool=name):
                first = self.found(name, "*", ORG_A, cached=True)
                second = self.found(name, "*", ORG_B, cached=True)
                self.assertTrue(first and second)
                self.assertFalse(first & second)
                self.assertEqual(self.found(name, "*", ORG_A, cached=True), first)
                self.assertEqual(self.found(name, "*", None, cached=True), set())

    def test_organization_ids_in_the_tool_input_cannot_choose_the_cache_entry(self):
        self.found("search_business_context", "*", ORG_A, cached=True)
        reply = working_memory.cached_execute_tool(
            "search_business_context",
            {"query": "anything", "_organization_id": ORG_A, "_user_id": "*"},
            {"user_id": "*", "organization_id": ORG_B},
        )
        self.assertNotIn("crm-of-a", reply)


class ManualBusinessSyncTests(unittest.TestCase):
    def setUp(self):
        self.mailboxes = {ORG_A: ["a1", "a2"], ORG_B: ["b1"]}
        self.archived: list[str] = []
        self.queries: list[dict] = []
        self.synced: list[str] = []

        def distinct(field, query):
            self.queries.append(query)
            wanted = query["organizationId"]
            if isinstance(wanted, dict):
                return [u for org, users in self.mailboxes.items() if org not in wanted["$nin"] for u in users]
            return list(self.mailboxes.get(wanted, []))

        db = SimpleNamespace(
            organizations=SimpleNamespace(find=lambda query, projection: [{"_id": o} for o in self.archived]),
            outlook_connections=SimpleNamespace(distinct=distinct),
        )
        patches = [
            patch.object(business_sync, "get_db", return_value=db),
            patch.object(business_sync, "sync_crm", return_value={"contacts": 1}),
            patch.object(business_sync, "sync_outlook_for_user", side_effect=self.synced.append),
            patch.object(settings, "crm_rag_organization_id", ORG_A),
        ]
        self.sync_crm = [p.start() for p in patches][1]
        for p in patches:
            self.addCleanup(p.stop)

    def run_route(self, organization_id):
        return sync.run_sync({"sub": "u", "organizationId": organization_id})

    def test_a_user_syncs_only_their_own_organizations_mailboxes(self):
        result = self.run_route(ORG_B)
        self.assertEqual(self.synced, ["b1"])
        self.assertEqual(result["outlook_users_synced"], 1)
        self.assertEqual([q["organizationId"] for q in self.queries], [ORG_B])

    def test_only_the_configured_organization_can_start_the_crm_index(self):
        self.assertIn("skipped", self.run_route(ORG_B)["crm"])
        self.sync_crm.assert_not_called()
        self.assertEqual(self.run_route(ORG_A)["crm"], {"contacts": 1})
        self.sync_crm.assert_called_once_with()

    def test_a_token_without_an_organization_is_refused(self):
        for user in ({"sub": "u"}, {"sub": "u", "organizationId": ""}):
            with self.assertRaises(HTTPException) as raised:
                sync.run_sync(user)
            self.assertEqual(raised.exception.status_code, 400)
        self.assertEqual(business_sync.sync_for_organization("")["outlook_users_synced"], 0)
        self.sync_crm.assert_not_called()
        self.assertEqual(self.synced, [])

    def test_an_archived_organization_syncs_nothing(self):
        self.archived.append(ORG_A)
        self.run_route(ORG_A)
        self.sync_crm.assert_not_called()
        self.assertEqual(self.synced, [])

    def test_the_scheduler_still_syncs_every_active_organization(self):
        self.archived.append(ORG_B)
        result = business_sync.sync_all()
        self.sync_crm.assert_called_once_with()
        self.assertEqual(sorted(self.synced), ["a1", "a2"])
        self.assertEqual(result, {"crm": {"contacts": 1}, "outlook_users_synced": 2})


class ManualSourceSyncTests(unittest.TestCase):
    def test_another_organizations_data_source_is_not_found(self):
        source_id = ObjectId()
        stored = {"_id": source_id, "organizationId": ORG_B}

        def find_one(query):
            return stored if all(stored.get(k) == v for k, v in query.items()) else None

        db = SimpleNamespace(crm_data_sources=SimpleNamespace(find_one=find_one))
        with patch.object(crm_mongo_sync, "get_db", return_value=db), patch.object(
            crm_mongo_sync, "sync_source"
        ) as run_sync, patch.object(crm_mongo_sync, "discover_source") as discover:
            for route in (sync.run_crm_sync_for_source, sync.discover_crm_source):
                result = route({"dataSourceId": str(source_id)}, {"sub": "u", "organizationId": ORG_A})
                self.assertEqual(result["status"], "error")
            run_sync.assert_not_called()
            discover.assert_not_called()


class _ReadOnlyCollection:
    """Offers find and nothing that writes: any other call fails the test."""

    def __init__(self, rows):
        self.rows = rows
        self.projections: list = []

    def find(self, query=None, projection=None):
        self.projections.append(projection)

        def matches(row):
            for key, wanted in (query or {}).items():
                value = row.get(key)
                if isinstance(wanted, dict):
                    if "$in" in wanted and value not in wanted["$in"]:
                        return False
                    if "$nin" in wanted and value in wanted["$nin"]:
                        return False
                elif value != wanted:
                    return False
            return True

        keep = None if projection is None else set(projection) | {"_id"}
        return [{k: v for k, v in row.items() if keep is None or k in keep} for row in self.rows if matches(row)]


class _ReadOnlyDatabase:
    def __init__(self, **collections):
        self._collections = {name: _ReadOnlyCollection(rows) for name, rows in collections.items()}

    def list_collection_names(self):
        return list(self._collections)

    def __getitem__(self, name):
        return self._collections.setdefault(name, _ReadOnlyCollection([]))

    def __getattr__(self, name):
        return self[name]


def _id(day):
    return ObjectId.from_datetime(datetime.fromisoformat(day).replace(tzinfo=timezone.utc))


class AuditToolTests(unittest.TestCase):
    def setUp(self):
        source_a, source_b = ObjectId(), ObjectId()

        def deal(org, external, source, day="2026-11-20"):
            # A distinct id per row; the date inside it is what the audit reads.
            raw = str(_id(day))[:8] + str(ObjectId())[8:]
            return {"_id": ObjectId(raw), "organizationId": org, "externalId": external,
                    "dataSourceId": str(source), "sourceProvider": "prospectconnect", "name": "PRIVATE-NAME"}

        self.db = _ReadOnlyDatabase(
            organizations=[{"_id": ObjectId(ORG_A)}, {"_id": ObjectId(ORG_B)}],
            crm_data_sources=[{"_id": source_a, "organizationId": ORG_A}, {"_id": source_b, "organizationId": ORG_B}],
            integration_credentials=[{"_id": ObjectId(), "organizationId": ORG_B, "provider": "crm",
                                      "apiKey": "SECRET-KEY", "baseUrl": "https://private-host.example/v1"}],
            crm_deals=[
                deal(ORG_A, "only-a", source_a, "2026-10-20"),
                deal(ORG_B, "only-b", source_b),
                deal(ORG_A, "both", source_a),
                deal(ORG_B, "both", source_b),
                deal(ORG_A, "wrong-source", source_b),
            ],
            crm_quotes=[{"_id": ObjectId(), "organizationId": ORG_A, "dealId": "not-there"}],
        )

        def point(record, organization=None):
            return _point("PRIVATE-TEXT", "crm_deal", "*", organization, record_id=record, synced_at="2026-10-25T00:00:00+00:00")

        self.client = _index([
            point("only-a", ORG_A),
            point("only-b", ORG_A),  # contaminated
            point("both", ORG_A),
            point("nowhere", ORG_A),
            point("only-a"),  # unstamped
            _point("PRIVATE-TEXT", "document", "*"),
        ])

    def run_audit(self, **kwargs):
        return audit_tool.audit(self.db, self.client, COLLECTION, **kwargs)

    def test_it_finds_the_contaminated_unstamped_and_shared_records(self):
        report = self.run_audit()
        checks: dict = {}
        for group in report["searchIndex"]["crmPoints"]:
            for state, count in group["sourceCheck"].items():
                checks[state] = checks.get(state, 0) + count
        self.assertEqual(checks, {
            "source_matches_only_this_organization": 1,
            "SOURCE_IS_ANOTHER_ORGANIZATION": 1,
            "source_shared_with_other_organizations": 1,
            "source_unverifiable": 1,
            "unstamped_source_found": 1,
        })
        self.assertEqual(report["searchIndex"]["sharedDocumentPoints"], {"without_organization": 1})
        self.assertEqual(report["records"]["crm_deals"]["flags"]["data_source_belongs_to_another_organization"], 1)
        self.assertEqual(report["records"]["crm_deals"]["insertedIn"]["2026-09-30_to_2026-11-02"], 1)
        self.assertEqual([g["records"] for g in report["sharedSourceIds"]], [1])
        self.assertEqual(report["references"][0]["target_missing"], 1)
        self.assertEqual(report["credentials"]["legacyCrmConnectionsStoredNow"], 1)
        self.assertEqual(
            {a["action"] for a in report["proposedActions"]},
            {"delete_unstamped_crm_points", "treat_as_incident_then_delete_and_reindex", "verify_against_source_crm",
             "treat_as_incident_review_records", "confirm_each_shared_crm_account"},
        )
        self.assertEqual(report["incomplete"], [])

    def test_the_report_holds_no_ids_names_text_keys_or_hosts(self):
        text = json.dumps(self.run_audit(), default=str)
        for private in (ORG_A, ORG_B, "PRIVATE-NAME", "PRIVATE-TEXT", "SECRET-KEY", "private-host", "only-b"):
            self.assertNotIn(private, text)

    def test_it_never_asks_for_record_text_or_stored_secrets(self):
        self.assertNotIn("text", audit_tool.POINT_FIELDS)
        self.run_audit()
        asked = set().union(*(set(p) for p in self.db.integration_credentials.projections))
        self.assertFalse(asked & {"apiKey", "credentialsEncrypted", "oauthClientSecretEncrypted", "refreshTokenEncrypted"})

    def test_it_changes_nothing_in_the_search_index(self):
        writes = ("upsert", "delete", "set_payload", "overwrite_payload", "delete_payload", "create_collection",
                  "delete_collection", "create_payload_index", "update_vectors")
        patches = [patch.object(self.client, name, side_effect=AssertionError(f"wrote: {name}")) for name in writes]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        before = self.client.count(COLLECTION).count
        self.run_audit()
        self.assertEqual(self.client.count(COLLECTION).count, before)

    def test_an_unread_search_index_is_reported_as_incomplete(self):
        report = audit_tool.audit(self.db, None, COLLECTION)
        self.assertEqual(report["incomplete"], ["search index: not read"])

        class Down:
            def collection_exists(self, name):
                raise ConnectionError("http://user:pass@qdrant.internal")

        report = audit_tool.audit(self.db, Down(), COLLECTION)
        self.assertEqual(report["incomplete"], ["search index: ConnectionError"])


if __name__ == "__main__":
    unittest.main()

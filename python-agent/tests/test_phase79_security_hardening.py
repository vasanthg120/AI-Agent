"""Phase 7.9: the organization a request acts on comes from the verified token.

Covers the /business-knowledge routes (they took organizationId from the body),
the organization-scoped Qdrant delete, and re-asserts the CRM credential, cache
and manual-sync rules from Phases 7.7 and 7.8 so one file shows them together.
Qdrant's own in-memory engine evaluates the filters. No model, network, MongoDB
or Redis.
"""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from qdrant_client import QdrantClient  # noqa: E402
from qdrant_client.http import models as qmodels  # noqa: E402

from app.config import settings  # noqa: E402
from app.integrations import prospectconnect  # noqa: E402
from app.rag import business_sync, vector_store  # noqa: E402
from app.routes import business_knowledge, sync  # noqa: E402
from app.security import assert_organization_matches  # noqa: E402
from scripts import crm_isolation_audit as audit_tool  # noqa: E402

ORG_A, ORG_B = str(ObjectId()), str(ObjectId())
COLLECTION = "phase79"


def _token(organization_id=ORG_A) -> dict:
    return {"sub": "user-1", **({"organizationId": organization_id} if organization_id else {})}


class OrganizationMatchTests(unittest.TestCase):
    def test_same_organization_passes(self):
        assert_organization_matches(ORG_A, _token(ORG_A))

    def test_other_organization_is_refused(self):
        with self.assertRaises(HTTPException) as caught:
            assert_organization_matches(ORG_B, _token(ORG_A))
        self.assertEqual(caught.exception.status_code, 403)

    def test_token_without_organization_fails_closed(self):
        with self.assertRaises(HTTPException) as caught:
            assert_organization_matches(ORG_A, _token(None))
        self.assertEqual(caught.exception.status_code, 403)

    def test_empty_body_organization_is_refused(self):
        with self.assertRaises(HTTPException):
            assert_organization_matches("", _token(ORG_A))


class BusinessKnowledgeRouteTests(unittest.TestCase):
    def test_profile_sync_for_another_organization_writes_nothing(self):
        body = business_knowledge.BusinessProfileSyncRequest(organizationId=ORG_B, text="profile")
        with patch.object(business_knowledge, "delete_by_document_id") as delete, patch.object(
            business_knowledge, "upsert_chunks"
        ) as upsert:
            with self.assertRaises(HTTPException) as caught:
                business_knowledge.sync_business_profile(body, user=_token(ORG_A))
        self.assertEqual(caught.exception.status_code, 403)
        delete.assert_not_called()
        upsert.assert_not_called()

    def test_profile_sync_for_own_organization_still_works(self):
        body = business_knowledge.BusinessProfileSyncRequest(organizationId=ORG_A, text="profile")
        with patch.object(business_knowledge, "delete_by_document_id") as delete, patch.object(
            business_knowledge, "split_text", return_value=["c"]
        ), patch.object(business_knowledge, "embed", return_value=[[0.1, 0.2]]), patch.object(
            business_knowledge, "upsert_chunks"
        ) as upsert:
            result = business_knowledge.sync_business_profile(body, user=_token(ORG_A))
        delete.assert_called_once()
        self.assertEqual(upsert.call_args.kwargs["organization_id"], ORG_A)
        self.assertEqual(result.chunkCount, 1)

    def test_knowledge_chat_for_another_organization_reads_nothing(self):
        body = business_knowledge.BusinessKnowledgeChatRequest(organizationId=ORG_B, question="prices?")
        with patch.object(business_knowledge, "retrieve_business_knowledge") as retrieve, patch.object(
            business_knowledge, "answer_business_question"
        ) as answer:
            with self.assertRaises(HTTPException) as caught:
                business_knowledge.chat_business_knowledge(body, user=_token(ORG_A))
        self.assertEqual(caught.exception.status_code, 403)
        retrieve.assert_not_called()
        answer.assert_not_called()

    def test_knowledge_chat_with_tokenless_organization_fails_closed(self):
        body = business_knowledge.BusinessKnowledgeChatRequest(organizationId=ORG_A, question="prices?")
        with patch.object(business_knowledge, "retrieve_business_knowledge") as retrieve:
            with self.assertRaises(HTTPException):
                business_knowledge.chat_business_knowledge(body, user=_token(None))
        retrieve.assert_not_called()

    def test_discard_is_limited_to_the_callers_organization(self):
        ref = business_knowledge.SourceRef(documentId="doc-1")
        with patch.object(business_knowledge, "delete_by_document_id") as delete:
            business_knowledge.discard_business_document_source(ref, user=_token(ORG_A))
        delete.assert_called_once_with("doc-1", ORG_A)

    def test_discard_without_organization_deletes_nothing(self):
        ref = business_knowledge.SourceRef(documentId="doc-1")
        with patch.object(business_knowledge, "delete_by_document_id") as delete:
            with self.assertRaises(HTTPException) as caught:
                business_knowledge.discard_business_document_source(ref, user=_token(None))
        self.assertEqual(caught.exception.status_code, 400)
        delete.assert_not_called()


class OrganizationScopedDeleteTests(unittest.TestCase):
    def setUp(self):
        self.client = QdrantClient(location=":memory:")
        self.client.create_collection(COLLECTION, vectors_config=qmodels.VectorParams(size=2, distance=qmodels.Distance.COSINE))
        rows = [
            {"document_id": "shared-id", "organization_id": ORG_A},
            {"document_id": "shared-id", "organization_id": ORG_B},
            {"document_id": "shared-id"},
        ]
        self.client.upsert(
            COLLECTION,
            points=[qmodels.PointStruct(id=i, vector=[1.0, 0.5], payload=row) for i, row in enumerate(rows, 1)],
        )
        for p in (
            patch.object(vector_store, "get_client", return_value=self.client),
            patch.object(vector_store, "_collection_ready", True),
            patch.object(settings, "qdrant_collection", COLLECTION),
        ):
            p.start()
            self.addCleanup(p.stop)

    def remaining(self) -> list:
        points, _ = self.client.scroll(COLLECTION, limit=10)
        return sorted(str(p.payload.get("organization_id")) for p in points)

    def test_scoped_delete_leaves_other_organizations_points(self):
        vector_store.delete_by_document_id("shared-id", ORG_A)
        self.assertEqual(self.remaining(), sorted([ORG_B, "None"]))

    def test_unscoped_delete_keeps_the_internal_behavior(self):
        vector_store.delete_by_document_id("shared-id")
        self.assertEqual(self.remaining(), [])


class CrmCredentialRulesTests(unittest.TestCase):
    def test_no_organization_resolves_no_credentials(self):
        for missing in (None, ""):
            self.assertEqual(prospectconnect.resolve_credentials(missing), ("", ""))

    def test_deployment_credentials_only_for_the_configured_organization(self):
        with patch.object(settings, "crm_rag_organization_id", ORG_A), patch.object(
            settings, "crm_base_url", "https://crm.example"
        ), patch.object(settings, "crm_api_key", "k"), patch.object(
            prospectconnect, "resolve_external_credentials", return_value=None
        ):
            self.assertIsNotNone(prospectconnect.deployment_crm_credentials(ORG_A))
            self.assertIsNone(prospectconnect.deployment_crm_credentials(ORG_B))
            self.assertIsNone(prospectconnect.deployment_crm_credentials(None))

    def test_deployment_credentials_unavailable_when_no_organization_is_configured(self):
        with patch.object(settings, "crm_rag_organization_id", ""), patch.object(
            settings, "crm_base_url", "https://crm.example"
        ), patch.object(settings, "crm_api_key", "k"):
            self.assertIsNone(prospectconnect.deployment_crm_credentials(""))
            self.assertIsNone(prospectconnect.deployment_crm_credentials(ORG_A))

    def test_cache_namespace_differs_by_key_and_never_holds_the_key(self):
        a = prospectconnect._cache_namespace("https://crm.example", "key-of-a")
        b = prospectconnect._cache_namespace("https://crm.example", "key-of-b")
        self.assertNotEqual(a, b)
        self.assertNotIn("key-of-a", a)


class ManualSyncRuleTests(unittest.TestCase):
    def test_manual_business_sync_without_organization_is_refused(self):
        with patch.object(sync, "sync_for_organization") as run:
            with self.assertRaises(HTTPException) as caught:
                sync.run_sync(user=_token(None))
        self.assertEqual(caught.exception.status_code, 400)
        run.assert_not_called()

    def test_other_organization_never_starts_the_crm_index(self):
        with patch.object(settings, "crm_rag_organization_id", ORG_A), patch.object(
            business_sync, "sync_crm"
        ) as crm, patch.object(business_sync, "_archived_organization_ids", return_value=[]), patch.object(
            business_sync, "_sync_outlook_connections", return_value=0
        ) as mail:
            business_sync.sync_for_organization(ORG_B)
        crm.assert_not_called()
        self.assertEqual(mail.call_args.args[0]["organizationId"], ORG_B)


class QdrantAuditExtensionTests(unittest.TestCase):
    def setUp(self):
        self.client = QdrantClient(location=":memory:")
        self.client.create_collection(COLLECTION, vectors_config=qmodels.VectorParams(size=2, distance=qmodels.Distance.COSINE))
        self.client.create_collection("legacy_shared", vectors_config=qmodels.VectorParams(size=2, distance=qmodels.Distance.COSINE))
        rows = [
            {"source_type": "crm_deal", "user_id": "*", "organization_id": ORG_A, "record_id": "7", "text": "SECRET-TEXT"},
            {"source_type": "crm_deal", "user_id": "*", "organization_id": ORG_B, "record_id": "7", "text": "SECRET-TEXT"},
            {"source_type": "crm_deal", "user_id": "*", "record_id": "9"},
        ]
        self.client.upsert(
            COLLECTION, points=[qmodels.PointStruct(id=i, vector=[1.0, 0.5], payload=r) for i, r in enumerate(rows, 1)]
        )
        self.client.upsert("legacy_shared", points=[qmodels.PointStruct(id=1, vector=[1.0, 0.5], payload={})])

    def test_reports_collections_counts_and_duplicate_references_without_text(self):
        orgs = type("Orgs", (), {"label": lambda s, o: "ORG" if o else "(none)", "exists": lambda s, o: True})()
        report = audit_tool.audit_search_index(self.client, COLLECTION, {}, orgs)
        self.assertEqual(report["totalPoints"], 3)
        self.assertEqual(report["recordReferencesInSeveralOrganizations"], 1)
        self.assertEqual(report["duplicateRecordReferences"], 1)
        names = {row["name"]: row["points"] for row in audit_tool.list_collections(self.client)}
        self.assertEqual(names, {COLLECTION: 3, "legacy_shared": 1})
        self.assertNotIn("SECRET-TEXT", str(report))

    def test_unreachable_index_is_reported_incomplete(self):
        class Down:
            def collection_exists(self, name):
                raise ConnectionError("http://qdrant.internal key=abc")

        class Db:
            def list_collection_names(self):
                return []

            def __getitem__(self, name):
                raise KeyError(name)

        with patch.object(audit_tool, "Organizations", side_effect=lambda db, show: type("O", (), {"rows": {}})()), patch.object(
            audit_tool, "audit_credentials", return_value={}
        ), patch.object(audit_tool, "audit_records", return_value={}), patch.object(
            audit_tool, "source_ids", return_value={}
        ), patch.object(audit_tool, "audit_shared_source_ids", return_value=[]), patch.object(
            audit_tool, "audit_references", return_value=[]
        ), patch.object(audit_tool, "proposed_actions", return_value=[]):
            report = audit_tool.audit(Db(), Down(), COLLECTION)
        self.assertFalse(report["auditComplete"])
        self.assertEqual(report["incomplete"], ["search index: ConnectionError"])
        self.assertNotIn("abc", str(report))


class CredentialCompareTests(unittest.TestCase):
    def _lookup(self, table):
        return lambda organization_id: table.get(organization_id)

    def test_identical_credentials_match_without_printing_them(self):
        from scripts import crm_credential_compare as compare_tool

        table = {ORG_A: ("https://crm.example", "SECRET-KEY"), ORG_B: ("https://crm.example", "SECRET-KEY")}
        self.assertEqual(compare_tool.compare(ORG_A, ORG_B, self._lookup(table)), "match")

    def test_different_key_or_host_is_no_match(self):
        from scripts import crm_credential_compare as compare_tool

        table = {ORG_A: ("https://crm.example", "k1"), ORG_B: ("https://crm.example", "k2")}
        self.assertEqual(compare_tool.compare(ORG_A, ORG_B, self._lookup(table)), "no-match")
        table = {ORG_A: ("https://one.example", "k"), ORG_B: ("https://two.example", "k")}
        self.assertEqual(compare_tool.compare(ORG_A, ORG_B, self._lookup(table)), "no-match")

    def test_missing_connection_or_failure_is_unavailable_and_leaks_nothing(self):
        from scripts import crm_credential_compare as compare_tool

        self.assertEqual(compare_tool.compare(ORG_A, ORG_B, self._lookup({ORG_A: ("h", "k")})), "unavailable")
        self.assertEqual(compare_tool.compare(ORG_A, ORG_A, self._lookup({ORG_A: ("h", "k")})), "unavailable")
        self.assertEqual(compare_tool.compare("", ORG_B, self._lookup({})), "unavailable")

        def broken(_organization_id):
            raise RuntimeError("key=SECRET-KEY")

        self.assertEqual(compare_tool.compare(ORG_A, ORG_B, broken), "unavailable")

    def test_command_refuses_without_explicit_approval(self):
        from scripts import crm_credential_compare as compare_tool

        with patch.object(compare_tool, "compare") as run:
            code = compare_tool.main(["--org-a", ORG_A, "--org-b", ORG_B])
        self.assertEqual(code, 3)
        run.assert_not_called()

    def test_approved_command_prints_only_the_verdict(self):
        import contextlib
        import io

        from scripts import crm_credential_compare as compare_tool

        out = io.StringIO()
        with patch.object(compare_tool, "compare", return_value="match"), contextlib.redirect_stdout(out):
            code = compare_tool.main(["--org-a", ORG_A, "--org-b", ORG_B, "--approved-in-memory-comparison"])
        self.assertEqual((code, out.getvalue().strip()), (0, "match"))


if __name__ == "__main__":
    unittest.main()

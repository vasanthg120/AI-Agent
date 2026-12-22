"""Pantheras CRM sync, end to end through the real adapter and sync engine.

Two businesses each connect their own Pantheras CRM. The CRM's HTTP API is a
fake that answers only to each business's own key, page by page, exactly in the
shapes the adapter reads (deals under "deal", quotes under "quotes", contacts
under "data" — crm_adapters.PantherasCrmAdapter). MongoDB is real (a throwaway
database per test, dropped afterwards — TEST_MONGODB_URI, default localhost), so
every bulk upsert and query really runs; without a server the tests are skipped. Covers: contacts/deals/quotes stored,
the same record never stored twice, changes picked up, records with no ID
counted as skipped, records deleted in the CRM archived (with its guards),
rejected and unreachable credentials, a failed sync retried, and the two
businesses never mixing.
"""

import sys
import unittest
from pathlib import Path
from unittest import mock

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.integrations import crm_adapters, crm_mongo_sync as sync  # noqa: E402
from tests.mongo_test_db import requires_mongo, throwaway_db  # noqa: E402

ORG_A, ORG_B = "64b000000000000000000a01", "64b000000000000000000b01"
KEYS = {ORG_A: "key-a", ORG_B: "key-b"}
HOST = "https://api.pantheras.example"

# The Pantheras defaults of backend/src/data-sources/provider-catalog.ts.
MAPPINGS = {
    "deals": {
        "externalId": "id", "name": "name", "amount": "monetary_value", "status": "deal_status", "stage": "stage_id",
        "pipeline": "pipeline_id", "closeDate": "expected_closing_date", "owner": "sales_person",
    },
    "quotes": {
        "externalId": "_id", "name": "quote_name", "amount": "quote_amount", "status": "quote_status",
        "approvalStatus": "client_approval_status", "currency": "currency", "number": "ticket_number", "dealRef": "deal",
        "owner": "quote_owner", "ownerName": "quote_owner.name", "customerCompany": "client_details.company_name",
        "customerName": "client_details.name", "customerEmail": "client_details.email", "customerPhone": "client_details.phone",
        "expirationDate": "expiration_date", "createdAt": "date_created",
    },
    "contacts": {"externalId": "id", "name": "name", "email": "email", "phone": "phone", "company": "company_name", "createdAt": "date_created"},
}


def deal(i, value=1000, status="open", close="2026-12-20"):
    return {"id": f"d{i}", "name": f"Deal {i}", "monetary_value": value, "deal_status": status, "stage_id": "s1",
            "pipeline_id": "p1", "expected_closing_date": close, "sales_person": "u9"}


def quote(i, deal_id="d1", approval="pending", status="published"):
    return {"_id": f"q{i}", "quote_name": f"Quote {i}", "quote_amount": 500, "quote_status": status,
            "client_approval_status": approval, "currency": "INR", "ticket_number": f"T-{i}", "deal": {"id": deal_id},
            "quote_owner": {"id": "u9", "name": "Asha"}, "client_details": {"company_name": "Acme", "name": "Ravi", "email": f"c{i}@acme.example"},
            "date_created": "2026-12-01T10:00:00Z"}


def contact(i):
    return {"id": f"c{i}", "first_name": f"Person{i}", "last_name": "X", "email": f"p{i}@x.example", "phone": "1", "date_created": "2026-12-01T00:00:00Z"}


class FakePantheras:
    """Answers only the key it was given; pages exactly as the adapter asks."""

    def __init__(self):
        self.data = {key: {"deals": [], "quotes": [], "contacts": []} for key in KEYS.values()}
        self.fail_with: Exception | None = None
        self.calls: list[tuple[str, str]] = []

    def post_json(self, api_root, api_key, path, payload):
        self.calls.append((api_key, path))
        if self.fail_with:
            raise self.fail_with
        if api_key not in self.data:
            response = requests.Response()
            response.status_code = 401
            raise requests.HTTPError("401 Client Error: Unauthorized", response=response)
        store = self.data[api_key]
        if path == "/deal/getDealsByBusinessId":
            start, size = payload["offset"], payload["page_limit"]
            return {"deal": [dict(r) for r in store["deals"][start:start + size]]}
        if path == "/quotes/getQuotes":
            start, size = payload["startAfter"], payload["limit"]
            return {"quotes": [dict(r) for r in store["quotes"][start:start + size]]}
        if path == "/contact/search/contact":
            start, size = payload["search_after"], payload["limit"]
            return {"data": [dict(r) for r in store["contacts"][start:start + size]]}
        raise AssertionError(f"unexpected path {path}")


@requires_mongo
class PantherasSyncTest(unittest.TestCase):
    def setUp(self):
        self.db = throwaway_db(self)
        self.crm = FakePantheras()
        self.sources = {}
        for org in (ORG_A, ORG_B):
            _id = self.db.crm_data_sources.insert_one(
                {
                    "organizationId": org, "provider": "pantheras", "key": "pantheras", "label": "Pantheras CRM", "status": "active",
                    "isDefault": True, "modules": ["deals", "quotes", "contacts"], "fieldMappings": MAPPINGS,
                    "statusMapping": {"won": ["won"], "lost": ["lost"]}, "sync": {},
                }
            ).inserted_id
            self.sources[org] = _id
        patches = [
            mock.patch.object(sync, "get_db", return_value=self.db),
            mock.patch.object(crm_adapters.pantheras_crm, "post_json", side_effect=self.crm.post_json),
            mock.patch.object(crm_adapters.pantheras_crm, "resolve_external_credentials", side_effect=lambda org: (HOST, KEYS[org]) if org in KEYS else None),
            # Invoices for approved quotes are their own feature, tested elsewhere.
            mock.patch.object(sync, "_draft_invoices_for_newly_approved", lambda *a, **k: None),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def run_sync(self, org):
        return sync.sync_source(self.db.crm_data_sources.find_one({"_id": self.sources[org]}), trigger="manual")

    def records(self, collection, org):
        return list(self.db[collection].find({"organizationId": org, "dataSourceId": str(self.sources[org])}))

    def last_run(self, org):
        return self.db.crm_sync_runs.find_one({"dataSourceId": str(self.sources[org])}, sort=[("startedAt", -1), ("_id", -1)])

    # ---- authentication ----------------------------------------------------------

    def test_successful_authentication_reads_with_the_businesss_own_key(self):
        self.crm.data["key-a"]["deals"] = [deal(1)]
        result = self.run_sync(ORG_A)
        self.assertEqual(result["status"], "ok")
        self.assertTrue(self.crm.calls)
        self.assertEqual({key for key, _ in self.crm.calls}, {"key-a"})

    def test_invalid_credentials_are_reported_as_auth_and_nothing_is_stored(self):
        KEYS_BAD = {ORG_A: "revoked-key"}
        with mock.patch.object(crm_adapters.pantheras_crm, "resolve_external_credentials", side_effect=lambda org: (HOST, KEYS_BAD[org])):
            result = self.run_sync(ORG_A)
        self.assertEqual((result["status"], result["errorKind"]), ("error", "auth"))
        source = self.db.crm_data_sources.find_one({"_id": self.sources[ORG_A]})
        self.assertEqual(source["sync"]["lastErrorKind"], "auth")
        self.assertNotIn("revoked-key", source["sync"]["lastErrorDetail"])
        self.assertEqual(self.last_run(ORG_A)["status"], "error")
        self.assertEqual(self.records("crm_deals", ORG_A), [])

    def test_missing_credentials_are_an_auth_failure_not_a_fallback(self):
        with mock.patch.object(crm_adapters.pantheras_crm, "resolve_external_credentials", return_value=None):
            result = self.run_sync(ORG_A)
        self.assertEqual(result["errorKind"], "auth")
        self.assertEqual(self.crm.calls, [])

    def test_connection_failure_is_reported_as_unreachable(self):
        self.crm.fail_with = requests.ConnectionError("Max retries exceeded: connection refused")
        result = self.run_sync(ORG_A)
        self.assertEqual((result["status"], result["errorKind"]), ("error", "unreachable"))

    def test_a_failed_sync_is_retried_and_then_succeeds(self):
        self.crm.data["key-a"]["deals"] = [deal(1)]
        self.crm.fail_with = requests.Timeout("Read timed out")
        self.assertEqual(self.run_sync(ORG_A)["status"], "error")
        self.crm.fail_with = None
        self.assertEqual(self.run_sync(ORG_A)["status"], "ok")
        runs = [r["status"] for r in self.db.crm_sync_runs.find({"dataSourceId": str(self.sources[ORG_A])})]
        self.assertEqual(runs, ["error", "ok"])
        source = self.db.crm_data_sources.find_one({"_id": self.sources[ORG_A]})
        self.assertEqual(source["sync"]["lastStatus"], "ok")
        self.assertNotIn("lastError", source["sync"])
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 1)

    # ---- records -----------------------------------------------------------------

    def test_contacts_are_stored_with_a_full_name(self):
        self.crm.data["key-a"]["contacts"] = [contact(1), contact(2)]
        self.run_sync(ORG_A)
        names = sorted(c["name"] for c in self.records("crm_contacts", ORG_A))
        self.assertEqual(names, ["Person1 X", "Person2 X"])
        self.assertTrue(all(c["sourceProvider"] == "pantheras" for c in self.records("crm_contacts", ORG_A)))

    def test_deals_are_stored_with_status_value_and_close_date(self):
        self.crm.data["key-a"]["deals"] = [deal(1, 2500), deal(2, 900, status="won")]
        self.run_sync(ORG_A)
        by_id = {d["externalId"]: d for d in self.records("crm_deals", ORG_A)}
        self.assertEqual((by_id["d1"]["dealStatus"], by_id["d1"]["monetaryValue"], by_id["d1"]["expectedClosingDate"]), ("open", 2500.0, "2026-12-20"))
        self.assertEqual(by_id["d2"]["dealStatus"], "won")

    def test_quotations_are_stored_and_linked_to_their_deal(self):
        self.crm.data["key-a"]["deals"] = [deal(1)]
        self.crm.data["key-a"]["quotes"] = [quote(1, "d1")]
        self.run_sync(ORG_A)
        [q] = self.records("crm_quotes", ORG_A)
        [d] = self.records("crm_deals", ORG_A)
        self.assertEqual((q["quoteNumber"], q["quoteAmount"], q["clientApprovalStatus"]), ("T-1", 500.0, "pending"))
        self.assertEqual(q["dealId"], str(d["_id"]))
        self.assertEqual(q["clientDetails"]["email"], "c1@acme.example")

    def test_the_same_record_is_never_stored_twice(self):
        self.crm.data["key-a"]["deals"] = [deal(1)]
        self.crm.data["key-a"]["contacts"] = [contact(1)]
        self.run_sync(ORG_A)
        self.run_sync(ORG_A)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 1)
        self.assertEqual(len(self.records("crm_contacts", ORG_A)), 1)

    def test_changes_in_the_crm_update_the_stored_record(self):
        self.crm.data["key-a"]["deals"] = [deal(1, 1000)]
        self.run_sync(ORG_A)
        self.crm.data["key-a"]["deals"] = [deal(1, 4000, status="won")]
        self.run_sync(ORG_A)
        [d] = self.records("crm_deals", ORG_A)
        self.assertEqual((d["monetaryValue"], d["dealStatus"]), (4000.0, "won"))
        self.assertIn("closedAt", d)  # turned won after it was first stored

    def test_records_without_an_id_are_counted_and_explained(self):
        nameless = deal(3)
        del nameless["id"]
        self.crm.data["key-a"]["deals"] = [deal(1), nameless]
        result = self.run_sync(ORG_A)
        self.assertEqual(result["status"], "ok")
        run = self.last_run(ORG_A)
        self.assertEqual(run["failed"], 1)
        self.assertEqual(run["failures"][0]["module"], "deals")
        self.assertIn("'id'", run["failures"][0]["reason"])
        self.assertEqual(run["failures"][0]["record"], "Deal 3")
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 1)

    # ---- deletions ----------------------------------------------------------------------

    def test_a_record_deleted_in_the_crm_is_archived_and_leaves_the_live_data(self):
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 21)]
        self.run_sync(ORG_A)
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 20)]  # d20 deleted in Pantheras
        self.run_sync(ORG_A)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 19)
        [archived] = list(self.db.crm_archived_records.find({"organizationId": ORG_A}))
        self.assertEqual((archived["externalId"], archived["reason"], archived["collection"]), ("d20", "deleted_in_crm", "crm_deals"))
        self.assertEqual(archived["record"]["name"], "Deal 20")
        self.assertEqual(self.last_run(ORG_A)["removed"], {"deals": 1})

    def test_an_empty_answer_never_removes_anything(self):
        self.crm.data["key-a"]["deals"] = [deal(1), deal(2)]
        self.run_sync(ORG_A)
        self.crm.data["key-a"]["deals"] = []
        self.run_sync(ORG_A)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 2)
        self.assertEqual(self.db.crm_archived_records.count_documents({}), 0)

    def test_an_unexpectedly_large_drop_is_left_for_a_person_to_check(self):
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 101)]
        self.run_sync(ORG_A)
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 51)]  # half gone at once
        self.run_sync(ORG_A)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 100)
        self.assertIn("more than expected", " ".join(self.last_run(ORG_A)["notes"]))

    def test_a_read_cut_short_by_its_page_limit_removes_nothing(self):
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 6)]
        self.run_sync(ORG_A)
        self.crm.data["key-a"]["deals"] = [deal(i) for i in range(1, 5)]
        with mock.patch.object(crm_adapters, "MAX_PAGES", 1), mock.patch.object(crm_adapters, "PAGE_SIZE", 4):
            self.run_sync(ORG_A)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 5)

    # ---- tenants ---------------------------------------------------------------------------

    def test_two_businesses_never_mix(self):
        self.crm.data["key-a"]["deals"] = [deal(1, 111)]
        self.crm.data["key-b"]["deals"] = [deal(1, 222), deal(2, 333)]  # same CRM id "d1" in both
        self.crm.data["key-b"]["contacts"] = [contact(7)]
        self.run_sync(ORG_A)
        self.run_sync(ORG_B)
        self.assertEqual([d["monetaryValue"] for d in self.records("crm_deals", ORG_A)], [111.0])
        self.assertEqual(sorted(d["monetaryValue"] for d in self.records("crm_deals", ORG_B)), [222.0, 333.0])
        self.assertEqual(self.records("crm_contacts", ORG_A), [])
        # B's deletions never touch A, even when A's d1 shares its id.
        self.crm.data["key-b"]["deals"] = [deal(2, 333)]
        self.run_sync(ORG_B)
        self.assertEqual(len(self.records("crm_deals", ORG_A)), 1)
        self.assertEqual(self.db.crm_archived_records.count_documents({"organizationId": ORG_A}), 0)


if __name__ == "__main__":
    unittest.main()

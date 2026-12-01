"""One organization can never read another's CRM, from a chat tool, a
background workflow or a scheduled job.

Two organizations each have their own CRM connection, and the deployment also
has a static CRM_BASE_URL/CRM_API_KEY. Everything is real from the caller down
to the outgoing HTTP request, which is recorded instead of sent. The credential
store is an in-memory collection that answers exactly the query it is given, so
a lookup without an organization filter would return the first row, as MongoDB
would. No model, network, Redis or MongoDB.
"""

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jwt  # noqa: E402

from app.agent import todo_eod  # noqa: E402
from app.config import settings  # noqa: E402
from app.integrations import crm_adapters, gorilladash, prospectconnect, zapier_mcp  # noqa: E402
from app.memory import integration_store  # noqa: E402
from app.rag import business_sync  # noqa: E402
from app.tools import registry  # noqa: E402
from app.workflows import definitions, engine  # noqa: E402

ORG_A, ORG_B, ORG_NONE = "org-a", "org-b", "org-without-crm"
HOSTS = {ORG_A: "https://crm.a.example", ORG_B: "https://crm.b.example"}
KEYS = {ORG_A: "key-of-a", ORG_B: "key-of-b"}
DEPLOYMENT_HOST, DEPLOYMENT_KEY = "https://crm.deployment.example", "key-of-deployment"
CRM_TOOLS = {
    "crm_contact": {"action": "list"},
    "crm_deal": {},
    "crm_note": {"contact_id": "c1"},
    "crm_tag": {},
    "crm_account": {},
    "crm_product": {},
    "crm_quote": {},
}


class _Credentials:
    """B is stored first: an unscoped query returns B's."""

    def __init__(self):
        self.queries: list[dict] = []
        self.rows = [
            {"provider": "crm", "organizationId": org, "apiKey": KEYS[org], "baseUrl": HOSTS[org]}
            for org in (ORG_B, ORG_A)
        ]

    def find_one(self, query, *args, **kwargs):
        self.queries.append(dict(query))
        return next((row for row in self.rows if all(row.get(k) == v for k, v in query.items())), None)


class _Base(unittest.TestCase):
    def setUp(self):
        self.store = _Credentials()
        self.requests: list[tuple[str, str]] = []

        def send(url, headers=None, **kwargs):
            self.requests.append((url, (headers or {}).get("Authorization", "")))
            return SimpleNamespace(
                raise_for_status=lambda: None, status_code=200, text="{}",
                json=lambda: {"data": [], "deal": [], "quotes": [], "count": 0},
            )

        db = SimpleNamespace(integration_credentials=self.store)
        patches = [
            patch.object(integration_store, "get_db", return_value=db),
            patch.object(prospectconnect.requests, "post", side_effect=send),
            patch.object(prospectconnect.requests, "get", side_effect=send),
            patch.object(prospectconnect.cache, "get_json", return_value=None),
            patch.object(prospectconnect.cache, "set_json"),
            patch.object(settings, "crm_base_url", DEPLOYMENT_HOST),
            patch.object(settings, "crm_api_key", DEPLOYMENT_KEY),
            patch.object(settings, "crm_rag_organization_id", ""),
            patch.object(registry, "rate_limit_allow", return_value=True),
            patch("app.observability.execution_store.record_tool_execution"),
            patch("app.memory.working_memory.get_json", return_value=None),
            patch("app.memory.working_memory.set_json"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def assert_only(self, organization_id):
        """Every request went to this organization's CRM, with its own key."""
        self.assertTrue(self.requests, "no CRM request was made")
        for url, key in self.requests:
            self.assertTrue(url.startswith(HOSTS[organization_id] + "/"), url)
            self.assertEqual(key, KEYS[organization_id])


class CredentialResolutionTests(_Base):
    def test_no_organization_reads_no_stored_credential_at_all(self):
        for organization_id in (None, ""):
            self.assertIsNone(integration_store.get_api_key("crm", organization_id))
            self.assertIsNone(integration_store.get_base_url("crm", organization_id))
            self.assertIsNone(integration_store.get_credentials("crm", organization_id))
        self.assertIsNone(integration_store.get_api_key("crm"))
        self.assertEqual(self.store.queries, [])

    def test_no_organization_resolves_to_no_crm(self):
        for organization_id in (None, ""):
            self.assertEqual(prospectconnect.resolve_credentials(organization_id), ("", ""))
            self.assertIsNone(prospectconnect.resolve_external_credentials(organization_id))

    def test_each_organization_resolves_to_its_own_connection(self):
        for org in (ORG_A, ORG_B):
            self.assertEqual(prospectconnect.resolve_credentials(org), (HOSTS[org], KEYS[org]))
        self.assertTrue(all(q.get("organizationId") for q in self.store.queries))

    def test_an_organization_without_a_crm_gets_the_built_in_one_as_itself(self):
        root, key = prospectconnect.resolve_credentials(ORG_NONE, "user-1")
        self.assertEqual(root, f"{settings.backend_url}/crm")
        claims = jwt.decode(key.removeprefix("Bearer "), settings.jwt_secret, algorithms=["HS256"])
        self.assertEqual(claims["organizationId"], ORG_NONE)

    def test_other_integrations_fail_closed_too(self):
        self.assertIsNone(zapier_mcp.connection_token(None))
        self.assertIsNone(gorilladash.credentials_for(None))
        self.assertEqual(self.store.queries, [])

    def test_a_crm_data_source_with_no_organization_syncs_nothing(self):
        adapter = crm_adapters.ProspectConnectAdapter({"_id": "s", "organizationId": "", "provider": "prospectconnect"})
        with self.assertRaises(crm_adapters.AdapterError):
            adapter._credentials()
        own = crm_adapters.ProspectConnectAdapter({"_id": "s", "organizationId": ORG_A, "provider": "prospectconnect"})
        self.assertEqual(own._credentials(), (HOSTS[ORG_A], KEYS[ORG_A]))


class CrmToolTests(_Base):
    def test_every_crm_tool_reaches_only_the_callers_crm(self):
        for org in (ORG_A, ORG_B):
            for name, tool_input in CRM_TOOLS.items():
                with self.subTest(organization=org, tool=name):
                    self.requests.clear()
                    registry.execute_tool(name, tool_input, {"organization_id": org, "user_id": "u"})
                    self.assert_only(org)

    def test_no_crm_tool_sends_anything_without_an_organization(self):
        for name, tool_input in CRM_TOOLS.items():
            with self.subTest(tool=name):
                reply = registry.execute_tool(name, tool_input, {"organization_id": None, "user_id": "u"})
                self.assertEqual(reply, "No organization context available.")
        self.assertEqual(self.requests, [])


def _scripted_planner(calls: list[tuple[str, dict]], replies: list[str]):
    """A fake model: asks for `calls` once, then answers. Records tool replies."""

    def call_llm(messages, **kwargs):
        done = [m for m in messages if m.get("type") == "function_call_output"]
        if not done:
            return [
                {"type": "function_call", "name": name, "arguments": json.dumps(args), "call_id": f"call-{i}"}
                for i, (name, args) in enumerate(calls)
            ], "anthropic"
        replies.extend(str(m.get("output")) for m in done)
        return [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "found"}]}], "anthropic"

    return call_llm


class BackgroundWorkflowTests(_Base):
    """todo_agent and eod_agent, from the workflow engine down."""

    def setUp(self):
        super().setUp()
        self.replies: list[str] = []
        self.synthesis: list[dict] = []
        self.notified: list[str] = []

        def synthesize(messages, **kwargs):
            self.synthesis.append(kwargs)
            return [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "report"}]}]

        patches = [
            patch.object(todo_eod.anthropic_client, "call", side_effect=synthesize),
            patch.object(definitions, "extract_report_structure", return_value={"tasks": [], "summary": ""}),
            patch.object(definitions, "notify", side_effect=lambda user_id, **kw: self.notified.append(user_id)),
            # One source, so the scripted model runs once.
            patch.object(todo_eod, "_TODO_SOURCES", {"crm": "check"}),
            patch.object(todo_eod, "_EOD_SOURCES", {"crm": "check"}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def run_workflow(self, name, context, calls=(("crm_deal", {}),)):
        with patch("app.agent.graph.call_llm", side_effect=_scripted_planner(list(calls), self.replies)):
            return engine.run_workflow(name, context)

    def test_each_run_reads_only_its_own_organizations_crm(self):
        for name in ("todo_agent", "eod_agent"):
            for org in (ORG_A, ORG_B):
                with self.subTest(workflow=name, organization=org):
                    self.requests.clear()
                    self.synthesis.clear()
                    result = self.run_workflow(name, {"user_id": f"user-of-{org}", "organization_id": org})
                    self.assertEqual(result["reply"], "report")
                    self.assert_only(org)
                    self.assertEqual(self.synthesis[0]["organization_id"], org)

    def test_a_run_without_an_organization_reaches_no_crm(self):
        for name in ("todo_agent", "eod_agent"):
            with self.subTest(workflow=name):
                self.replies.clear()
                self.run_workflow(name, {"user_id": "someone"})
                self.assertEqual(self.replies, ["No organization context available."])
        self.assertEqual(self.requests, [])
        self.assertEqual(self.store.queries, [])

    def test_unattended_research_cannot_write(self):
        calls = [
            ("crm_contact", {"action": "upsert", "email": "x@example.test"}),
            ("send_email", {"to": "x@example.test", "subject": "s", "body": "b"}),
        ]
        with patch.object(todo_eod, "SPECIALISTS", {"crm": {"system_prompt": "", "tools": [c[0] for c in calls]}}):
            self.run_workflow("todo_agent", {"user_id": "u", "organization_id": ORG_A}, calls)
        self.assertEqual(len(self.replies), 2)
        for reply in self.replies:
            self.assertIn("is not permitted", reply)
        self.assertEqual(self.requests, [])

    def test_the_workflow_route_takes_the_organization_from_the_token_only(self):
        from app.routes import workflows

        with patch.object(workflows, "run_workflow", return_value={}) as run:
            workflows.run(
                "todo_agent",
                workflows.RunWorkflowRequest(context={"organization_id": ORG_B, "user_id": "victim"}),
                {"sub": "user-a", "organizationId": ORG_A},
            )
        self.assertEqual(run.call_args.args[1], {"organization_id": ORG_A, "user_id": "user-a"})


class ScheduledIndexSyncTests(_Base):
    """The search-index job: the one caller that has no user behind it."""

    def sync(self):
        with patch.object(business_sync.embeddings, "embed", return_value=[]), patch.object(
            business_sync.vector_store, "upsert_points"
        ):
            return business_sync.sync_crm()

    def test_it_reads_nothing_without_a_configured_organization(self):
        self.assertIn("skipped", self.sync())
        self.assertEqual((self.requests, self.store.queries), ([], []))

    def test_it_reads_the_configured_organizations_own_connection_never_anothers(self):
        with patch.object(settings, "crm_rag_organization_id", ORG_A):
            self.sync()
        self.assert_only(ORG_A)

    def test_the_deployment_crm_is_used_only_for_the_organization_it_is_configured_for(self):
        # Another organization's connection is stored; before the fix an
        # unscoped lookup would have indexed it as this organization's.
        with patch.object(settings, "crm_rag_organization_id", ORG_NONE):
            self.sync()
        self.assertTrue(self.requests)
        for url, key in self.requests:
            self.assertTrue(url.startswith(DEPLOYMENT_HOST + "/"), url)
            self.assertEqual(key, DEPLOYMENT_KEY)
        with patch.object(settings, "crm_rag_organization_id", ORG_NONE):
            self.assertIsNone(prospectconnect.deployment_crm_credentials(ORG_A))
            self.assertIsNone(prospectconnect.deployment_crm_credentials(None))


class ManualSyncRouteTests(unittest.TestCase):
    def test_a_signed_in_user_syncs_and_sees_only_their_own_sources(self):
        from app.integrations import crm_mongo_sync
        from app.routes import sync

        seen: list = []
        with patch.object(
            crm_mongo_sync, "_syncable_sources",
            side_effect=lambda org=None: seen.append(org) or [{"_id": f"source-of-{org}", "organizationId": org}],
        ), patch.object(crm_mongo_sync, "_due", return_value=True), patch.object(
            crm_mongo_sync, "sync_source", return_value={"status": "ok"}
        ):
            result = sync.run_crm_deal_sync({"sub": "u", "organizationId": ORG_A})
        self.assertEqual(list(result), [f"source-of-{ORG_A}"])
        self.assertEqual(seen, [ORG_A])
        self.assertEqual(crm_mongo_sync.sync_due_for_org(""), {})


if __name__ == "__main__":
    unittest.main()

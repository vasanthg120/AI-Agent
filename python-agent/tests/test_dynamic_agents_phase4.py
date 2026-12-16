"""Phase 4.1 and 4.2: the capability registry, discovery and specialist
profiles.

No LLM, Mongo or network calls: connection checks and the user's access are
always supplied by the test.

    .venv/Scripts/python.exe -m unittest tests.test_dynamic_agents_phase4
"""

import sys
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.dynamic import availability, capabilities, specialist_profiles, tool_policy  # noqa: E402
from app.agent.dynamic.capabilities import Capability, CapabilityError, CapabilityRegistry  # noqa: E402
from app.agent.dynamic.specialist_profiles import ProfileError, ProfileRegistry, SpecialistProfile  # noqa: E402
from app.tools.registry import TOOL_DEFINITIONS  # noqa: E402

ALL_TOOLS = tool_policy.permitted_tools(None)
FULL = availability.UserAccess("full")
ORG = "a" * 24
OTHER_ORG = "b" * 24


def connected(*unavailable, unverified=()):
    """Every connection check passes except the named tools."""
    def probe_for(tool):
        if tool in unavailable:
            return lambda o, u: (availability.UNAVAILABLE, f"{tool} isn't connected")
        if tool in unverified:
            def broken(o, u):
                raise RuntimeError("secret-connection-string")
            return broken
        return lambda o, u: (availability.OK, "")

    return patch.dict(availability.PROBES, {tool: probe_for(tool) for tool in availability.PROBES})


def discover(scope=ALL_TOOLS, *, organization_id=ORG, access=FULL, overrides=None, registry=None, profiles=None):
    catalog = availability.discover(
        organization_id, "u1", list(scope), settings_overrides=overrides, registry=registry, access=access
    )
    return specialist_profiles.discover(catalog, settings_overrides=overrides, registry=profiles)


def capability(cid="sample_cap", **fields):
    return Capability(**{
        "id": cid, "name": cid.replace("_", " "), "description": "d", "agent_role": "r",
        "task_types": ("lookup",), **fields,
    })


def profile(pid="sample", capability_ids=("crm_records",), **fields):
    return SpecialistProfile(**{
        "id": pid, "name": f"{pid} specialist", "role": "r", "description": "d", "capabilities": capability_ids,
        "input_requirements": "i", "output_format": "o", "instructions": "n", **fields,
    })


# ---- 4.1: registry -------------------------------------------------------------


class CapabilityRegistrationTests(unittest.TestCase):
    def test_register_get_update_disable_and_enable(self):
        registry = CapabilityRegistry()
        registry.register(capability(tools=("crm_deal",)))
        self.assertEqual(registry.get("sample_cap").version, 1)
        registry.update(capability(tools=("crm_deal", "crm_quote"), version=2))
        self.assertEqual(registry.get("sample_cap").tools, ("crm_deal", "crm_quote"))
        registry.disable("sample_cap")
        self.assertEqual(registry.get("sample_cap").status, "disabled")
        registry.enable("sample_cap")
        self.assertEqual(registry.get("sample_cap").status, "available")

    def test_duplicate_ids_and_names_are_refused(self):
        registry = CapabilityRegistry((capability(),))
        with self.assertRaisesRegex(CapabilityError, "already registered"):
            registry.register(capability(name="another name"))
        with self.assertRaisesRegex(CapabilityError, "already registered"):
            registry.register(capability("other_cap", name="Sample Cap"))
        self.assertEqual(len(registry.all()), 1)

    def test_an_update_needs_a_higher_version_and_an_existing_entry(self):
        registry = CapabilityRegistry((capability(),))
        with self.assertRaisesRegex(CapabilityError, "must be above 1"):
            registry.update(capability())
        with self.assertRaisesRegex(CapabilityError, "not registered"):
            registry.update(capability("missing_cap", version=2))

    def test_invalid_definitions_are_refused(self):
        invalid = {
            "bad id": capability("Bad Id"),
            "no description": capability(description=" "),
            "no task types": capability(task_types=()),
            "tools not a tuple": capability(tools=["crm_deal"]),
            "unknown tool": capability(tools=("delete_everything",)),
            "write tool": capability(tools=("send_email",)),
            "memory write": capability(tools=("remember",)),
            "generic integration write": capability(tools=("integration_execute",)),
            "repeated tool": capability(tools=("crm_deal", "crm_deal")),
            "bad permission": capability(required_permissions=("admin",)),
            "bad scope": capability(organization_scope={"org"}),
            "bad constraint": capability(constraints=(("max_money", 5),)),
            "bad status": capability(status="maybe"),
            "unsupported with a tool": capability(status="unsupported", unsupported_reason="x", tools=("crm_deal",)),
            "unsupported without a reason": capability(status="unsupported"),
            "bad version": capability(version=0),
        }
        for label, definition in invalid.items():
            with self.subTest(label), self.assertRaises(CapabilityError):
                CapabilityRegistry((definition,))

    def test_builtins_only_name_grantable_registered_tools_with_a_connection_check(self):
        registered = {d["name"] for d in TOOL_DEFINITIONS}
        for item in capabilities.registry.all():
            for tool in item.tools:
                with self.subTest(capability=item.id, tool=tool):
                    self.assertIn(tool, registered)
                    self.assertTrue(tool_policy.is_grantable(tool))
                    self.assertIn(tool, availability.PROBES)

    def test_a_new_capability_and_specialist_need_no_other_change(self):
        registry = CapabilityRegistry(capabilities.BUILTIN_CAPABILITIES)
        registry.register(capability("pricing_review", tools=("crm_product",)))
        profiles = ProfileRegistry((profile("pricing", ("pricing_review",)),), registry)
        with connected():
            catalog = discover(registry=registry, profiles=profiles)
        self.assertEqual(catalog.specialists["pricing"].tools, ("crm_product",))


class CapabilityDiscoveryTests(unittest.TestCase):
    def test_everything_connected_is_available_except_what_no_tool_can_do(self):
        with connected():
            catalog = discover()
        self.assertTrue(catalog.get("crm_records").available)
        invoices = catalog.get("invoice_payment_status")
        self.assertFalse(invoices.available)
        self.assertEqual(invoices.code, availability.UNSUPPORTED)

    def test_the_real_checks_never_count_sample_data_sources(self):
        # No patching: these two answer without reading anything.
        for tool in ("web_search", "employee_lookup"):
            with self.subTest(tool):
                self.assertEqual(availability.check_tool(tool, ORG, "u1")[0], availability.UNAVAILABLE)

    def test_a_missing_integration_removes_the_tool_and_says_why(self):
        with connected("gorilladash_lookup", "gorilladash_action"):
            catalog = discover()
        state = catalog.get("gorilladash_data")
        self.assertFalse(state.available)
        self.assertEqual(state.code, availability.NOT_CONNECTED)
        self.assertIn("isn't connected", state.reason)
        self.assertNotIn("gorilladash_lookup", catalog.tool_scope)
        self.assertIn("gorilladash_lookup", catalog.removed_tools)

    def test_one_connected_tool_keeps_a_capability_with_only_that_tool(self):
        with connected("gmail_lookup"):
            catalog = discover()
        # zoho_mail_lookup is probed separately and is not what this test connects, so it stays listed.
        self.assertEqual(catalog.get("email_reading").tools, ("outlook_lookup", "zoho_mail_lookup"))

    def test_a_failing_check_is_unverified_never_connected_and_leaks_nothing(self):
        with connected(unverified=("crm_source_records",)):
            catalog = discover()
        state = catalog.get("connected_data_sources")
        self.assertTrue(state.unverified)
        with connected(unverified=("crm_source_records",)), self.assertLogs(availability.logger) as logs:
            status, reason = availability.check_tool("crm_source_records", ORG, "u1")
        self.assertEqual(status, availability.UNVERIFIED)
        self.assertNotIn("secret", reason + " ".join(logs.output))

    def test_discovery_only_ever_narrows_the_request_scope(self):
        with connected():
            catalog = discover(["crm_deal", "search_documents"])
        self.assertEqual(set(catalog.tool_scope), {"crm_deal", "search_documents"})
        self.assertEqual(catalog.get("crm_records").code, availability.OUT_OF_SCOPE)
        self.assertEqual(catalog.get("sales_pipeline").tools, ("crm_deal",))

    def test_a_permission_list_without_the_permission_withholds_the_capability_and_its_tools(self):
        access = availability.UserAccess("permissions", frozenset({"ai_agent:create", "email:view"}))
        with connected():
            catalog = discover(access=access)
        self.assertEqual(catalog.get("crm_records").code, availability.NOT_PERMITTED)
        self.assertTrue(catalog.get("email_reading").available)
        for tool in ("crm_contact", "crm_deal", "crm_quote", "crm_create_task"):
            self.assertNotIn(tool, catalog.tool_scope)
        self.assertIn("outlook_lookup", catalog.tool_scope)

    def test_viewing_alone_doesnt_allow_preparing_a_change(self):
        access = availability.UserAccess("permissions", frozenset({"customers:view"}))
        with connected():
            catalog = discover(access=access)
        self.assertEqual(catalog.get("crm_task_preview").code, availability.NOT_PERMITTED)
        self.assertNotIn("crm_create_task", catalog.tool_scope)
        self.assertIn("crm_deal", catalog.tool_scope)

    def test_an_unreadable_user_record_withholds_everything_that_needs_a_permission(self):
        with connected():
            catalog = discover(access=availability.UNKNOWN_ACCESS)
        self.assertEqual(catalog.get("crm_records").code, availability.NOT_PERMITTED)
        self.assertTrue(catalog.get("business_knowledge_search").available)

    def test_disabled_in_the_registry_or_by_the_organization(self):
        registry = CapabilityRegistry(capabilities.BUILTIN_CAPABILITIES)
        registry.disable("email_reading")
        profiles = ProfileRegistry(specialist_profiles.BUILTIN_PROFILES, registry)
        with connected():
            catalog = discover(registry=registry, profiles=profiles, overrides={"disabledCapabilities": ["crm_records"]})
        self.assertEqual(catalog.get("email_reading").code, availability.DISABLED)
        self.assertEqual(catalog.get("crm_records").code, availability.DISABLED)
        self.assertNotIn("crm_contact", catalog.tool_scope)
        self.assertNotIn("outlook_lookup", catalog.tool_scope)

    def test_a_tool_shared_with_an_enabled_capability_stays(self):
        with connected():
            catalog = discover(overrides={"disabledCapabilities": ["quoted_value_analysis"]})
        self.assertIn("crm_quote", catalog.tool_scope)

    def test_junk_organization_settings_change_nothing(self):
        with connected():
            catalog = discover(overrides={"disabledCapabilities": "crm_records", "disabledSpecialists": {"crm": 1}})
        self.assertTrue(catalog.get("crm_records").available)
        self.assertTrue(catalog.specialists["crm"].available)

    def test_an_organization_scoped_capability_is_invisible_elsewhere(self):
        registry = CapabilityRegistry((capability("private_cap", organization_scope=frozenset({ORG})),))
        profiles = ProfileRegistry(
            (profile("private", ("private_cap",), organization_scope=frozenset({ORG})),), registry
        )
        with connected():
            mine = discover(registry=registry, profiles=profiles)
            theirs = discover(registry=registry, profiles=profiles, organization_id=OTHER_ORG)
        self.assertIsNotNone(mine.get("private_cap"))
        self.assertIn("private", mine.specialists)
        self.assertIsNone(theirs.get("private_cap"))
        self.assertEqual(theirs.specialists, {})

    def test_connection_checks_receive_only_this_organization_and_user(self):
        seen = []
        probes = {tool: (lambda o, u: seen.append((o, u)) or (availability.OK, "")) for tool in availability.PROBES}
        with patch.dict(availability.PROBES, probes):
            discover(organization_id=OTHER_ORG)
        self.assertEqual(set(seen), {(OTHER_ORG, "u1")})


class UserAccessTests(unittest.TestCase):
    USER = "c" * 24

    def load(self, document):
        with patch("app.agent.dynamic.availability.get_db") as get_db:
            get_db.return_value.users.find_one.return_value = document
            return availability.load_user_access(self.USER, ORG)

    def test_modes_match_the_backend_rules(self):
        cases = {
            "owner": ({"roles": ["owner", "admin"], "organizationId": ORG}, "full"),
            "managed": ({"roles": ["agent_user"], "permissions": [], "organizationId": ORG}, "permissions"),
            "older agent": ({"roles": ["agent_user"], "organizationId": ORG}, "older"),
            "older user with a stray list": ({"roles": ["user"], "permissions": [], "organizationId": ORG}, "older"),
        }
        for label, (document, mode) in cases.items():
            with self.subTest(label):
                self.assertEqual(self.load(document).mode, mode)

    def test_another_organizations_record_or_none_gives_nothing(self):
        for document in (None, {"roles": ["owner"], "organizationId": OTHER_ORG}):
            self.assertEqual(self.load(document).mode, "unknown")

    def test_a_database_error_or_unusable_id_gives_nothing(self):
        with patch("app.agent.dynamic.availability.get_db", side_effect=RuntimeError("down")):
            self.assertEqual(availability.load_user_access(self.USER, ORG).mode, "unknown")
        self.assertEqual(availability.load_user_access("system", ORG).mode, "unknown")
        self.assertEqual(availability.load_user_access(self.USER, None).mode, "unknown")


# ---- 4.2: specialist profiles ---------------------------------------------------


class SpecialistProfileTests(unittest.TestCase):
    def test_every_builtin_profile_is_complete_and_unique(self):
        items = specialist_profiles.profiles.all()
        self.assertEqual(len({p.id for p in items}), len(items))
        self.assertEqual(len({p.name for p in items}), len(items))
        for item in items:
            with self.subTest(item.id):
                specialist_profiles.validate(item, capabilities.registry)

    def test_invalid_configuration_is_refused(self):
        invalid = {
            "bad id": profile("Bad Id"),
            "no instructions": profile(instructions=""),
            "long instructions": profile(instructions="x" * 801),
            "no capability": profile(capability_ids=()),
            "unknown capability": profile(capability_ids=("nope",)),
            "negative limit": profile(max_tool_calls=-1),
            "too little time": profile(max_execution_seconds=5),
            "bad scope": profile(organization_scope=["x"]),
        }
        for label, definition in invalid.items():
            with self.subTest(label), self.assertRaises(ProfileError):
                ProfileRegistry((definition,))

    def test_duplicates_are_refused_and_updates_are_versioned(self):
        registry = ProfileRegistry((profile(),))
        with self.assertRaises(ProfileError):
            registry.register(profile())
        with self.assertRaises(ProfileError):
            registry.register(profile("second", name="SAMPLE specialist"))
        with self.assertRaises(ProfileError):
            registry.update(profile())
        registry.update(profile(version=2, description="new"))
        self.assertEqual(registry.get("sample").description, "new")

    def test_a_specialists_tools_are_its_capabilities_within_the_request_scope(self):
        with connected():
            catalog = discover(["crm_deal", "crm_contact", "send_email"])
        self.assertEqual(set(catalog.specialists["sales"].tools), {"crm_deal"})
        for state in catalog.specialists.values():
            self.assertLessEqual(set(state.tools), {"crm_deal", "crm_contact"})

    def test_no_specialist_ever_holds_a_tool_the_policy_refuses(self):
        with connected():
            catalog = discover()
        for state in catalog.specialists.values():
            for tool in state.tools:
                self.assertTrue(tool_policy.is_grantable(tool), f"{state.profile.id} holds {tool}")

    def test_hr_is_unavailable_while_the_directory_is_sample_data(self):
        # The employee check is the real one.
        with patch.dict(availability.PROBES, {
            t: (lambda o, u: (availability.OK, "")) for t in availability.PROBES if t != "employee_lookup"
        }):
            catalog = discover()
        self.assertFalse(catalog.specialists["hr"].available)
        self.assertIn("sample data", catalog.specialists["hr"].reason)

    def test_a_permission_restriction_makes_a_data_specialist_unavailable(self):
        with connected():
            catalog = discover(access=availability.UserAccess("permissions", frozenset()))
        # CRM data needs customers:view; sales keeps only what needs no permission.
        self.assertFalse(catalog.specialists["crm"].available)
        self.assertIn("access", catalog.specialists["crm"].reason)
        self.assertEqual(catalog.specialists["sales"].tools, ())
        self.assertEqual(catalog.specialists["sales"].capabilities, ("message_drafting",))

    def test_the_organization_can_turn_one_off_and_a_disabled_profile_stays_off(self):
        registry = ProfileRegistry(specialist_profiles.BUILTIN_PROFILES)
        registry.disable("marketing")
        with connected():
            catalog = discover(profiles=registry, overrides={"disabledSpecialists": ["research"]})
        self.assertFalse(catalog.specialists["research"].available)
        self.assertFalse(catalog.specialists["marketing"].available)
        self.assertTrue(catalog.specialists["analytics"].available)

    def test_the_tightest_tool_call_limit_wins(self):
        registry = CapabilityRegistry((capability("limited_cap", tools=("crm_deal",), constraints=(("max_tool_calls", 3),)),))
        item = profile(capability_ids=("limited_cap",), max_tool_calls=8)
        self.assertEqual(specialist_profiles.tool_call_limit(item, ("limited_cap",), registry), 3)
        self.assertEqual(specialist_profiles.tool_call_limit(replace(item, max_tool_calls=1), ("limited_cap",), registry), 1)
        self.assertIsNone(specialist_profiles.tool_call_limit(profile(), ("crm_records",), capabilities.registry))


if __name__ == "__main__":
    unittest.main()

"""Zoho Mail: token store, regional hosts, the API adapter, the provider registry, the routes and the agent tool.

Every Zoho response is mocked (no network); the encryption is the real AES-GCM used for Outlook/Gmail tokens."""

import base64
import json
import types
import unittest
from datetime import datetime, timedelta
from unittest import mock

import requests
from fastapi.testclient import TestClient

from app.encryption import decrypt_token, encrypt
from app.integrations import mail_providers, zoho_mail
from app.integrations.zoho_mail import ZohoMailClient, ZohoMailError, extract_addresses, map_message, validate_attachment
from app.main import app
from app.memory import zoho_mail_store
from app.security import get_current_user
from app.tools import zoho_mail_tool
from tests.fake_mongo import FakeCollection

IN = {"accountsBaseUrl": "https://accounts.zoho.in", "mailBaseUrl": "https://mail.zoho.in", "region": "in"}
US = {"accountsBaseUrl": "https://accounts.zoho.com", "mailBaseUrl": "https://mail.zoho.com", "region": "us"}


def connection(user="u1", email="a@acme.in", org="org1", region=IN, **extra):
    return {
        "_id": f"{user}-{email}", "userId": user, "organizationId": org, "email": email, "zohoAccountId": "555", "provider": "zoho",
        "isActive": True, "status": "connected", "accessToken": encrypt("access-1"), "refreshToken": encrypt("refresh-1"),
        "expiresAt": datetime.utcnow() + timedelta(hours=1), **region, **extra,
    }


class FakeDb:
    def __init__(self, *rows):
        self.zoho_mail_connections = FakeCollection()
        self.integration_credentials = FakeCollection()
        for row in rows:
            self.zoho_mail_connections.insert_one(row)
        self.integration_credentials.insert_one(
            {"_id": "app", "organizationId": "platform", "provider": "zoho_mail", "oauthClientId": "client-id-123", "oauthClientSecretEncrypted": encrypt("client-secret"), "oauthMeta": {"enabled": "true"}}
        )


def response(status=200, body=None, headers=None, content=None):
    r = requests.Response()
    r.status_code = status
    r._content = content if content is not None else json.dumps(body if body is not None else {}).encode()
    r.headers.update(headers or {})
    return r


class Routed:
    """A fake requests.request keyed by (method, path substring) that records every call."""

    def __init__(self, routes):
        self.routes, self.calls = routes, []

    def __call__(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        # The most specific (longest) matching fragment wins, so "/folders" never shadows ".../folders/10/messages/9/details".
        matches = [(len(fragment), reply) for (m, fragment), reply in self.routes.items() if m == method and fragment in url and not (fragment == "/messages" and url.split("/messages")[1].strip("/"))]
        if matches:
            reply = max(matches, key=lambda x: x[0])[1]
            return reply(url, kwargs) if callable(reply) else reply
        raise AssertionError(f"unexpected Zoho call {method} {url}")


FOLDERS = response(200, {"data": [{"folderId": "10", "folderType": "Inbox"}, {"folderId": "20", "folderType": "Sent"}, {"folderId": "30", "folderType": "Drafts"}]})


def listing(*rows):
    return response(200, {"data": list(rows)})


def msg(i, ts, **extra):
    return {"messageId": str(i), "folderId": "10", "threadId": "T1", "subject": f"S{i}", "fromAddress": "&lt;cust@x.com&gt;", "sender": "Cust", "toAddress": "&lt;a@acme.in&gt;", "receivedTime": str(ts), "sentDateTime": str(ts), "summary": "hi", "status": "0", **extra}


class RegionTests(unittest.TestCase):
    def test_india_and_us_hosts_validate(self):
        self.assertEqual(zoho_mail_store.validated_hosts(IN), ("https://accounts.zoho.in", "https://mail.zoho.in"))
        self.assertEqual(zoho_mail_store.validated_hosts(US), ("https://accounts.zoho.com", "https://mail.zoho.com"))

    def test_tampered_hosts_are_refused(self):
        for bad in (
            {"accountsBaseUrl": "https://accounts.evil.com", "mailBaseUrl": "https://mail.zoho.com"},
            {"accountsBaseUrl": "https://accounts.zoho.in", "mailBaseUrl": "https://mail.zoho.com"},  # not a pair
            {"accountsBaseUrl": "http://accounts.zoho.in", "mailBaseUrl": "http://mail.zoho.in"},
            {"accountsBaseUrl": "https://accounts.zoho.in:8443", "mailBaseUrl": "https://mail.zoho.in"},
            {},
        ):
            with self.assertRaises(ValueError):
                zoho_mail_store.validated_hosts(bad)


class StoreTests(unittest.TestCase):
    def use(self, *rows):
        self.db = FakeDb(*rows)
        patch = mock.patch.object(zoho_mail_store, "get_db", lambda: self.db)
        patch.start()
        self.addCleanup(patch.stop)

    def test_tokens_are_stored_encrypted_not_plaintext(self):
        self.use(connection())
        row = self.db.zoho_mail_connections.find_one({"userId": "u1"})
        self.assertNotIn("access-1", row["accessToken"])
        self.assertNotIn("refresh-1", row["refreshToken"])
        self.assertEqual(decrypt_token(row["accessToken"]), "access-1")
        self.assertNotIn("client-secret", self.db.integration_credentials.find_one({"provider": "zoho_mail"})["oauthClientSecretEncrypted"])

    def test_only_the_owners_active_mailbox_is_returned(self):
        self.use(connection("u1", "a@acme.in"), connection("u2", "b@other.com", org="org2"))
        self.assertEqual(zoho_mail_store.get_connection("u1")["email"], "a@acme.in")
        self.assertEqual(zoho_mail_store.get_connection("u2")["email"], "b@other.com")
        self.assertIsNone(zoho_mail_store.get_connection("u3"))
        # u2 asking for u1's mailbox by address gets nothing: the filter is always userId + email.
        self.assertIsNone(zoho_mail_store.get_connection("u2", "a@acme.in"))

    def test_other_organization_is_refused(self):
        self.use(connection("u1", org="org1"))
        self.assertIsNone(zoho_mail_store.get_connection("u1", organization_id="org2"))
        self.assertIsNotNone(zoho_mail_store.get_connection("u1", organization_id="org1"))

    def test_multiple_mailboxes_per_user_pick_by_address_or_active(self):
        second = connection("u1", "sales@acme.in", isActive=False)
        self.use(connection("u1", "a@acme.in"), second)
        self.assertEqual(zoho_mail_store.get_connection("u1")["email"], "a@acme.in")
        self.assertEqual(zoho_mail_store.get_connection("u1", "sales@acme.in")["email"], "sales@acme.in")

    def test_needs_reauth_mailbox_is_not_used(self):
        self.use(connection(status="needs_reauth"))
        self.assertIsNone(zoho_mail_store.get_connection("u1"))

    def test_refresh_goes_to_the_mailboxs_own_region_and_stores_encrypted(self):
        row = connection(region=IN, expiresAt=datetime.utcnow() - timedelta(minutes=5))
        self.use(row)
        with mock.patch.object(zoho_mail_store.requests, "post", return_value=response(200, {"access_token": "access-2", "expires_in": 3600})) as post:
            token = zoho_mail_store.token_for(row)
        self.assertEqual(token, "access-2")
        self.assertEqual(post.call_args[0][0], "https://accounts.zoho.in/oauth/v2/token")
        self.assertEqual(post.call_args[1]["data"]["grant_type"], "refresh_token")
        self.assertEqual(post.call_args[1]["data"]["client_secret"], "client-secret")
        stored = self.db.zoho_mail_connections.find_one({"userId": "u1"})
        self.assertNotIn("access-2", stored["accessToken"])
        self.assertEqual(decrypt_token(stored["accessToken"]), "access-2")

    def test_us_mailbox_refreshes_against_us(self):
        row = connection(region=US, expiresAt=datetime.utcnow() - timedelta(minutes=5))
        self.use(row)
        with mock.patch.object(zoho_mail_store.requests, "post", return_value=response(200, {"access_token": "a", "expires_in": 3600})) as post:
            zoho_mail_store.token_for(row)
        self.assertEqual(post.call_args[0][0], "https://accounts.zoho.com/oauth/v2/token")

    def test_revoked_grant_marks_needs_reauth(self):
        row = connection(expiresAt=datetime.utcnow() - timedelta(minutes=5))
        self.use(row)
        with mock.patch.object(zoho_mail_store.requests, "post", return_value=response(200, {"error": "invalid_code"})):
            self.assertIsNone(zoho_mail_store.token_for(row))
        self.assertEqual(self.db.zoho_mail_connections.find_one({"userId": "u1"})["status"], "needs_reauth")
        self.assertIsNone(zoho_mail_store.get_connection("u1"))

    def test_bad_app_credentials_do_not_disconnect_mailboxes(self):
        row = connection(expiresAt=datetime.utcnow() - timedelta(minutes=5))
        self.use(row)
        with mock.patch.object(zoho_mail_store.requests, "post", return_value=response(200, {"error": "invalid_client"})):
            with self.assertRaises(zoho_mail_store.ZohoAppCredentialsError):
                zoho_mail_store.token_for(row)
        self.assertEqual(self.db.zoho_mail_connections.find_one({"userId": "u1"})["status"], "connected")

    def test_app_disabled_or_missing(self):
        self.use()
        self.assertTrue(zoho_mail_store.app_configured())
        self.db.integration_credentials.update_one({"provider": "zoho_mail"}, {"$set": {"oauthMeta": {"enabled": "false"}}})
        self.assertFalse(zoho_mail_store.app_configured())


class ClientTests(unittest.TestCase):
    def client(self, region=IN, **extra):
        return ZohoMailClient(connection(region=region, **extra), token="tok")

    def patch(self, routes):
        routed = Routed(routes)
        patcher = mock.patch.object(zoho_mail.requests, "request", routed)
        patcher.start()
        self.addCleanup(patcher.stop)
        sleeper = mock.patch.object(zoho_mail.time, "sleep", lambda s: None)
        sleeper.start()
        self.addCleanup(sleeper.stop)
        return routed

    def test_uses_zoho_oauthtoken_header_and_regional_host(self):
        routed = self.patch({("GET", "/folders"): FOLDERS})
        self.client(IN).folders()
        self.client(US).folders()
        self.assertEqual(routed.calls[0][2]["headers"]["Authorization"], "Zoho-oauthtoken tok")
        self.assertTrue(routed.calls[0][1].startswith("https://mail.zoho.in/api/accounts/555/"))
        self.assertTrue(routed.calls[1][1].startswith("https://mail.zoho.com/api/accounts/555/"))
        self.assertNotIn("Bearer", routed.calls[0][2]["headers"]["Authorization"])

    def test_crafted_ids_can_never_alter_the_request_path(self):
        routed = self.patch({})
        for bad in ("../../x", "1/../2", "1?a=b", "1#x", "1%2e%2e", "a b"):
            with self.assertRaises(ValueError):
                self.client().get_message(bad, "10")
        self.assertEqual(routed.calls, [])

    def test_address_parsing_unescapes_zoho_markup(self):
        self.assertEqual(extract_addresses("&quot;Ravi&quot; &lt;Ravi@X.in&gt;,&lt;b@y.com&gt;"), ["ravi@x.in", "b@y.com"])
        m = map_message(msg(1, 1_700_000_000_000))
        self.assertEqual((m["from"], m["to"], m["isRead"], m["conversationId"]), ("cust@x.com", ["a@acme.in"], False, "T1"))

    def test_inbox_since_pages_and_stops_at_the_window(self):
        old, new = 1_600_000_000_000, 1_700_000_000_000
        page1 = [msg(i, new - i) for i in range(zoho_mail.PAGE_SIZE)]
        page2 = [msg(900, new - 5000), msg(901, old)]
        calls = []

        def view(url, kwargs):
            calls.append(kwargs["params"]["start"])
            return listing(*(page1 if kwargs["params"]["start"] == 1 else page2))

        self.patch({("GET", "/folders"): FOLDERS, ("GET", "/messages/view"): view})
        messages, truncated = self.client().inbox_since(new - 100_000)
        self.assertEqual(calls, [1, zoho_mail.PAGE_SIZE + 1])
        self.assertEqual(len(messages), zoho_mail.PAGE_SIZE + 1)  # the pre-window message is excluded
        self.assertFalse(truncated)

    def test_sent_since_reads_the_sent_folder(self):
        routed = self.patch({("GET", "/folders"): FOLDERS, ("GET", "/messages/view"): listing(msg(5, 1_700_000_000_000))})
        messages, _ = self.client().sent_since(0)
        self.assertEqual(routed.calls[-1][2]["params"]["folderId"], "20")
        self.assertEqual(messages[0]["id"], "5")

    def test_search(self):
        routed = self.patch({("GET", "/messages/search"): listing(msg(7, 1_700_000_000_000))})
        found = self.client().search("invoice 42")
        self.assertEqual(routed.calls[0][2]["params"]["searchKey"], "entire:invoice 42")
        self.assertEqual(found[0]["subject"], "S7")

    def test_read_message_with_body_locates_its_folder(self):
        self.patch({
            ("GET", "/folders/10/messages/9/details"): response(200, {"data": msg(9, 1_700_000_000_000)}),
            ("GET", "/folders/10/messages/9/content"): response(200, {"data": {"content": "<p>Hello</p>"}}),
            ("GET", "/folders"): FOLDERS,
        })
        m = self.client().get_message("9", "10")
        self.assertEqual(m["body"]["content"], "<p>Hello</p>")

    def test_thread_collects_both_directions_oldest_first(self):
        self.patch({
            ("GET", "/folders"): FOLDERS,
            ("GET", "/messages/view"): lambda url, kw: listing(msg(1, 2000), msg(2, 1000), msg(3, 500, threadId="OTHER")) if kw["params"]["folderId"] == "10" else listing(msg(4, 1500)),
        })
        thread = self.client().get_thread("T1")
        self.assertEqual([m["id"] for m in thread], ["2", "4", "1"])
        self.assertEqual({m["direction"] for m in thread}, {"received", "sent"})

    def test_send_payload(self):
        routed = self.patch({("POST", "/messages"): response(200, {"data": {"messageId": "m1"}})})
        self.client().send(["to@x.com"], "Hi", "<p>b</p>", cc=["c@x.com"], html_body=True)
        body = routed.calls[0][2]["json"]
        self.assertEqual((body["fromAddress"], body["toAddress"], body["ccAddress"], body["mailFormat"]), ("a@acme.in", "to@x.com", "c@x.com", "html"))
        self.assertNotIn("mode", body)

    def test_draft_is_saved_not_sent(self):
        routed = self.patch({("POST", "/messages"): response(200, {"data": {"messageId": "d1"}})})
        self.client().save_draft(["to@x.com"], "Hi", "b")
        self.assertEqual(routed.calls[0][2]["json"]["mode"], "draft")

    def test_reply_goes_to_reply_to_then_sender(self):
        routed = self.patch({
            ("GET", "/folders/10/messages/9/details"): response(200, {"data": msg(9, 1, replyTo="&lt;form@site.com&gt;")}),
            ("POST", "/messages/9"): response(200, {"data": {"messageId": "r1"}}),
            ("GET", "/folders"): FOLDERS,
        })
        result = self.client().reply("9", "Thanks", folder_id="10")
        post = [c for c in routed.calls if c[0] == "POST"][0]
        self.assertEqual(post[2]["json"]["toAddress"], "form@site.com")
        self.assertEqual(post[2]["json"]["action"], "reply")
        self.assertEqual(post[2]["json"]["subject"], "Re: S9")
        self.assertEqual(result["replyTo"], ["form@site.com"])

    def test_reply_all_never_copies_the_mailbox_itself(self):
        routed = self.patch({
            ("GET", "/messages/9/details"): response(200, {"data": msg(9, 1, ccAddress="&lt;boss@acme.in&gt;,&lt;a@acme.in&gt;")}),
            ("POST", "/messages/9"): response(200, {"data": {}}),
        })
        self.client().reply("9", "ok", folder_id="10", reply_all=True)
        self.assertEqual([c for c in routed.calls if c[0] == "POST"][0][2]["json"]["ccAddress"], "boss@acme.in")

    def test_forward_carries_validated_attachments(self):
        routed = self.patch({
            ("GET", "/messages/9/details"): response(200, {"data": msg(9, 1)}),
            ("GET", "/messages/9/content"): response(200, {"data": {"content": "<p>orig</p>"}}),
            ("GET", "/messages/9/attachmentinfo"): response(200, {"data": {"attachments": [{"attachmentId": "a1", "attachmentName": "quote.pdf", "attachmentSize": 4}]}}),
            ("GET", "/messages/9/attachments/a1"): response(200, headers={"Content-Type": "application/pdf"}, content=b"%PDF"),
            ("POST", "/messages/attachments"): response(200, {"data": {"storeName": "s1", "attachmentPath": "p1", "attachmentName": "quote.pdf"}}),
            ("POST", "/messages"): response(200, {"data": {"messageId": "f1"}}),
        })
        self.client().forward("9", ["new@x.com"], "FYI", folder_id="10")
        sent = routed.calls[-1][2]["json"]
        self.assertEqual(sent["subject"], "Fwd: S9")
        self.assertIn("<p>orig</p>", sent["content"])
        self.assertEqual(sent["attachments"][0]["storeName"], "s1")

    def test_attachment_validation(self):
        self.assertEqual(validate_attachment("../a/b.pdf", 10), "_a_b.pdf")
        for name, size in (("run.exe", 10), ("x.PS1", 10), ("", 10), ("a.pdf", 0), ("a.pdf", zoho_mail.MAX_ATTACHMENT_BYTES + 1)):
            with self.assertRaises(ValueError):
                validate_attachment(name, size)
        with self.assertRaises(ValueError):
            self.client().upload_attachment("evil.exe", b"MZ")

    def test_expired_token_is_renewed_once_and_retried(self):
        client = self.client()
        replies = iter([response(401, {"data": {"errorCode": "INVALID_OAUTHTOKEN"}}), FOLDERS])
        self.patch({("GET", "/folders"): lambda url, kw: next(replies)})
        with mock.patch.object(zoho_mail.zoho_mail_store, "force_refresh", return_value="fresh") as refresh:
            self.assertEqual(len(client.folders()), 3)
        refresh.assert_called_once()
        self.assertEqual(client._token, "fresh")

    def test_rate_limit_is_retried_honouring_retry_after(self):
        replies = iter([response(429, headers={"Retry-After": "1"}), FOLDERS])
        routed = self.patch({("GET", "/folders"): lambda url, kw: next(replies)})
        self.assertEqual(len(self.client().folders()), 3)
        self.assertEqual(len(routed.calls), 2)

    def test_permission_errors_are_surfaced_not_swallowed(self):
        self.patch({("POST", "/messages"): response(403, {"status": {"code": 403}, "data": {"errorCode": "UNAUTHORIZED"}})})
        with self.assertRaises(ZohoMailError) as ctx:
            self.client().send(["a@x.com"], "s", "b")
        self.assertEqual(ctx.exception.status, 403)
        self.assertIn("Reconnect", ctx.exception.message)
        self.assertNotIn("tok", ctx.exception.message)

    def test_tampered_connection_cannot_aim_the_token_elsewhere(self):
        with self.assertRaises(ValueError):
            ZohoMailClient(connection(region={"accountsBaseUrl": "https://accounts.zoho.in", "mailBaseUrl": "https://evil.example", "region": "in"}), token="t")


class RegistryTests(unittest.TestCase):
    def patched(self, outlook=None, gmail=None, zoho=None):
        for name, row in (("outlook", outlook), ("gmail", gmail), ("zoho", zoho)):
            provider = mail_providers.get(name)
            patcher = mock.patch.dict(mail_providers._REGISTRY, {name: mail_providers.MailProvider(provider.name, provider.label, provider.capabilities, lambda u, o, row=row: row, provider.reply)})
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_all_three_providers_are_registered(self):
        self.assertEqual(set(mail_providers.names()), {"outlook", "gmail", "zoho"})
        self.assertTrue(mail_providers.get("zoho").supports(mail_providers.FORWARD))
        self.assertFalse(mail_providers.get("gmail").supports(mail_providers.FORWARD))

    def test_provider_comes_from_the_saved_connection(self):
        self.patched(zoho={"email": "a@acme.in"})
        provider, row = mail_providers.resolve("u1")
        self.assertEqual((provider.name, row["email"]), ("zoho", "a@acme.in"))
        self.patched(gmail={"email": "g@x.com"}, zoho=None)
        self.assertEqual(mail_providers.resolve("u1")[0].name, "gmail")
        self.patched(outlook={"email": "o@x.com"}, gmail=None, zoho=None)
        self.assertEqual(mail_providers.resolve("u1")[0].name, "outlook")

    def test_ambiguity_is_an_error_unless_a_provider_is_named(self):
        self.patched(outlook={"email": "o"}, zoho={"email": "z"})
        with self.assertRaises(mail_providers.ProviderResolutionError) as ctx:
            mail_providers.resolve("u1")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(mail_providers.resolve("u1", provider="zoho")[0].name, "zoho")
        with self.assertRaises(mail_providers.ProviderResolutionError):
            mail_providers.resolve("u1", provider="gmail")
        with self.assertRaises(mail_providers.ProviderResolutionError):
            mail_providers.resolve("u1", provider="nope")

    def test_nothing_connected(self):
        self.patched()
        with self.assertRaises(mail_providers.ProviderResolutionError):
            mail_providers.resolve("u1")


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDb(connection("u1", "a@acme.in", "org1"), connection("u2", "b@other.com", "org2", region=US))
        for target in (zoho_mail_store,):
            patcher = mock.patch.object(target, "get_db", lambda: self.db)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.as_user("u1", "org1")
        self.addCleanup(app.dependency_overrides.clear)
        self.http = TestClient(app)

    def as_user(self, sub, org):
        app.dependency_overrides[get_current_user] = lambda: {"sub": sub, "organizationId": org}

    def patch(self, routes):
        routed = Routed(routes)
        for patcher in (mock.patch.object(zoho_mail.requests, "request", routed), mock.patch.object(zoho_mail.time, "sleep", lambda s: None)):
            patcher.start()
            self.addCleanup(patcher.stop)
        return routed

    def test_status_and_not_connected_convention(self):
        self.assertEqual(self.http.get("/zoho-mail/status").json()["email"], "a@acme.in")
        self.as_user("nobody", "org1")
        self.assertEqual(self.http.get("/zoho-mail/status").json(), {"connected": False})
        self.assertEqual(self.http.get("/zoho-mail/messages-since", params={"since": "2024-01-01T00:00:00Z"}).json(), {"connected": False, "emails": []})

    def test_cross_user_and_cross_org_access_is_impossible(self):
        routed = self.patch({("GET", "/messages/search"): listing()})
        # u1 naming u2's mailbox gets "not connected" and Zoho is never called.
        r = self.http.get("/zoho-mail/search", params={"q": "x", "mailbox": "b@other.com"})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(routed.calls, [])
        # right user, wrong organization in the token
        self.as_user("u1", "org2")
        self.assertEqual(self.http.get("/zoho-mail/search", params={"q": "x"}).status_code, 400)
        self.assertEqual(routed.calls, [])

    def test_multi_org_each_user_reaches_only_their_own_region(self):
        routed = self.patch({("GET", "/messages/search"): listing()})
        self.http.get("/zoho-mail/search", params={"q": "x"})
        self.as_user("u2", "org2")
        self.http.get("/zoho-mail/search", params={"q": "x"})
        self.assertTrue(routed.calls[0][1].startswith("https://mail.zoho.in/"))
        self.assertTrue(routed.calls[1][1].startswith("https://mail.zoho.com/"))

    def test_messages_since_shape_matches_outlooks(self):
        self.patch({("GET", "/folders"): FOLDERS, ("GET", "/messages/view"): listing(msg(1, 1_900_000_000_000))})
        body = self.http.get("/zoho-mail/messages-since", params={"since": "2020-01-01T00:00:00Z"}).json()
        self.assertTrue(body["connected"])
        self.assertEqual(body["emails"][0]["conversationId"], "T1")
        self.assertIn("a@acme.in", body["mailboxAddresses"])

    def test_send_reply_and_forward_and_draft(self):
        routed = self.patch({
            ("GET", "/messages/9/details"): response(200, {"data": msg(9, 1)}),
            ("POST", "/messages/9"): response(200, {"data": {}}),
            ("POST", "/messages"): response(200, {"data": {"messageId": "n1"}}),
            ("GET", "/folders"): FOLDERS,
            ("GET", "/messages/9/content"): response(200, {"data": {"content": "x"}}),
            ("GET", "/messages/9/attachmentinfo"): response(200, {"data": {"attachments": []}}),
        })
        self.assertEqual(self.http.post("/zoho-mail/send-reply", json={"messageId": "9", "comment": "Thanks", "folderId": "10"}).json()["replyTo"], ["cust@x.com"])
        self.assertTrue(self.http.post("/zoho-mail/send", json={"to": ["x@y.com"], "subject": "s", "body": "b"}).json()["sent"])
        self.assertTrue(self.http.post("/zoho-mail/draft", json={"to": ["x@y.com"], "subject": "s", "body": "b"}).json()["saved"])
        self.assertTrue(self.http.post("/zoho-mail/forward", json={"messageId": "9", "to": ["x@y.com"], "folderId": "10"}).json()["sent"])
        self.assertEqual(self.http.post("/zoho-mail/send", json={"to": ["not-an-email"], "subject": "s", "body": "b"}).status_code, 422)
        blocked = self.http.post("/zoho-mail/send", json={"to": ["x@y.com"], "subject": "s", "body": "b", "attachments": [{"name": "a.exe", "contentBase64": base64.b64encode(b"MZ").decode()}]})
        self.assertEqual(blocked.status_code, 422)

    def test_attachment_download_is_validated_and_base64(self):
        self.patch({
            ("GET", "/messages/9/attachmentinfo"): response(200, {"data": {"attachments": [{"attachmentId": "a1", "attachmentName": "a.pdf", "attachmentSize": 3}, {"attachmentId": "a2", "attachmentName": "bad.exe", "attachmentSize": 3}]}}),
            ("GET", "/messages/9/attachments/a1"): response(200, headers={"Content-Type": "application/pdf"}, content=b"abc"),
            ("GET", "/folders"): FOLDERS,
        })
        ok = self.http.get("/zoho-mail/message/9/attachments/a1", params={"folderId": "10"}).json()
        self.assertEqual(base64.b64decode(ok["contentBase64"]), b"abc")
        self.assertEqual(self.http.get("/zoho-mail/message/9/attachments/a2", params={"folderId": "10"}).status_code, 422)

    def test_zoho_refusal_is_not_reported_as_success(self):
        self.patch({("POST", "/messages"): response(403, {"data": {"errorCode": "UNAUTHORIZED"}})})
        r = self.http.post("/zoho-mail/send", json={"to": ["x@y.com"], "subject": "s", "body": "b"})
        self.assertEqual(r.status_code, 403)

    def test_generic_reply_resolves_provider_dynamically(self):
        self.patch({("GET", "/messages/9/details"): response(200, {"data": msg(9, 1)}), ("POST", "/messages/9"): response(200, {"data": {}}), ("GET", "/folders"): FOLDERS})
        with mock.patch.object(mail_providers, "connected", return_value=[(mail_providers.get("zoho"), connection())]), \
                mock.patch.object(mail_providers, "resolve", return_value=(mail_providers.get("zoho"), connection())):
            r = self.http.post("/mail/send-reply", json={"messageId": "9", "comment": "hi", "provider": "zoho"})
            listed = self.http.get("/mail/connections")
        self.assertEqual(r.json()["provider"], "zoho")
        self.assertEqual(listed.json()["providers"][0]["provider"], "zoho")


class ToolTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDb(connection("u1", "a@acme.in", "org1"))
        patcher = mock.patch.object(zoho_mail_store, "get_db", lambda: self.db)
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_tool(self, tool_input, user="u1", org="org1"):
        return zoho_mail_tool.run(tool_input, {"user_id": user, "organization_id": org})

    def test_not_connected_user_gets_guidance_not_data(self):
        self.assertIn("hasn't connected Zoho Mail", self.run_tool({}, user="u2"))
        self.assertIn("hasn't connected Zoho Mail", self.run_tool({}, org="org2"))

    def test_search_and_read(self):
        routed = Routed({
            ("GET", "/messages/search"): listing(msg(7, 1_700_000_000_000)),
            ("GET", "/folders"): FOLDERS,
            ("GET", "/messages/7/details"): response(200, {"data": msg(7, 1_700_000_000_000)}),
            ("GET", "/messages/7/content"): response(200, {"data": {"content": "<p>x</p>"}}),
        })
        with mock.patch.object(zoho_mail.requests, "request", routed):
            self.assertIn("S7", self.run_tool({"action": "search", "query": "quote"}))
            self.assertIn("<p>x</p>", self.run_tool({"action": "read", "message_id": "7"}))
        self.assertTrue(all(url.startswith("https://mail.zoho.in/") for _m, url, _k in routed.calls))

    def test_tool_is_read_only_and_registered(self):
        from app.agent.dynamic import tool_policy
        from app.agent.governance import catalog
        from app.tools import registry

        self.assertEqual(tool_policy.TOOL_CLASSIFICATION["zoho_mail_lookup"], tool_policy.READ_ONLY)
        self.assertEqual(catalog.integration_of("zoho_mail_lookup"), "zoho_mail")
        self.assertIn("zoho_mail_lookup", registry._HANDLERS)
        self.assertNotIn("send", json.dumps(zoho_mail_tool.SPEC["input_schema"]["properties"]["action"]["enum"]))

    def test_zoho_error_is_reported_plainly(self):
        with mock.patch.object(zoho_mail.requests, "request", Routed({("GET", "/folders"): response(500, {})})), mock.patch.object(zoho_mail.time, "sleep", lambda s: None):
            self.assertIn("Zoho Mail request failed", self.run_tool({"action": "recent"}))


if __name__ == "__main__":
    unittest.main()

"""Outlook sync pages: oldest first, one at a time, with a safe way to go on."""

import sys
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from requests import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.integrations import ms_graph  # noqa: E402
from app.routes import outlook  # noqa: E402

BASE = ms_graph.GRAPH_BASE


class FakeResponse:
    def __init__(self, status=200, body=None):
        self.status_code = status
        self._body = body or {}

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise HTTPError(response=self)


def message(n, folder="inbox-id", **extra):
    return {"id": f"m{n}", "receivedDateTime": f"2026-11-01T00:00:{n:02d}Z", "parentFolderId": folder, **extra}


class OutlookPagingTests(unittest.TestCase):
    def setUp(self):
        for target, value in (
            ("app.memory.outlook_store.get_valid_access_token", "token"),
            ("app.integrations.ms_graph.mailbox_addresses", ["me@ours.com"]),
            ("app.integrations.ms_graph.folder_ids", {"sentitems": "sent-id", "deleteditems": "trash-id"}),
        ):
            patcher = mock.patch(target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def ask(self, *responses, **params):
        with mock.patch.object(ms_graph, "_get_with_retry", side_effect=list(responses)) as get:
            result = outlook.messages_since(since="2026-11-01T00:00:00Z", order="asc", user={"sub": "u1"}, **params)
        return result, get

    def test_a_page_is_oldest_first_and_says_how_to_go_on(self):
        link = f"{BASE}/me/messages?$skip=2"
        result, get = self.ask(FakeResponse(body={"value": [message(1), message(2)], "@odata.nextLink": link}), limit=2)
        self.assertEqual([e["id"] for e in result["emails"]], ["m1", "m2"])
        self.assertEqual((result["nextCursor"], result["through"], result["truncated"]), (link, "2026-11-01T00:00:02Z", True))
        params = get.call_args.args[2]
        self.assertEqual((params["$orderby"], params["$top"]), ("receivedDateTime asc", 2))

    def test_position_counts_messages_that_are_not_inbound(self):
        # A page full of the user's own sent mail must still move the position on.
        result, _ = self.ask(FakeResponse(body={"value": [message(1), message(2, "sent-id"), message(3, isDraft=True)]}))
        self.assertEqual([e["id"] for e in result["emails"]], ["m1"])
        self.assertEqual(result["through"], "2026-11-01T00:00:03Z")
        self.assertIsNone(result["nextCursor"])

    def test_an_expired_cursor_is_reported_not_raised(self):
        for status in (400, 404, 410):
            result, _ = self.ask(FakeResponse(status), cursor=f"{BASE}/me/messages?$skip=2")
            self.assertTrue(result["cursorExpired"])
            self.assertEqual(result["emails"], [])

    def test_the_mailbox_token_is_never_sent_to_another_address(self):
        for cursor in ("https://evil.example/me/messages?x=1", f"{BASE}.evil.example/me/messages?x=1", "http://169.254.169.254/"):
            with self.assertRaises(HTTPException) as caught:
                _, get = self.ask(cursor=cursor)
            self.assertEqual(caught.exception.status_code, 400)
        result, get = self.ask(cursor=f"{BASE}/users/other/messages?x=1")
        self.assertTrue(result["cursorExpired"])
        get.assert_not_called()

    def test_a_mailbox_that_refuses_reply_headers_is_read_without_them(self):
        result, get = self.ask(FakeResponse(400), FakeResponse(body={"value": [message(1)]}))
        self.assertEqual(len(result["emails"]), 1)
        self.assertNotIn("$expand", get.call_args_list[1].args[2])

    def test_an_outage_is_raised_so_the_position_does_not_move(self):
        with self.assertRaises(HTTPError):
            self.ask(FakeResponse(503))

    def test_sent_items_page_within_a_window(self):
        sent = {"id": "s1", "sentDateTime": "2026-11-02T00:00:00Z"}
        with mock.patch.object(ms_graph, "_get_with_retry", return_value=FakeResponse(body={"value": [sent]})) as get:
            result = outlook.sent_since(since="2026-11-01T00:00:00Z", until="2026-11-03T00:00:00Z", order="asc", user={"sub": "u1"})
        self.assertEqual(result["items"][0]["id"], "s1")
        self.assertEqual(get.call_args.args[2]["$filter"], "sentDateTime ge 2026-11-01T00:00:00Z and sentDateTime lt 2026-11-03T00:00:00Z")

    def test_without_order_the_route_answers_as_before(self):
        with mock.patch.object(ms_graph, "_get_with_retry", return_value=FakeResponse(body={"value": [message(1)]})) as get:
            result = outlook.messages_since(since="2026-11-01T00:00:00Z", user={"sub": "u1"})
        self.assertEqual(get.call_args.args[2]["$orderby"], "receivedDateTime desc")
        self.assertNotIn("nextCursor", result)


if __name__ == "__main__":
    unittest.main()

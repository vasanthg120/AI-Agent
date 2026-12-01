"""Call Copilot billing attribution, and the usage records added for calls that
had none. A fake model provider; nothing is paid for. No network or MongoDB.
"""

import asyncio
import io
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent import anthropic_client  # noqa: E402
from app.billing import attribution  # noqa: E402
from app.observability import execution_store, service_usage  # noqa: E402
from app.routes import call_copilot, reports, voice, work_automation  # noqa: E402

EXECUTION = "11111111-2222-3333-4444-555555555555"
USER = {"sub": "user-1", "organizationId": "org-1"}


def claim(billable):
    return {**USER, attribution.CLAIM: {"executionId": EXECUTION, "billable": billable}}


class AttributionClaimTests(unittest.TestCase):
    def test_billable_only_when_the_signed_claim_says_exactly_true(self):
        self.assertEqual(attribution.from_token(claim(True)), {"request_id": EXECUTION, "execution_ref": ""})
        for not_true in (False, "true", 1, None):
            self.assertEqual(attribution.from_token(claim(not_true)), {"request_id": "", "execution_ref": EXECUTION})

    def test_a_login_token_or_a_malformed_claim_attributes_nothing(self):
        nothing = {"request_id": "", "execution_ref": ""}
        for user in (
            USER,
            {**USER, attribution.CLAIM: "x"},
            {**USER, attribution.CLAIM: {"billable": True}},
            {**USER, attribution.CLAIM: {"executionId": {"$ne": None}, "billable": True}},
            {**USER, attribution.CLAIM: {"executionId": "a" * 101, "billable": True}},
        ):
            self.assertEqual(attribution.from_token(user), nothing)


class _Provider(unittest.TestCase):
    """Captures the usage rows that would be written."""

    def setUp(self):
        self.rows: list[dict] = []
        self.fail = 0
        self.tool_input: dict = {}
        self.report_usage = True

        def create(**kwargs):
            if self.fail:
                self.fail -= 1
                raise RuntimeError("fake provider failed")
            reported = SimpleNamespace(input_tokens=1000, output_tokens=100) if self.report_usage else None
            return SimpleNamespace(
                content=[SimpleNamespace(type="tool_use", input=self.tool_input),
                         SimpleNamespace(type="text", text="a summary")],
                usage=reported,
            )

        client = SimpleNamespace(messages=SimpleNamespace(create=create))
        for p in (
            patch.object(anthropic_client, "_resolve_api_key", return_value="fake"),
            patch.object(anthropic_client, "_client", return_value=client),
            patch.object(execution_store, "get_db", return_value=SimpleNamespace(
                agent_executions=SimpleNamespace(insert_one=self.rows.append))),
        ):
            p.start()
            self.addCleanup(p.stop)


class CallCopilotRouteTests(_Provider):
    def calls(self, user):
        words = " ".join(f"w{i}" for i in range(60))
        with patch.object(call_copilot, "rate_limit_allow", return_value=True):
            call_copilot.analyze(call_copilot.AnalyzeRequest(sessionId="s", contextBlob="", transcriptWindow=words), user)
        call_copilot.summarize(call_copilot.SummarizeRequest(sessionId="s", contextBlob="", fullTranscript=words), user)
        self.tool_input = {"categoryScores": [], "keyMoments": []}
        call_copilot.coach(call_copilot.CoachRequest(sessionId="s", contextBlob="", fullTranscript=words), user)
        self.tool_input = {"voiceScript": "hello"}
        call_copilot.voice_script(call_copilot.VoiceScriptRequest(sessionId="s", languageCode="hi"), user)

    def test_every_model_route_files_its_usage_under_the_billable_execution(self):
        self.calls(claim(True))
        self.assertEqual([r["name"] for r in self.rows], [
            "call_copilot_analysis", "call_copilot_summary", "call_copilot_coaching", "call_copilot_voice_script",
        ])
        for row in self.rows:
            self.assertEqual((row["requestId"], row["organizationId"], row["userId"]), (EXECUTION, "org-1", "user-1"))
            self.assertNotIn("executionRef", row)

    def test_not_billable_is_referenced_and_leaves_request_id_empty(self):
        self.calls(claim(False))
        self.assertEqual(len(self.rows), 4)
        for row in self.rows:
            self.assertEqual((row["requestId"], row["executionRef"]), ("", EXECUTION))

    def test_without_a_claim_a_row_is_the_shape_it_always_was(self):
        self.calls(USER)
        for row in self.rows:
            self.assertEqual(row["requestId"], "")
            self.assertNotIn("executionRef", row)

    def test_a_retry_records_both_attempts_and_tokens_only_where_reported(self):
        self.fail = 1
        call_copilot.summarize(
            call_copilot.SummarizeRequest(sessionId="s", contextBlob="", fullTranscript="hello"), claim(True))
        self.assertEqual([(r["success"], r["inputTokens"], r["requestId"]) for r in self.rows],
                         [(False, 0, EXECUTION), (True, 1000, EXECUTION)])
        self.assertIsNone(self.rows[0]["costUsd"])


class NewlyRecordedCallTests(_Provider):
    """Visible, attributed, and never carrying a request id, so no customer is charged."""

    def assert_unbilled(self, name):
        self.assertEqual(len(self.rows), 1)
        row = self.rows[0]
        self.assertEqual((row["name"], row["organizationId"], row["userId"], row["requestId"]),
                         (name, "org-1", "user-1", ""))
        self.assertEqual((row["inputTokens"], row["outputTokens"]), (1000, 100))
        self.assertGreater(row["costUsd"], 0)

    def test_report_structuring(self):
        self.tool_input = {"tasks": [], "summary": "s"}
        reports.structure_report(reports.StructureReportRequest(reply="r", report_type="eod"), USER)
        self.assert_unbilled("report_structure")

    def test_eod_summary(self):
        reply = work_automation.eod_summary(
            work_automation.EodSummaryRequest(employee_name="E", date="2026-12-01"), USER)
        self.assertEqual(reply.summary, "a summary")
        self.assert_unbilled("eod_summary")

    def test_gmail_task_classification(self):
        self.tool_input = {"threads": []}
        work_automation._call_model("sys", {"name": "t"}, "text", organization_id="org-1", user_id="user-1")
        self.assert_unbilled("gmail_task_classification")

    def test_a_provider_that_reports_no_usage_gets_no_invented_counts(self):
        self.report_usage = False
        work_automation.eod_summary(work_automation.EodSummaryRequest(employee_name="E", date="d"), USER)
        row = self.rows[0]
        self.assertEqual((row["inputTokens"], row["outputTokens"], row["costUsd"]), (0, 0, None))


class SpeechUsageTests(unittest.TestCase):
    def setUp(self):
        self.rows: list[dict] = []
        collection = SimpleNamespace(insert_one=self.rows.append, create_index=lambda *a, **k: None)
        db = {service_usage.COLLECTION: collection}
        p = patch.object(service_usage, "get_db", return_value=db)
        p.start()
        self.addCleanup(p.stop)

    def upload(self, content=b"12345"):
        audio = io.BytesIO(content)

        async def read():
            return audio.read()

        return SimpleNamespace(read=read, filename="a.webm", content_type="audio/webm")

    def only_row(self):
        service_usage.flush()
        self.assertEqual(len(self.rows), 1)
        row = self.rows[0]
        # Unmetered, with no token count and no price this app doesn't have.
        self.assertEqual(
            (row["tokenCount"], row["estimatedCostUsd"], row["actualCostUsd"], row["creditsCharged"],
             row["metered"], row["governanceBudgetApplies"]),
            (None, None, None, 0, False, False),
        )
        return row

    def test_voice_transcription_records_sizes_and_never_content(self):
        with patch.object(voice, "transcribe_audio", return_value={"transcript": "secret words", "language_code": "en"}):
            asyncio.run(voice.transcribe(self.upload(), "en", USER))
        row = self.only_row()
        self.assertEqual(
            (row["provider"], row["service"], row["inputUnit"], row["inputQuantity"], row["outputUnit"], row["outputQuantity"]),
            ("sarvam", "speech_to_text", "audio_bytes", 5, "characters", 12),
        )
        self.assertNotIn("secret words", str(row))

    def test_speech_is_recorded_under_the_engine_that_spoke(self):
        for provider in ("sarvam", "elevenlabs"):
            self.rows.clear()
            engine = SimpleNamespace(synthesize=lambda *a: SimpleNamespace(audio=b"abc", media_type="audio/wav"))
            with patch.object(voice, "get_provider", return_value=engine):
                voice.speak(voice.SpeakRequest(text="hello", languageCode="en", provider=provider), USER)
            row = self.only_row()
            self.assertEqual((row["provider"], row["service"], row["inputQuantity"], row["outputQuantity"]),
                             (provider, "text_to_speech", 5, 3))

    def test_call_copilot_audio_is_referenced_to_its_call(self):
        with patch.object(call_copilot, "transcribe_audio", return_value={"transcript": "hi"}):
            asyncio.run(call_copilot.transcribe_segment(self.upload(), "en", claim(False)))
        row = self.only_row()
        self.assertEqual((row["executionRef"], row["organizationId"], row["userId"]), (EXECUTION, "org-1", "user-1"))

    def test_a_database_outage_never_reaches_the_caller(self):
        with patch.object(service_usage, "get_db", side_effect=RuntimeError("down")), patch.object(
            voice, "transcribe_audio", return_value={"transcript": "hi", "language_code": "en"}
        ):
            self.assertEqual(asyncio.run(voice.transcribe(self.upload(), "en", USER)).transcript, "hi")
            service_usage.flush()


if __name__ == "__main__":
    unittest.main()

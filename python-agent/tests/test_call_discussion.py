"""Talking about one call: answers rest on the call's own transcript, quotes are
checked in code, times and speakers come from the transcript lines, and an
answer never passes invented words off as the customer's."""

import pytest

from app.agent.call_discussion import discuss_call, verify_answer

LINES = [
    {"id": "L1", "at": 0.0, "speaker": "0", "text": "Hi, this is Priya from Fully Promoted, thanks for calling."},
    {"id": "L2", "at": 6.0, "speaker": "1", "text": "We need 200 polo shirts with our logo for an event on the 14th."},
    {"id": "L3", "at": 15.0, "speaker": "0", "text": "Sure, we can do that. The price would be 650 each."},
    {"id": "L4", "at": 22.0, "speaker": "1", "text": "That's too expensive, another vendor quoted much less."},
    {"id": "L5", "at": 30.0, "speaker": "0", "text": "Okay, let me know if you change your mind."},
]
REPORT = {"score": 4.2, "objections": [{"objection": "Too expensive", "handling": "not_handled", "at": 22.0}]}


def scripted(reply):
    calls = []

    def run(system_prompt, tool, content, **kwargs):
        calls.append({"system": system_prompt, "tool": tool, "text": content[0]["text"], **kwargs})
        return reply

    return run, calls


def test_real_quotes_keep_their_line_time_and_speaker_and_fabricated_ones_are_dropped():
    out = verify_answer(
        {
            "answer": "The pricing objection at 00:22 was not handled.",
            "citations": [
                {"lineId": "L4", "quote": "That's too expensive"},
                {"lineId": "L5", "quote": "let me know if you change your mind"},
                {"lineId": "L2", "quote": "we will pay double"},
            ],
            "grounded": "transcript",
            "followUps": ["What should Priya have said?"],
        },
        LINES,
    )
    assert out["citations"] == [
        {"lineId": "L4", "quote": "That's too expensive", "at": 22.0, "speaker": "Speaker 2"},
        {"lineId": "L5", "quote": "let me know if you change your mind", "at": 30.0, "speaker": "Speaker 1"},
    ]
    assert out["quotesDropped"] == 1
    assert out["warnings"] == ["1 quote was left out because it couldn't be found in the transcript."]


def test_a_quote_cited_on_the_neighbouring_line_is_moved_to_the_right_line():
    out = verify_answer({"answer": "x", "citations": [{"lineId": "L3", "quote": "another vendor quoted much less"}], "grounded": "transcript", "followUps": []}, LINES)
    assert out["citations"][0]["lineId"] == "L4"


def test_invented_words_in_quotation_marks_inside_the_answer_are_flagged():
    out = verify_answer(
        {"answer": 'The customer said "we are ready to sign today" at the end.', "citations": [], "grounded": "transcript", "followUps": []},
        LINES,
    )
    assert any("aren't in the transcript word for word" in w for w in out["warnings"])


def test_a_suggested_script_is_the_answers_own_words_and_is_not_flagged():
    out = verify_answer(
        {
            "answer": 'At 00:22 Priya could have said: "I understand price matters; for 200 shirts by the 14th we can offer a bulk rate."',
            "citations": [{"lineId": "L4", "quote": "That's too expensive"}],
            "grounded": "suggestion",
            "followUps": [],
        },
        LINES,
    )
    assert out["warnings"] == []
    assert out["grounded"] == "suggestion"


def test_the_model_gets_the_numbered_transcript_report_earlier_scores_and_conversation():
    run, calls = scripted({"answer": "Because the objection was not handled.", "citations": [{"lineId": "L4", "quote": "too expensive"}], "grounded": "both", "followUps": []})
    out = discuss_call(
        "Why did this employee receive 4.2/10?",
        LINES,
        REPORT,
        {"category": "upload", "durationSeconds": 35, "employeeName": "Priya"},
        [{"date": "2026-11-20", "score": 6.5, "headline": "Uniform enquiry"}],
        [{"role": "user", "text": "What went wrong?"}, {"role": "assistant", "text": "The price objection."}],
        organization_id="org1",
        user_id="u1",
        request_id="req-1",
        run=run,
    )
    sent = calls[0]
    assert "L4 [00:22] Speaker 2: That's too expensive" in sent["text"]
    assert '"score": 4.2' in sent["text"]
    assert "2026-11-20: 6.5/10 — Uniform enquiry" in sent["text"]
    assert "Person: What went wrong?" in sent["text"]
    assert sent["text"].rstrip().endswith("Why did this employee receive 4.2/10?")
    assert sent["organization_id"] == "org1" and sent["request_id"] == "req-1"
    assert out["citations"][0]["at"] == 22.0


def test_an_empty_question_or_answer_is_an_error_not_a_blank_reply():
    run, _ = scripted({"answer": "", "citations": [], "grounded": "both", "followUps": []})
    with pytest.raises(ValueError):
        discuss_call("   ", LINES, REPORT, {}, [], [], organization_id=None, user_id="u1", run=run)
    with pytest.raises(ValueError):
        discuss_call("Why?", LINES, REPORT, {}, [], [], organization_id=None, user_id="u1", run=run)

"""The AI Coach in conversation about one call.

What is checked here, without a real model (Claude is scripted):
- what the person wants is understood (opening, what went wrong, how to improve, a
  moment, a challenge, role-play, the complete review, progress, a repeat…);
- only the insights worth bringing up are offered, never the ones already covered;
- the call's context is a separate, cached block and the review is never sent raw;
- the reply is held to its length, loses greetings and filler, never restates the
  score once said (nor in the opening), and its quotes are checked against the
  transcript, with times and speakers from the lines;
- earlier calls are only compared when there are enough of them;
- a role-play stays in character until the person steps out.
"""

import pytest

from app.agent.call_discussion import (
    SPOKEN_SENTENCES,
    cap_sentences,
    cap_words,
    detect_intent,
    shorten_quotes,
    discuss_call,
    render_history,
    select_focus,
    shape_reply,
    speakable,
    strip_filler,
    verify_answer,
)

LINES = [
    {"id": "L1", "at": 0.0, "speaker": "0", "text": "Hi, this is Priya from Fully Promoted, thanks for calling."},
    {"id": "L2", "at": 6.0, "speaker": "1", "text": "We need 200 polo shirts with our logo for an event on the 14th."},
    {"id": "L3", "at": 15.0, "speaker": "0", "text": "Sure, we can do that. The price would be 650 each."},
    {"id": "L4", "at": 22.0, "speaker": "1", "text": "That's too expensive, another vendor quoted much less."},
    {"id": "L5", "at": 30.0, "speaker": "0", "text": "Okay, let me know if you change your mind."},
]

BRIEF = {
    "version": 1,
    "missing": False,
    "legacy": False,
    "assessable": True,
    "scoreOutOf10": 4.2,
    "band": "Needs improvement",
    "coverage": 90,
    "verdict": "Lost the price conversation.",
    "skills": [
        {"key": "objection_handling", "label": "Objection handling", "mark": 3, "weight": 15, "reason": "Price objection left unanswered."},
        {"key": "discovery", "label": "Requirement understanding and discovery", "mark": 4, "weight": 15, "reason": "Never asked about budget."},
        {"key": "trust_building", "label": "Customer relationship and trust", "mark": 8, "weight": 10, "reason": "Warm opening."},
    ],
    "insights": [
        {"id": "o1", "tone": "improve", "kind": "objection", "skill": "objection_handling", "priority": 85, "text": 'Customer objected: "Too expensive" — not handled.', "better": "Acknowledge, then explain bulk value.", "at": 22.0, "lineId": "L4"},
        {"id": "m1", "tone": "improve", "kind": "missed", "skill": "discovery", "priority": 70, "text": "Never asked about the budget.", "better": "Ask: 'Do you have a budget in mind?'", "at": 15.0, "lineId": "L3"},
        {"id": "s1", "tone": "positive", "kind": "strength", "skill": None, "priority": 65, "text": "Warm, clear opening.", "at": 0.0, "lineId": "L1", "quote": "thanks for calling"},
        {"id": "b1", "tone": "improve", "kind": "signal", "skill": "opportunity", "priority": 60, "text": "Buying signal: event on the 14th — not acted on.", "at": 6.0, "lineId": "L2"},
    ],
    "tips": [{"change": "Handle price before moving on", "how": "Acknowledge, ask, reframe", "example": "I hear you — what did they include?"}],
    "nextActions": ["Call back with a bulk quote"],
    "expertWouldHaveDone": [],
}
META = {"category": "upload", "categoryLabel": "Uploaded recording", "durationSeconds": 35, "employeeName": "Priya", "speakersSeparated": True}


def scripted(reply):
    calls = []

    def run(system_prompt, tool, content, **kwargs):
        calls.append({"system": system_prompt, "tool": tool, "content": content, **kwargs})
        return reply

    return run, calls


def reply(**over):
    base = {"intent": "general", "answer": "x", "spoken": "", "insightIds": [], "citations": [], "grounded": "both", "followUps": [], "awaitsReply": False, "roleplay": "none"}
    return {**base, **over}


# ---- understanding what the person wants ---------------------------------------------


@pytest.mark.parametrize(
    "question,intent",
    [
        ("What went wrong?", "explain"),
        ("How can I improve?", "improve"),
        ("What should I have asked?", "improve"),
        ("What happened at 0:22?", "moment"),
        ("When the customer said it was too expensive, what should I say?", "moment"),
        ("But I did ask about the budget!", "challenge"),
        ("That's not true, I explained the price.", "challenge"),
        ("Let's role-play the price objection", "roleplay"),
        ("Can you practise with me?", "roleplay"),
        ("Give me the complete review", "full_review"),
        ("Go through the whole call with me", "full_review"),
        ("Have I improved compared to my previous calls?", "progress"),
        ("What did I do well?", "praise"),
        ("Why did I get 4.2/10?", "score"),
        ("Draft a follow-up email to the customer.", "draft"),
        ("Write me a practice plan", "draft"),
        ("Help me with my objection handling", "skill"),
        ("ok", "quick"),
    ],
)
def test_what_the_person_wants_is_understood(question, intent):
    assert detect_intent(question, {}, [])["intent"] == intent


def test_a_skill_and_a_time_are_picked_out_of_the_question():
    plan = detect_intent("How should I have handled the objection at 0:22?", {}, [])
    assert plan["skill"] == "objection_handling"
    assert plan["at"] == 22
    assert plan["intent"] == "moment"


def test_a_repeated_question_is_noticed_with_the_earlier_reply():
    history = [{"role": "user", "text": "What went wrong?"}, {"role": "assistant", "text": "The price objection at 00:22."}]
    plan = detect_intent("what went wrong", {}, history)
    assert plan["repeat"] is True
    assert plan["repeatOf"] == "The price objection at 00:22."
    assert detect_intent("What did I do well?", {}, history)["repeat"] is False


def test_during_a_role_play_everything_is_a_line_in_the_scene_until_they_step_out():
    active = {"roleplayActive": True}
    assert detect_intent("What went wrong? I can offer a bulk rate.", active, [])["roleplayPhase"] == "continue"
    assert detect_intent("Okay stop, how did I do?", active, [])["roleplayPhase"] == "end"
    assert detect_intent("End the role-play", active, [])["roleplayPhase"] == "end"


def test_the_opening_is_its_own_kind_of_reply():
    assert detect_intent("", {}, [], mode="opening")["intent"] == "opening"


# ---- what to bring up ----------------------------------------------------------------


def focus_for(question, state=None, brief=BRIEF, mode=None):
    plan = detect_intent(question, state or {}, [], mode)
    return select_focus(plan, brief, state or {}, LINES)["ids"]


def test_the_opening_is_about_the_most_important_moment_they_missed():
    assert focus_for("", mode="opening") == ["o1"]


def test_a_call_with_nothing_missed_opens_on_what_worked():
    clean = {**BRIEF, "insights": [x for x in BRIEF["insights"] if x["tone"] == "positive"]}
    assert focus_for("", brief=clean, mode="opening") == ["s1"]


def test_the_opening_asks_for_what_was_missed_what_to_change_and_what_to_do_next_in_the_chosen_language():
    run, calls = scripted(reply(intent="opening", answer="x\ny\nz"))
    discuss_call("", LINES, BRIEF, META, [], mode="opening", language="hi", organization_id=None, user_id="u1", run=run)
    turn = calls[0]["content"][1]["text"]
    assert "What you missed:" in turn and "What to change:" in turn and "What to do next:" in turn
    assert "Language: write in Hindi." in turn


def test_any_reply_is_written_in_the_language_picked_not_the_language_typed():
    run, calls = scripted(reply(intent="explain", answer="x"))
    discuss_call("What went wrong?", LINES, BRIEF, META, [], language="ta", organization_id=None, user_id="u1", run=run)
    assert "Language: write in Tamil." in calls[0]["content"][1]["text"]


def test_what_was_already_covered_is_not_brought_up_again():
    assert focus_for("What went wrong?", {"covered": ["o1"]}) == ["m1", "b1"]
    assert focus_for("ok", {"covered": ["o1", "m1"]}) == ["b1"]


def test_when_everything_has_been_covered_the_most_important_comes_back():
    assert focus_for("What went wrong?", {"covered": ["o1", "m1", "b1"]}) == ["o1", "m1"]


def test_a_skill_question_brings_that_skills_findings():
    assert focus_for("Help me with my discovery questions") == ["m1"]


def test_a_moment_brings_what_happened_near_it_and_its_lines():
    plan = detect_intent("What happened at 0:20?", {}, [])
    focus = select_focus(plan, BRIEF, {}, LINES)
    assert focus["ids"] == ["o1", "m1", "b1"]
    assert focus["lines"] == ["L2", "L3", "L4", "L5"]


def test_a_challenge_is_about_what_was_last_said():
    assert focus_for("That's not true!", {"lastInsights": ["m1"]}) == ["m1"]


def test_a_role_play_practises_the_most_important_customer_moment():
    assert focus_for("Let's role-play") == ["o1"]
    assert focus_for("Let's role-play the buying signals bit") == ["b1"]


# ---- what the model reads -----------------------------------------------------------


def test_the_call_is_a_cached_block_and_the_turn_says_what_kind_of_reply_is_needed():
    run, calls = scripted(reply(intent="explain", answer="The price objection at 00:22 cost you the deal.", insightIds=["o1"], citations=[{"lineId": "L4", "quote": "too expensive"}]))
    history = [{"role": "user", "text": "Coach me"}, {"role": "assistant", "text": "Warm opening; handle price next time.", "intent": "opening"}]
    discuss_call(
        "What went wrong?",
        LINES,
        BRIEF,
        META,
        history,
        state={"covered": ["s1"], "scoreSaid": True},
        longitudinal={"earlierCalls": 0},
        organization_id="org1",
        user_id="u1",
        request_id="req-1",
        run=run,
    )
    sent = calls[0]
    context, turn = sent["content"]
    assert context["cache_control"] == {"type": "ephemeral"}
    assert "L4 [00:22] Speaker 2: That's too expensive" in context["text"]
    assert "[o1] IMPROVE · objection handling · 00:22 (L4)" in context["text"]
    assert "Score: 4.2/10 (Needs improvement)" in context["text"]
    assert "don't compare with past performance" in context["text"]
    # Nothing about this question is in the cached block; the question is the turn's last line.
    assert "What went wrong?" not in context["text"]
    assert "Kind of reply: explain" in turn["text"]
    assert "Most useful to bring up now: [o1]" in turn["text"]
    assert "Already covered in this conversation: s1" in turn["text"]
    assert "score has already been said" in turn["text"]
    assert "You (opening): Warm opening" in turn["text"]
    assert turn["text"].rstrip().endswith("What went wrong?")
    assert sent["name"] == "call_discussion" and sent["organization_id"] == "org1" and sent["request_id"] == "req-1"
    assert sent["max_tokens"] < 3000


def test_a_manager_hears_about_the_salesperson_by_name_and_the_opening_language_is_set():
    run, calls = scripted(reply(intent="opening", answer="Priya opened warmly. Next time she should handle the price objection."))
    discuss_call("", LINES, BRIEF, META, [], mode="opening", language="ta", asker={"isSalesperson": False}, organization_id=None, user_id="u1", run=run)
    turn = calls[0]["content"][1]["text"]
    assert "refer to Priya by name" in turn
    assert "Language: write in Tamil." in turn
    assert "They pressed 'Coach me'" in turn


def test_a_long_reply_gets_room_and_a_missing_review_is_said_plainly():
    run, calls = scripted(reply(intent="full_review", answer="## Overall\nA hard call.\n\n## Fix first\n- Price"))
    discuss_call("Give me the complete review", LINES, {"missing": True}, META, [], organization_id=None, user_id="u1", run=run)
    assert calls[0]["max_tokens"] >= 3000
    assert "No review is saved for this call" in calls[0]["content"][0]["text"]


# ---- checking the reply ----------------------------------------------------------------


def shaped(raw, question="", state=None, mode=None):
    state = state or {}
    plan = detect_intent(question, state, [], mode)
    plan["focus"] = select_focus(plan, BRIEF, state, LINES)["ids"]
    return shape_reply(raw, LINES, BRIEF, plan, state)


def test_the_opening_says_all_three_parts_never_the_score_and_nothing_else():
    out = shaped(
        reply(
            intent="opening",
            answer=(
                "Great question! You scored 4.2 out of 10 on this call.\n"
                "1. What you missed: at 00:22 she said it was too expensive and you moved on.\n"
                "2. What to change: acknowledge the price, then ask 'What did the other quote include?'\n"
                "3. What to do next: call her today with a bulk rate for 200 shirts before the 14th.\n"
                "Also, your opening was warm. And you were polite."
            ),
        ),
        mode="opening",
    )
    assert "4.2" not in out["answer"] and "4.2" not in out["spoken"]
    assert not out["answer"].startswith("Great question")
    # The score line went; the three parts are kept, in order, and the extra lines are dropped.
    lines = out["answer"].split("\n\n")
    assert [line.split(":")[0] for line in lines] == ["What you missed", "What to change", "What to do next"]
    assert "polite" not in out["answer"]
    for label in ("What you missed:", "What to change:", "What to do next:"):
        assert label in out["spoken"]
    assert out["intent"] == "opening"
    assert out["insightIds"] == ["o1"]  # what the opening was about, even when the model didn't say


def test_a_long_opening_line_is_shortened_but_no_part_is_ever_dropped():
    long = " ".join(["and then something else happened in the call"] * 8)
    out = shaped(reply(intent="opening", answer=f"What you missed: {long}.\nWhat to change: ask about the budget first.\nWhat to do next: send the quote today."), mode="opening")
    assert "What to do next: send the quote today." in out["spoken"]
    assert "What to change: ask about the budget first." in out["spoken"]


def test_once_said_the_score_is_not_said_again_unless_asked():
    said = {"scoreSaid": True}
    out = shaped(reply(intent="explain", answer="The call scored 4.2/10. The price objection was not handled at 00:22."), "What went wrong?", said)
    assert out["answer"] == "The price objection was not handled at 00:22."
    out = shaped(reply(intent="score", answer="The call scored 4.2/10 because the price objection was not handled."), "Why did I get 4.2/10?", said)
    assert "4.2/10" in out["answer"]
    assert out["mentionsScore"] is True


def test_the_spoken_reply_is_plain_sentences_never_the_lists_on_screen():
    out = shaped(
        reply(
            intent="full_review",
            answer="## Overall\nA hard call.\n\n## What to fix first\n- **Price**: not handled at 00:22 (L4)\n- Budget never asked",
            spoken="",
        ),
        "Give me the complete review",
    )
    assert "#" not in out["spoken"] and "**" not in out["spoken"] and "- " not in out["spoken"] and "L4" not in out["spoken"]
    assert out["spoken"].startswith("Overall. A hard call.")
    assert out["answer"].startswith("## Overall")  # the screen keeps its structure


def test_a_long_reply_is_cut_at_a_sentence_end_and_a_conversational_reply_is_one_text():
    long = " ".join(f"Point {i} matters." for i in range(1, 12))
    out = shaped(reply(intent="improve", answer=long, spoken="Something else entirely."), "How can I improve?")
    # Shown and spoken are the same words; what is said stops at three sentences.
    assert out["spoken"] == "Point 1 matters. Point 2 matters. Point 3 matters."
    assert out["answer"].startswith(out["spoken"])


def test_short_and_sweet_every_kind_of_reply_is_brief_when_spoken():
    wordy = " ".join(f"Sentence number {i} explains one more thing about the call in some detail." for i in range(1, 12))
    for question, mode, limit in [("", "opening", 75), ("ok", None, 22), ("What went wrong?", None, 40), ("How can I improve?", None, 45), ("What did I do well?", None, 32)]:
        out = shaped(reply(intent="general", answer=wordy), question, mode=mode)
        assert len(out["spoken"].split()) <= limit, (question or "opening", len(out["spoken"].split()))
        assert len(out["answer"].split()) <= int(limit * 1.3) + 1


def test_asking_for_detail_gives_more_room_but_never_an_endless_monologue():
    wordy = " ".join(f"Sentence number {i} explains one more thing." for i in range(1, 12))
    short = shaped(reply(intent="explain", answer=wordy), "What went wrong?")
    long = shaped(reply(intent="explain", answer=wordy), "Explain in detail what went wrong")
    assert detect_intent("Explain in detail what went wrong", {}, [])["detail"] is True
    assert len(long["spoken"].split()) > len(short["spoken"].split())
    assert len(long["spoken"].split()) <= 80


def test_a_long_quote_from_the_call_is_cut_when_spoken_but_kept_on_screen():
    answer = 'At 01:17 you said "I will have to check that and get back to you." That left her question open.'
    out = shaped(reply(intent="moment", answer=answer), "What about 1:17?")
    assert '"I will have to check that…".' in out["spoken"]
    assert "get back to you" in out["answer"]
    # Words the coach suggests saying are the point: never cut.
    suggested = shorten_quotes('Next time you could have said "Let me confirm the sponsor-logo price before we hang up."')
    assert "before we hang up" in suggested


def test_long_sentences_are_held_to_a_word_budget_too():
    wordy = " ".join(["This sentence goes on and on about the price objection and what happened next in the call."] * 4)
    out = shaped(reply(intent="quick", answer=wordy), "ok")
    assert len(out["spoken"].split()) <= 40
    assert out["spoken"].endswith(".")


def test_a_closing_question_survives_the_cut_and_decides_whether_the_coach_waits():
    four = "You opened warmly at 00:00. The price objection at 00:22 cost you. Acknowledge it, then explain the bulk value. Want to practise that?"
    out = shaped(reply(intent="opening", answer=four), mode="opening")
    assert out["spoken"].endswith("Want to practise that?")
    assert out["awaitsReply"] is True
    # The model said it would wait, but nothing it says asks anything: no listening.
    flat = shaped(reply(intent="improve", answer="Acknowledge the price, then explain the bulk value.", awaitsReply=True), "How can I improve?")
    assert flat["awaitsReply"] is False


def test_a_sentence_ending_in_a_quote_still_counts_as_a_sentence():
    assert cap_sentences('Ask: "Is that extra?" Then wait. Then quote.', 2) == 'Ask: "Is that extra?" Then wait.'
    # ...but a quoted question in the middle of a sentence doesn't end it.
    text = "If you'd asked 'Do you have a budget in mind?' first, you'd have known. Then quote."
    assert cap_sentences(text, 1) == "If you'd asked 'Do you have a budget in mind?' first, you'd have known."


def test_a_cut_reply_never_ends_on_a_lead_in_to_what_was_cut():
    text = "You quoted before knowing her budget, so the price had nothing to stand on. The second miss came at the end. At 01:22 she said they decide this week."
    assert cap_sentences(text, 2) == "You quoted before knowing her budget, so the price had nothing to stand on."


def test_a_suggested_question_in_quotes_is_not_the_coach_asking_and_does_not_open_the_mic():
    out = shaped(reply(intent="moment", answer="That was an opening. Something like 'Are the other suppliers quoting two-side printing?'"), "What about 0:30?")
    assert out["awaitsReply"] is False


def test_words_the_coach_suggests_are_not_flagged_as_misquotes():
    out = verify_answer(
        {"answer": 'Before quoting, you could have asked: "Do you have a budget per shirt in mind?"', "citations": [], "grounded": "both", "followUps": []},
        LINES,
    )
    assert out["warnings"] == []


def test_how_to_improve_builds_on_what_was_just_discussed():
    assert focus_for("How can I fix that?", {"covered": ["o1", "m1"], "lastInsights": ["m1"]}) == ["m1"]
    # Nothing discussed yet: the most important thing not yet covered.
    assert focus_for("How can I improve?", {"covered": ["o1"]}) == ["m1", "b1"]


def test_greetings_filler_and_sign_offs_are_cut():
    assert strip_filler("Great question! Sure, the price objection was the issue. I hope this helps!") == "The price objection was the issue."
    assert strip_filler("Hi there, you rushed the close.") == "You rushed the close."
    assert speakable("**Ask** about the budget (L3) at 00:15.") == "Ask about the budget at 00:15."
    assert cap_sentences("One. Two. Three.", 2) == "One. Two."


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
    out = verify_answer({"answer": 'The customer said "we are ready to sign today" at the end.', "citations": [], "grounded": "transcript", "followUps": []}, LINES)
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


def test_insight_ids_the_brief_doesnt_have_are_dropped_and_skills_are_remembered():
    out = shaped(reply(intent="improve", answer="Ask about the budget first.", insightIds=["m1", "zz9"]), "How can I improve?")
    assert out["insightIds"] == ["m1"]
    assert out["skills"] == ["discovery"]


def test_a_reply_that_asks_something_back_waits_for_the_answer():
    out = shaped(reply(intent="improve", answer="Try asking about the budget first. What would you say?"), "How can I improve?")
    assert out["awaitsReply"] is True


def test_a_role_play_line_stays_in_character_and_is_not_trimmed_as_coaching():
    out = shaped(reply(intent="roleplay", answer="Hi. Honestly, 650 each is a lot — another vendor quoted much less.", roleplay="none"), "Let's role-play")
    assert out["roleplay"] == "start"
    assert out["answer"].startswith("Hi.")  # a customer may say hello
    assert out["grounded"] == "suggestion" and out["warnings"] == []
    assert out["awaitsReply"] is True
    assert out["insightIds"] == ["o1"]
    ended = shaped(reply(intent="roleplay", answer="You acknowledged the price well. Next, ask about their budget.", roleplay="continue"), "How did I do?", {"roleplayActive": True})
    assert ended["roleplay"] == "end"


def test_a_non_english_question_takes_the_kind_of_reply_the_model_gave():
    out = shaped(reply(intent="improve", answer="பட்ஜெட் பற்றி முதலில் கேளுங்கள்."), "நான் என்ன கேட்டிருக்க வேண்டும்?")
    assert out["intent"] == "improve"


def test_an_empty_question_or_answer_is_an_error_not_a_blank_reply():
    run, _ = scripted(reply(answer=""))
    with pytest.raises(ValueError):
        discuss_call("   ", LINES, BRIEF, META, [], organization_id=None, user_id="u1", run=run)
    with pytest.raises(ValueError):
        discuss_call("Why?", LINES, BRIEF, META, [], organization_id=None, user_id="u1", run=run)


# ---- earlier calls --------------------------------------------------------------------


def test_earlier_calls_are_only_compared_when_there_are_enough():
    assert "don't compare" in render_history({"earlierCalls": 0}, 4.2)
    one = render_history({"earlierCalls": 1, "reliable": False, "earlierScores": [{"date": "2026-11-20", "score": 6.5}]}, 4.2)
    assert "Only 1 earlier reviewed call (2026-11-20: 6.5/10)" in one and "Don't claim improvement" in one
    many = render_history(
        {
            "earlierCalls": 3,
            "reliable": True,
            "earlierAverage": 6.1,
            "earlierScores": [{"date": "2026-11-20", "score": 6.5}],
            "skills": [{"label": "Objection handling", "now": 3, "earlierAverage": 5.5, "earlierCalls": 3}],
            "recurring": [{"label": "an objection not handled", "earlierCalls": 2}],
            "earlierCoaching": [{"label": "Objection handling", "calls": 2}],
        },
        4.2,
    )
    assert "3 earlier reviewed calls; their average score: 6.1/10 (this call: 4.2/10)." in many
    assert "Objection handling: 3/10 on this call; 5.5/10 average over 3 earlier calls." in many
    assert "Keeps coming back: an objection not handled — on this call and on 2 earlier calls." in many
    assert "Objection handling (2 calls)" in many


def test_the_words_to_say_survive_the_cut():
    text = (
        "The biggest gap was at 00:30, when she said the price was high and you went straight to a generic quality claim instead of a question. "
        "Try 'What are the other suppliers offering at that price?'"
    )
    out = cap_words(cap_sentences(text, 2), 35)
    assert out.endswith("'What are the other suppliers offering at that price?'")
    # A suggested question is not the coach asking: it doesn't open the microphone.
    reply_out = shaped(reply(intent="opening", answer=text), mode="opening")
    assert reply_out["awaitsReply"] is False

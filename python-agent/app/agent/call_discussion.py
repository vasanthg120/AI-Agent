"""The AI Coach in conversation about one reviewed call.

The review itself (app.agent.call_intelligence) is analysis: it scores the call
and lists everything it found. This module is the other half — talking about
it with the person, the way a good sales manager would: say the one or two
things that matter, answer what was asked, give words they could use, practise
with them, and stop. It never re-reads the review aloud.

How a reply is made:

1. UNDERSTAND (code): what the person wants — the opening coaching, a quick
   answer, what went wrong, how to improve, a moment, a challenge to the
   feedback, a role-play, the complete review, a skill, progress over time,
   praise, the score, a draft — and whether they're repeating themselves.
   English is matched here; any other language is left to the model, which
   reports the kind of reply it gave.
2. RETRIEVE + PRIORITISE (code): from the ranked coaching brief NestJS built
   from the saved review (backend coaching-brief.ts), the insights worth
   bringing up now — the most important ones not yet covered in this
   conversation, or the ones the question points at (a skill, a moment).
3. REASON + RESPOND (one Claude call): the call context (transcript, brief,
   earlier-call facts) is a separate, cached block, so a conversation of many
   short questions doesn't pay for the whole call each time. The turn block
   says what kind of reply is needed, how long it may be, what's already been
   said and what's most useful now. The reply comes back through a tool: the
   on-screen answer, a separate spoken version, the insights it used, quotes.
4. CHECK (code): quotes are checked against the transcript (times and speakers
   come from the lines, never the model); greetings and filler are cut; the
   score isn't said again once said; the spoken reply is held to the length
   that kind of reply allows (an opening is never more than three sentences).
5. WAIT: the reply says whether the coach asked something back, so the voice
   can stop and listen.

No numbers are invented: scores, marks and earlier figures are the review's own.
"""

from __future__ import annotations

import json
import re
from typing import Any

from app.agent.anthropic_client import _run_forced_tool_extraction
from app.agent.call_copilot_analysis import VOICE_LANGUAGE_NAMES
from app.agent.call_intelligence import _quoted_in, clock, find_line, format_lines, speaker_name

MAX_HISTORY_TURNS = 10
MAX_ANSWER_CHARS = 6000
MAX_CITATIONS = 6
MAX_INSIGHTS_SHOWN = 14

INTENTS = (
    "opening",
    "quick",
    "explain",
    "improve",
    "moment",
    "challenge",
    "roleplay",
    "full_review",
    "skill",
    "progress",
    "praise",
    "score",
    "draft",
    "general",
)

# Short and sweet (the user, 2026-12-01: "it speaks too much"). The most sentences said aloud for
# each kind of reply (a conversational reply's on-screen text is held close to it too: it is the
# same text). Asking for detail ("explain more", "in detail") doubles the room — see DETAIL.
SPOKEN_SENTENCES = {
    "opening": 3,
    "quick": 2,
    "explain": 2,
    "improve": 3,
    "moment": 2,
    "challenge": 3,
    "roleplay": 3,
    "full_review": 6,
    "skill": 3,
    "progress": 2,
    "praise": 2,
    "score": 2,
    "draft": 1,
    "general": 2,
}
# ...and the most words: a sentence can be long, and a voice reply should not be.
SPOKEN_WORDS = {
    "opening": 75,
    "quick": 22,
    "explain": 40,
    "improve": 45,
    "moment": 40,
    "challenge": 40,
    "roleplay": 40,
    "full_review": 90,
    "skill": 50,
    "progress": 40,
    "praise": 32,
    "score": 32,
    "draft": 25,
    "general": 35,
}
# Spoken, a quote from the call is cut to its first few words ("you said 'I will have to check…'");
# the whole quote stays on screen with its play button.
SPOKEN_QUOTE_WORDS = 6
DETAIL = re.compile(
    r"\b(?:in )?detail(?:ed|s)?\b|\belaborate\b|\bexplain (?:more|further|it|that|why)\b|\btell me more\b|\bmore about\b|\bin depth\b|\bdeeper\b|"
    r"\bwalk me through\b|\bstep by step\b|\bbreak it down\b",
    re.IGNORECASE,
)
# Replies with a structured on-screen version (and a separate, short spoken one). Every other reply is one
# text, written to be heard and shown as it is.
STRUCTURED = ("full_review", "draft")

SKILL_LABELS = {
    "discovery": "requirement understanding and discovery",
    "listening": "active listening",
    "product_knowledge": "product and service knowledge",
    "communication": "communication and clarity",
    "objection_handling": "objection handling",
    "value_proposition": "explaining the value",
    "trust_building": "building trust",
    "opportunity": "spotting buying signals",
    "closure": "closing and next steps",
}

# ---- 1. understanding the message -----------------------------------------------------

_I = re.IGNORECASE
# First match wins: a "practice plan" is a draft, not a role-play.
_INTENT_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "full_review",
        re.compile(
            r"\b(?:complete|full|whole|entire|detailed|in-depth|in depth)\b.{0,25}\b(?:review|report|analysis|breakdown|feedback|picture|evaluation)\b|"
            r"\bgo (?:through|over) (?:the |my )?(?:whole |entire |complete )?(?:call|review|report)\b|\beverything (?:about|in|on) (?:the|this|my) (?:call|review)\b",
            _I,
        ),
    ),
    (
        "draft",
        re.compile(
            r"\be-?mail\b|\bdraft\b|\bwrite (?:me |up )?(?:a|an|the)\b|\bmessage to the (?:customer|client)\b|\bwhatsapp\b|"
            r"\b(?:coaching|action|practice|training|improvement) plan\b",
            _I,
        ),
    ),
    (
        "roleplay",
        re.compile(
            r"\brole[\s-]?play|\bpretend\b|\bact as\b|\byou be the customer\b|\bplay the customer\b|\bsimulat\w*|\bmock call\b|"
            r"\bpractis\w*|\bpractic\w*|\blet'?s (?:try|rehearse)\b|\brehears\w*",
            _I,
        ),
    ),
    (
        "challenge",
        re.compile(
            r"\bbut i (?:asked|said|did|told|explained|mentioned|offered|handled|covered|gave)\b|"
            r"\bi (?:did|already|actually) (?:ask|say|mention|explain|offer|tell|handle|cover|answer|give)\w*|\bi never said\b|"
            r"\bthat'?s (?:not true|wrong|unfair|incorrect|not right|not fair|not what happened)\b|\b(?:that is|this is) (?:wrong|incorrect|unfair)\b|"
            r"\bnot (?:true|fair|accurate)\b|\bi disagree\b|\bi don'?t agree\b|\byou'?re wrong\b|\byou are wrong\b|"
            r"\bwhy do you (?:say|think)\b|\bhow can you say\b|\bthe review (?:is|was|got it) wrong\b",
            _I,
        ),
    ),
    (
        "progress",
        re.compile(
            r"\b(?:previous|earlier|last|past|other|older) (?:calls?|times?|weeks?|months?|reviews?)\b|"
            r"\b(?:improv(?:ed|ing)|getting (?:better|worse)|progress|trend|over time|than before|compared? (?:to|with)|my history)\b",
            _I,
        ),
    ),
    (
        "praise",
        re.compile(r"\bwhat did i do (?:well|right|good)\b|\bwhat went (?:well|right)\b|\bstrengths?\b|\bpositives?\b|\bwhat worked\b|\bdid well\b", _I),
    ),
    (
        "explain",
        re.compile(
            r"\bwhat went wrong\b|\bwrong\b|\bmistakes?\b|\bwhere did i (?:go wrong|lose|fail|mess)\b|\bwhat did i (?:miss|do wrong)\b|"
            r"\bwhy (?:did|was|is) .{0,40}\b(?:low|bad|poor|lost|fail\w*)\b|\bbiggest (?:problem|issue|weakness|mistake)\b|\bweak(?:ness|nesses|est)?\b",
            _I,
        ),
    ),
    (
        "improve",
        re.compile(
            r"\bhow (?:can|do|should|could|would) i (?:improve|do better|get better|fix|handle|have handled|respond|reply|answer|say|ask)\b|"
            r"\bwhat should i (?:have )?(?:said|asked|done|say|ask|do)\b|\bwhat (?:could|would) i have (?:said|asked|done)\b|\bbetter way\b|\bnext time\b|\binstead\b|"
            r"\btips?\b|\badvice\b|\bsuggest\w*|\bimprove\b|\bexamples?\b|\bexact words\b|\bwhat would you (?:say|do|have said)\b|\bhow to\b|\bhow should\b",
            _I,
        ),
    ),
    ("score", re.compile(r"\bscored?\b|\brating\b|\brated\b|\bmarks?\b|\bout of (?:10|ten)\b|/10\b|\bgrade\b|\bwhy did i get\b", _I)),
]

_SKILL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("objection_handling", re.compile(r"\bobjections?\b|\bpush ?back\b|\btoo expensive\b|\bprice concern\b|\bnegotiat\w*", _I)),
    ("discovery", re.compile(r"\bdiscovery\b|\bquestioning\b|\basking questions\b|\bprobing\b|\bcustomer'?s? needs\b|\brequirements?\b|\bbudget\b|\bqualif\w*", _I)),
    ("listening", re.compile(r"\blisten\w*|\binterrupt\w*|\btalk(?:ed|ing)? too much\b", _I)),
    ("product_knowledge", re.compile(r"\bproduct knowledge\b|\bknowledge of the product\b|\btechnical\b", _I)),
    ("communication", re.compile(r"\bcommunicat\w*|\bclarity\b|\btone\b|\bconfiden\w*|\bpace\b|\bfiller words?\b", _I)),
    ("value_proposition", re.compile(r"\bvalue\b|\bpitch\w*|\bpersua\w*|\bbenefits?\b|\bselling points?\b|\busp\b", _I)),
    ("trust_building", re.compile(r"\btrust\b|\brapport\b|\brelationship\b|\bempath\w*", _I)),
    ("opportunity", re.compile(r"\bbuying signals?\b|\bopportunit\w*|\bupsell\w*|\bcross[\s-]?sell\w*", _I)),
    ("closure", re.compile(r"\bclos(?:e|ing)\b|\bnext steps?\b|\bcommitment\b|\bfollow[\s-]?up\b(?! e-?mail)", _I)),
]

_SKILL_FOCUS_WORDS = re.compile(r"\b(?:help me with|work on|focus on|get better at|teach me|tips? (?:on|for)|improve my|how was my|how is my|my)\b", _I)
_MOMENT = re.compile(
    r"\bwhen (?:the customer|the client|he|she|they) (?:said|asked|mentioned|told|raised|brought up|wanted|objected)\b|"
    r"\bat the (?:start|beginning|end)\b|\bthat (?:moment|part|bit)\b|\bthe part where\b|\bright after\b",
    _I,
)
_TIME = re.compile(r"\b(\d{1,2}):([0-5]\d)\b")
_ROLEPLAY_END = re.compile(
    r"^\s*(?:stop|end|done|enough|ok(?:ay)? stop)\b|\b(?:end|stop|finish|exit|quit) (?:the |this )?(?:role[\s-]?play|practi\w+|exercise|simulation|scene)\b|"
    r"\bhow did i do\b|\bout of character\b|\bgive me (?:some )?feedback\b|\bthat'?s enough\b|\blet'?s stop\b",
    _I,
)
_WORD = re.compile(r"[\w']+", re.UNICODE)


def _words(text: str) -> set[str]:
    return {w.lower() for w in _WORD.findall(text) if len(w) > 1}


def _same_question(a: str, b: str) -> bool:
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return False
    if wa == wb:
        return True
    return len(wa) >= 3 and len(wa & wb) / len(wa | wb) >= 0.8


def detect_intent(question: str, state: dict, history: list[dict], mode: str | None = None) -> dict:
    """What the person wants from this reply (see the module docstring, step 1)."""
    if mode == "opening":
        return {"intent": "opening", "skill": None, "at": None, "repeat": False, "repeatOf": None, "roleplayPhase": None, "detail": False}
    text = question.strip()
    plan: dict[str, Any] = {"intent": None, "skill": None, "at": None, "repeat": False, "repeatOf": None, "roleplayPhase": None, "detail": False}
    # Asked for more: the one time a reply may run longer.
    plan["detail"] = bool(DETAIL.search(text))

    if state.get("roleplayActive"):
        # While practising, what they say is their line in the scene — until they step out of it.
        plan["intent"] = "roleplay"
        plan["roleplayPhase"] = "end" if _ROLEPLAY_END.search(text) else "continue"
        return plan

    for intent, pattern in _INTENT_PATTERNS:
        if pattern.search(text):
            plan["intent"] = intent
            break
    time = _TIME.search(text)
    if time:
        plan["at"] = int(time.group(1)) * 60 + int(time.group(2))
    if plan["intent"] in (None, "explain", "improve", "praise", "score") and (time or _MOMENT.search(text)):
        plan["intent"] = "moment"
    for skill, pattern in _SKILL_PATTERNS:
        if pattern.search(text):
            plan["skill"] = skill
            break
    if plan["skill"] and plan["intent"] is None:
        plan["intent"] = "skill" if _SKILL_FOCUS_WORDS.search(text) or len(_words(text)) <= 6 else "general"
    if plan["intent"] == "roleplay":
        plan["roleplayPhase"] = "start"
    if plan["intent"] is None:
        plan["intent"] = "general" if plan["detail"] or len(_words(text)) > 7 else "quick"

    # Asked before: say it differently (more simply, an example) — never the same reply again.
    turns = history[-MAX_HISTORY_TURNS:]
    for i, turn in enumerate(turns):
        if turn.get("role") == "user" and _same_question(text, str(turn.get("text", ""))):
            plan["repeat"] = True
            reply = next((t for t in turns[i + 1 :] if t.get("role") == "assistant"), None)
            plan["repeatOf"] = str(reply.get("text", ""))[:400] if reply else None
            break
    return plan


# ---- 2. what to bring up --------------------------------------------------------------


def select_focus(plan: dict, brief: dict, state: dict, lines: list[dict]) -> dict:
    """The insight ids worth bringing up in this reply, and the transcript lines a moment points to."""
    insights = [x for x in brief.get("insights") or [] if isinstance(x, dict) and x.get("id")]
    covered = set(state.get("covered") or [])
    improve = [x for x in insights if x.get("tone") == "improve"]
    positive = [x for x in insights if x.get("tone") == "positive"]
    intent = plan["intent"]
    skill = plan.get("skill")

    def fresh(items: list[dict]) -> list[dict]:
        # Nothing new left: the most important again (to be said differently, never repeated word for word).
        return [x for x in items if x["id"] not in covered] or items

    focus: list[dict] = []
    if intent == "opening":
        # What they missed (a missed moment first), and what to change about it.
        missed = [x for x in improve if x.get("kind") in ("missed", "objection", "question", "signal")]
        focus = (missed or improve)[:1]
        if not focus:
            focus = positive[:1]
    elif intent == "explain":
        # What went wrong: something not said yet.
        pool = [x for x in improve if x.get("skill") == skill] if skill else improve
        focus = fresh(pool or improve)[:2]
    elif intent in ("quick", "general", "improve"):
        # "How do I fix it?", "why?": most likely about what was just discussed — build on it.
        known = {x["id"]: x for x in insights}
        last = [known[i] for i in state.get("lastInsights") or [] if i in known and known[i].get("tone") == "improve"]
        if skill:
            pool = [x for x in insights if x.get("skill") == skill]
            focus = (pool or fresh(improve))[: 1 if intent == "quick" else 2]
        else:
            focus = (last or fresh(improve))[: 1 if intent == "quick" else 2]
    elif intent == "score":
        focus = improve[:2] if (brief.get("scoreOutOf10") or 0) < 8 else positive[:2]
    elif intent == "praise":
        pool = [x for x in positive if x.get("skill") == skill] if skill else positive
        focus = fresh(pool or positive)[:2]
    elif intent == "skill":
        focus = [x for x in insights if x.get("skill") == skill][:4]
    elif intent == "moment":
        if plan.get("at") is not None:
            near = [x for x in insights if isinstance(x.get("at"), (int, float)) and abs(x["at"] - plan["at"]) <= 20]
            focus = sorted(near, key=lambda x: abs(x["at"] - plan["at"]))[:3]
        else:
            # "When the customer said…": the model finds the line; the findings about that skill come along.
            focus = [x for x in insights if skill and x.get("skill") == skill][:2]
    elif intent == "challenge":
        known = {x["id"]: x for x in insights}
        focus = [known[i] for i in state.get("lastInsights") or [] if i in known][:3]
    elif intent == "roleplay":
        if plan.get("roleplayPhase") == "start":
            practisable = [x for x in improve if x.get("kind") in ("objection", "missed", "question", "signal")]
            pool = [x for x in practisable if x.get("skill") == skill] if skill else practisable
            focus = (pool or practisable or improve)[:1]
        else:
            known = {x["id"]: x for x in insights}
            focus = [known[i] for i in state.get("lastInsights") or [] if i in known][:2]
    elif intent == "progress":
        focus = improve[:2]

    moment_lines: list[str] = []
    if plan.get("at") is not None:
        moment_lines = [ln["id"] for ln in lines if isinstance(ln.get("at"), (int, float)) and abs(ln["at"] - plan["at"]) <= 15][:8]
    return {"ids": [x["id"] for x in focus], "items": focus, "lines": moment_lines}


# ---- 3. what the model reads ----------------------------------------------------------

COACH_TOOL = {
    "name": "coach_reply",
    "description": "Your reply to the person about this one call.",
    "input_schema": {
        "type": "object",
        "properties": {
            "intent": {"type": "string", "enum": list(INTENTS), "description": "The kind of reply this is: what the person needed from you."},
            "answer": {
                "type": "string",
                "description": (
                    "Your reply. Usually a few plain sentences written to be heard — the same words are shown and spoken. Markdown (short "
                    "headed sections, lists, bold) only for a complete review, a plan, a script or an email. Refer to moments by their time, "
                    "e.g. 'at 01:42'. Double quotes only for exact words from the call; put words you suggest in single quotes."
                ),
            },
            "spoken": {
                "type": "string",
                "description": (
                    "Only for a complete review, plan, script or email: the short spoken version — natural sentences, no headings, bullets, "
                    "symbols, ids or line numbers, never a reading of the lists. Empty for every other reply."
                ),
            },
            "insightIds": {
                "type": "array",
                "maxItems": 6,
                "items": {"type": "string"},
                "description": "Ids of the coaching brief's insights this reply is about (e.g. o1, s2).",
            },
            "citations": {
                "type": "array",
                "maxItems": MAX_CITATIONS,
                "items": {
                    "type": "object",
                    "properties": {
                        "lineId": {"type": "string", "description": "The transcript line id, e.g. L7."},
                        "quote": {"type": "string", "description": "Exact words from that line (use … for words left out)."},
                    },
                    "required": ["lineId", "quote"],
                },
                "description": "The transcript moments the reply rests on. Empty for an in-character role-play line.",
            },
            "grounded": {
                "type": "string",
                "enum": ["transcript", "report", "both", "not_in_call", "suggestion"],
                "description": (
                    "transcript/report/both: what the reply rests on. not_in_call: the call doesn't show it (say so). "
                    "suggestion: words, a script, an email, a plan or a role-play line written by you, built on this call."
                ),
            },
            "followUps": {
                "type": "array",
                "maxItems": 3,
                "items": {"type": "string"},
                "description": "Up to three short things they might ask next, in their own words (e.g. 'What should I have asked?'). Nothing already covered.",
            },
            "awaitsReply": {"type": "boolean", "description": "True when you ended by asking them something and should now wait for their answer."},
            "roleplay": {
                "type": "string",
                "enum": ["none", "start", "continue", "end"],
                "description": "start: you opened a role-play as the customer. continue: you replied in character. end: you stepped out to give feedback. none otherwise.",
            },
        },
        "required": ["intent", "answer", "spoken", "insightIds", "citations", "grounded", "followUps", "awaitsReply", "roleplay"],
    },
}

COACH_SYSTEM_PROMPT = (
    "You are Haive's AI Coach: an experienced sales manager talking with one person about ONE recorded sales call. You have the "
    "call's numbered transcript, a coaching brief worked out from the saved AI Coach review (ranked insights with ids), facts about "
    "earlier calls, and the conversation so far.\n\n"
    "How you work, silently (never describe these steps): understand what the person is really asking; find the moments in the "
    "transcript and brief that answer it; decide what matters most; reply with only that; then stop and let them talk.\n\n"
    "Coaching:\n"
    "- Short and sweet: talk like a busy manager in the corridor — one or two short sentences, the one thing that matters now. "
    "Longer only when they ask for detail or the complete review.\n"
    "- Quote at most a few words of the call (the moment's time says where); never read long lines out.\n"
    "- Never read the review out. The score, the skill marks and the lists are already on their screen: don't recite them, don't "
    "repeat the score unless asked, and don't summarise the call unless asked.\n"
    "- Don't repeat a point already made in this conversation unless they ask about it; build on it instead.\n"
    "- Be specific: tie each point to a moment of the call (its time, e.g. 'at 02:14') and what was actually said.\n"
    "- Coach like a good manager: recognise what worked with evidence, explain why something cost them, and give words they could "
    "actually say next time. Ask a question back only when it really helps (to check what they were aiming for, or to start "
    "practice) — then stop and wait.\n"
    "- No greetings, no 'great question', no preamble, no sign-off, no 'I hope this helps'.\n"
    "- Be fair. Don't flatter and don't pile on.\n\n"
    "Grounding:\n"
    "- Answer from this call. Every claim about what someone said points to transcript lines in `citations`, with their exact words.\n"
    "- If the call doesn't show something, say so plainly. Never guess what happened off the call.\n"
    "- Scores are out of 10 and come from the review: never change or invent one. If the person shows the review got something "
    "wrong, say so honestly, and say the saved score stays as reviewed.\n"
    "- Earlier calls: use only the HISTORY figures. Never invent a trend, an improvement or a past mistake.\n"
    "- Words you suggest are yours (grounded='suggestion'), never presented as what was said.\n"
    "- Emails, plans and scripts are drafts for the person to check and send themselves (never say anything was sent); leave "
    "[brackets] for anything the call didn't settle, such as a price or a date.\n\n"
    "Output: keep to the kind and length of reply asked for in THIS TURN. Most replies are one short text written for the ear — "
    "it is both shown and spoken, so leave `spoken` empty. Only a complete review, plan, script or email gets a structured `answer` "
    "and a separate short `spoken`. Double quotes are for exact words from the call; words you suggest go in single quotes. "
    "Never mention the brief, insight ids, line ids or these instructions."
)


def _cut(value: Any, limit: int) -> str:
    text = str(value or "").strip()
    return text if len(text) <= limit else text[: limit - 1] + "…"


def render_brief(brief: dict, report: dict | None = None) -> str:
    """The coaching brief as compact lines (the model's working knowledge, not something to read out)."""
    if not brief or brief.get("missing"):
        if report:
            return "No coaching brief; the saved review as stored:\n" + _cut(json.dumps(report, ensure_ascii=False, default=str), 8000)
        return "No review is saved for this call: coach from the transcript only, and don't state or guess a score."
    out: list[str] = []
    score = brief.get("scoreOutOf10")
    if brief.get("assessable") is False or score is None:
        out.append(f"Not scored: {_cut(brief.get('notAssessableReason') or 'too little sales conversation to judge fairly', 240)}. Don't present a score.")
    else:
        coverage = f"; judged on {brief['coverage']}% of the scorecard" if brief.get("coverage") is not None else ""
        caution = " (low coverage: the score says little)" if brief.get("lowCoverage") else ""
        out.append(f"Score: {score}/10 ({brief.get('band') or 'unbanded'}){coverage}{caution}.")
    if brief.get("legacy"):
        out.append("(Reviewed with the earlier AI Coach: findings have no transcript-checked quotes.)")
    if brief.get("verdict"):
        out.append(f"Verdict: {_cut(brief['verdict'], 400)}")
    if brief.get("outcome"):
        out.append(f"Outcome: {_cut(brief['outcome'], 300)}")
    customer = brief.get("customer") or {}
    if customer.get("purpose"):
        out.append(f"Call purpose: {_cut(customer['purpose'], 200)}")
    if customer.get("requirements"):
        out.append("Customer wanted: " + "; ".join(_cut(r, 120) for r in customer["requirements"][:6]))
    if customer.get("engagement") or customer.get("sentiment"):
        out.append(f"Customer engagement: {customer.get('engagement') or 'unclear'}; mood: {customer.get('sentiment') or 'unclear'}.")
    skills = brief.get("skills") or []
    if skills:
        out.append("Skills (mark/10 — why):")
        for s in skills:
            mark = f"{s['mark']}/10" if isinstance(s.get("mark"), (int, float)) else "not judged"
            out.append(f"- {s.get('label') or s.get('key')}: {mark}" + (f" — {_cut(s.get('reason'), 220)}" if s.get("reason") else ""))
    insights = [x for x in brief.get("insights") or [] if isinstance(x, dict)][:MAX_INSIGHTS_SHOWN]
    if insights:
        out.append("Insights, most important first:")
        for x in insights:
            where = clock(x["at"]) if isinstance(x.get("at"), (int, float)) else ""
            if x.get("lineId"):
                where = f"{where} ({x['lineId']})".strip()
            parts = [f"- [{x['id']}] {'STRENGTH' if x.get('tone') == 'positive' else 'IMPROVE'}"]
            if x.get("skill"):
                parts.append(SKILL_LABELS.get(x["skill"], x["skill"]))
            if where:
                parts.append(where)
            line = " · ".join(parts) + f" — {_cut(x.get('text'), 260)}"
            if x.get("quote"):
                line += f' Words: "{_cut(x["quote"], 160)}"'
            if x.get("better"):
                line += f" Better: {_cut(x['better'], 220)}"
            out.append(line)
    tips = brief.get("tips") or []
    if tips:
        out.append("Coaching tips from the review:")
        for t in tips[:5]:
            out.append("- " + " — ".join(_cut(t.get(k), 200) for k in ("change", "how", "example") if t.get(k)))
    if brief.get("nextActions"):
        out.append("Next actions: " + "; ".join(_cut(a, 160) for a in brief["nextActions"][:5]))
    if brief.get("expertWouldHaveDone"):
        out.append("An expert would have: " + "; ".join(_cut(a, 160) for a in brief["expertWouldHaveDone"][:4]))
    return "\n".join(out)


def render_history(history: dict, current_score: Any) -> str:
    """Earlier-call facts, worded so a trend is only ever claimed from enough calls."""
    lines: list[str] = []
    n = int((history or {}).get("earlierCalls") or 0)
    if n == 0:
        lines.append("No earlier reviewed calls by this salesperson: don't compare with past performance.")
    elif not history.get("reliable"):
        first = (history.get("earlierScores") or [{}])[0]
        lines.append(
            f"Only {n} earlier reviewed call" + (f" ({first.get('date')}: {first.get('score')}/10)" if first.get("score") is not None else "")
            + " — too few to talk about a trend. Don't claim improvement or decline."
        )
    else:
        now = f" (this call: {current_score}/10)" if isinstance(current_score, (int, float)) else ""
        lines.append(f"{n} earlier reviewed calls; their average score: {history.get('earlierAverage')}/10{now}.")
        scores = history.get("earlierScores") or []
        if scores:
            lines.append("Earlier scores, newest first: " + "; ".join(f"{s.get('date')}: {s.get('score')}/10" for s in scores))
        for s in history.get("skills") or []:
            now_mark = f"{s['now']}/10 on this call" if isinstance(s.get("now"), (int, float)) else "not judged on this call"
            lines.append(f"- {s.get('label')}: {now_mark}; {s.get('earlierAverage')}/10 average over {s.get('earlierCalls')} earlier calls.")
        for r in history.get("recurring") or []:
            lines.append(f"- Keeps coming back: {r.get('label')} — on this call and on {r.get('earlierCalls')} earlier calls.")
    coaching = (history or {}).get("earlierCoaching") or []
    if coaching:
        lines.append(
            "Your earlier coaching conversations on this person's calls were about: "
            + ", ".join(f"{c.get('label')} ({c.get('calls')} call{'s' if c.get('calls') != 1 else ''})" for c in coaching)
            + "."
        )
    return "\n".join(lines)


def call_context(lines_text: str, truncated: bool, brief: dict, meta: dict, history: dict, report: dict | None = None) -> str:
    """Everything about the call that stays the same through a conversation (cached between questions)."""
    return "\n".join(
        [
            "THE CALL",
            f"Kind: {meta.get('categoryLabel') or meta.get('category') or 'call'}; length: {clock(meta.get('durationSeconds'))}; "
            f"salesperson: {meta.get('employeeName') or 'unknown'}; customer: {meta.get('customerName') or 'not identified'}; "
            f"speakers separated: {'yes' if meta.get('speakersSeparated') else 'no (who said what was worked out from the words)'}.",
            "",
            "TRANSCRIPT" + (" (cut: too long to include in full)" if truncated else ""),
            lines_text or "(no transcript lines)",
            "",
            "COACHING BRIEF (your working knowledge from the saved review — never read it out)",
            render_brief(brief, report),
            "",
            "HISTORY (this salesperson's earlier reviewed calls, from saved reviews)",
            render_history(history, (brief or {}).get("scoreOutOf10")),
        ]
    )


def _length_guide(plan: dict, brief: dict, history: dict) -> str:
    """How long this reply may be, in words the model follows. Short and sweet unless they asked for detail."""
    guide = _short_guide(plan, brief, history)
    if plan.get("detail") and plan["intent"] not in ("full_review", "draft", "roleplay"):
        guide += " They asked for detail: you may use up to 5 short sentences — still no lists, still only what matters."
    return guide


def _short_guide(plan: dict, brief: dict, history: dict) -> str:
    intent = plan["intent"]
    skill = SKILL_LABELS.get(plan.get("skill") or "", plan.get("skill") or "")
    if intent == "opening":
        three = (
            "Write exactly three lines, each ONE short sentence, each on its own line, in this order:\n"
            "1. What they missed — the most important moment they missed, with its time.\n"
            "2. What to change — how to handle it next time, with the few words to say.\n"
            "3. What to do next — the next step with this customer (from the review's next actions when there are any).\n"
            "Start each line with a short label in the reply language (in English: 'What you missed:', 'What to change:', "
            "'What to do next:'). About 60 words in total. No score, no greeting, no other lines."
        )
        if brief.get("missing") or not (brief.get("insights") or []):
            return "Opening coaching with no review findings: work from the transcript. " + three
        if brief.get("assessable") is False:
            return "Opening coaching on a call that couldn't be scored: line 1 says briefly why it couldn't be scored. " + three
        return "Opening coaching. " + three
    if intent == "quick":
        return "One short sentence, under 20 words."
    if intent == "explain":
        return "What went wrong: the main issue and why it cost them, in 1–2 short sentences, under 35 words. One issue, not a list."
    if intent == "improve":
        return "How to do better: the better approach and one short line they could say, in 1–2 sentences, under 40 words."
    if intent == "moment":
        return "About one moment: what happened and what would have worked better, in 1–2 short sentences, under 35 words."
    if intent == "challenge":
        return (
            "They're disputing your feedback. Re-check the transcript. If they're right, say so plainly and correct the point (the saved score "
            "stays as reviewed); if not, point to the words, respectfully. 2 short sentences, under 40 words."
        )
    if intent == "roleplay":
        phase = plan.get("roleplayPhase")
        if phase == "start":
            return (
                "Start a role-play (roleplay='start'): a few words to set the scene (e.g. 'Let's practise — I'm the customer.'), then ONE short "
                "line AS THE CUSTOMER, using what the customer actually said or wanted in this call. Then stop and wait (awaitsReply=true)."
            )
        if phase == "end":
            return (
                "End the role-play (roleplay='end'): step out of character — one thing that worked and one to do differently, using their own "
                "words from this conversation. 2 short sentences, under 40 words."
            )
        return (
            "Role-play in progress: you are the customer (roleplay='continue', awaitsReply=true). One or two short lines a real customer would "
            "say, reacting to how well they handled it: warm up if they did well, push back if not. No coaching in character. If they've "
            "handled it well over a few exchanges, close the scene and give feedback instead (roleplay='end')."
        )
    if intent == "full_review":
        return (
            "They asked for the complete review. On screen: a structured review with short headed sections (overall, what worked, what to fix "
            "first, the skills that held the score down, next steps). Spoken: the main points in 4–6 short sentences — not every item."
        )
    if intent == "skill":
        return f"Focus on {skill or 'the skill they named'}: how they did on it (with a moment) and one way to get better, with one short example line. 2–3 short sentences, under 50 words."
    if intent == "progress":
        if (history or {}).get("reliable"):
            return "Compare with earlier calls using ONLY the HISTORY figures: what improved and what keeps coming back. 1–2 short sentences, under 40 words."
        return "There isn't enough earlier history to compare: say so in one short sentence (with the number of earlier calls), then one point from this call."
    if intent == "praise":
        return "What went well: the one best thing, the moment, and why it worked. 1–2 short sentences, under 30 words."
    if intent == "score":
        return "The score: say it once, and the one thing that held it down most (or lifted it). 1–2 short sentences, under 30 words."
    if intent == "draft":
        return "Write what they asked for (email, plan or script) on screen. Spoken: one short sentence on what to check before using it."
    return "Answer what they asked, directly, in 1–2 short sentences, under 30 words."


def turn_text(
    plan: dict,
    focus: dict,
    state: dict,
    history: list[dict],
    question: str,
    brief: dict,
    meta: dict,
    longitudinal: dict,
    *,
    asker: dict,
    language: str | None,
    by_voice: bool,
) -> str:
    """What changes from question to question: the kind of reply needed, what to bring up, the conversation, the message."""
    name = meta.get("employeeName") or "the salesperson"
    parts = ["THIS TURN"]
    if asker.get("isSalesperson", True):
        parts.append(f"Talking with: {name}, the salesperson, about their own call — always 'you', never '{name}' or 'he/she'.")
    else:
        parts.append(f"Talking with: a manager or colleague about {name}'s call — refer to {name} by name; the coaching is for {name}.")
    parts.append(f"Kind of reply: {plan['intent']} — {_length_guide(plan, brief, longitudinal)}")
    if plan.get("skill") and plan["intent"] != "skill":
        parts.append(f"Skill they mentioned: {SKILL_LABELS.get(plan['skill'], plan['skill'])}.")
    if plan.get("at") is not None:
        span = f" — lines {focus['lines'][0]}–{focus['lines'][-1]}" if focus.get("lines") else " — no transcript lines there"
        parts.append(f"Moment they mean: around {clock(plan['at'])}{span}.")
    if focus.get("items"):
        parts.append("Most useful to bring up now: " + "; ".join(f"[{x['id']}] {_cut(x.get('text'), 140)}" for x in focus["items"]) + ". Use your judgement if their message points elsewhere.")
    covered = [i for i in state.get("covered") or [] if i not in focus.get("ids", [])]
    if covered:
        parts.append(f"Already covered in this conversation: {', '.join(covered[:20])} — don't bring these up again unless asked; build on them.")
    if state.get("scoreSaid"):
        parts.append("The overall score has already been said: don't say it again unless they ask.")
    if plan.get("repeat"):
        earlier = f' Your earlier reply was: "{_cut(plan.get("repeatOf"), 300)}".' if plan.get("repeatOf") else ""
        parts.append(
            "They asked this before." + earlier + " Don't give the same reply again: make the key point more simply in fewer words, from another "
            "angle or with a concrete example — or ask which part wasn't clear."
        )
    if by_voice:
        parts.append("They are talking to you by voice: `spoken` is what they will hear.")
    language_name = VOICE_LANGUAGE_NAMES.get(str(language or "").split("-")[0]) if language else None
    parts.append(f"Language: write in {language_name}." if language_name else "Language: reply in the language of their message.")

    turns = history[-MAX_HISTORY_TURNS:]
    if turns:
        parts += ["", "CONVERSATION SO FAR"]
        for turn in turns:
            if turn.get("role") == "user":
                who = "Person"
            elif turn.get("roleplay") in ("start", "continue"):
                who = "You (as the customer, role-play)"
            else:
                who = f"You ({turn['intent']})" if turn.get("intent") else "You"
            parts.append(f"{who}: {_cut(turn.get('text'), 1500)}")
    parts += ["", "THEIR MESSAGE"]
    parts.append(question.strip() if question.strip() else "(They pressed 'Coach me': give the opening coaching on this call.)")
    return "\n".join(parts)


# ---- 4. checking the reply ------------------------------------------------------------

_QUOTED = re.compile(r"[“\"]([^”\"]{12,300})[”\"]")
# What comes just before words the coach is suggesting rather than quoting.
_SUGGESTED = re.compile(
    r"\b(?:could|should|would|might|can) (?:have )?(?:said|asked|say|ask|try|used|use|opened|led|replied)\b|\btry(?: saying| asking)?\b|\bsomething like\b|"
    r"\bfor example\b|\be\.g\.|\bsuch as\b|\binstead\b|\bask(?:ing)?\b|\bsay(?:ing)?\b|\b(?:open|lead|respond|reply|go) with\b|\bline\b|\bwords\b|\bphrase\b|\bscript\b",
    _I,
)


def verify_answer(raw: dict, lines: list[dict]) -> dict:
    """The answer as the app shows it: quotes checked against the transcript, times and speakers from the lines."""
    by_id = {line["id"]: line for line in lines}
    order = [line["id"] for line in lines]
    citations: list[dict] = []
    dropped = 0
    seen: set[tuple[str, str]] = set()
    for c in (raw.get("citations") or [])[:MAX_CITATIONS]:
        line_id = str(c.get("lineId") or "").strip()
        quote = str(c.get("quote") or "").strip()
        if not line_id or not quote:
            continue
        line = find_line(by_id, order, line_id, quote)
        if line is None:
            dropped += 1
            continue
        if (line["id"], quote) in seen:
            continue
        seen.add((line["id"], quote))
        citations.append({"lineId": line["id"], "quote": quote[:300], "at": line.get("at"), "speaker": speaker_name(line.get("speaker"))})

    answer = str(raw.get("answer") or "").strip()[:MAX_ANSWER_CHARS]
    grounded = raw.get("grounded") if raw.get("grounded") in COACH_TOOL["input_schema"]["properties"]["grounded"]["enum"] else "both"
    warnings: list[str] = []
    if dropped:
        warnings.append(
            f"{dropped} quote{' was' if dropped == 1 else 's were'} left out because {'it' if dropped == 1 else 'they'} couldn't be found in the transcript."
        )
    # Words put in someone's mouth inside the answer itself: checked too. Words the coach suggests ("you could have
    # asked: '…'", "try: '…'") are its own, not a quote, and are not checked.
    if grounded != "suggestion":
        transcript = " ".join(line["text"] for line in lines)
        missing = [
            m.group(1)
            for m in _QUOTED.finditer(answer)
            if len(m.group(1).split()) >= 4 and not _quoted_in(m.group(1), transcript) and not _SUGGESTED.search(answer[max(0, m.start() - 70) : m.start()])
        ]
        if missing:
            warnings.append("Some words in quotation marks above aren't in the transcript word for word; treat them as a paraphrase.")
    follow_ups = [str(f).strip()[:160] for f in (raw.get("followUps") or []) if str(f).strip()][:3]
    return {"answer": answer, "citations": citations, "grounded": grounded, "followUps": follow_ups, "warnings": warnings, "quotesDropped": dropped}


def speakable(text: str) -> str:
    """Markdown and on-screen-only parts out; plain words in (the same rules as the app's speech queue)."""
    out = re.sub(r"```[\s\S]*?```", " ", text or "")
    out = re.sub(r"^\s*\|.*\|\s*$", " ", out, flags=re.M)
    out = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", out)
    out = re.sub(r"`([^`]+)`", r"\1", out)
    out = re.sub(
        r"^\s{0,3}#{1,6}\s+(.*?)\s*$",
        lambda m: m.group(1).rstrip(":") + ("" if m.group(1).rstrip().endswith((".", "!", "?")) else "."),
        out,
        flags=re.M,
    )
    out = re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", out, flags=re.M)
    out = re.sub(r"(\*\*|__)(.+?)\1", r"\2", out)
    out = re.sub(r"(?<!\w)[*_](.+?)[*_](?!\w)", r"\1", out)
    out = re.sub(r"\s*\(?\b[Ll]\d{1,4}\b\)?", "", out)
    out = re.sub(r"[>#|]", " ", out)
    out = re.sub(r"\.\s*\.", ".", out)
    out = re.sub(r"\s+([.,!?;:])", r"\1", out)
    return re.sub(r"\s+", " ", out).strip()


# A sentence ends at . ! ? or । — also when a closing quote or bracket follows it ('…support?" That…') —
# unless the next word carries straight on in lower case ("If you'd asked 'Any budget in mind?' first, you'd…").
_SENTENCE_END = re.compile(r"(?:(?<=[.!?।])|(?<=[.!?।][\"”’')\]]))\s+(?![a-z])")


def sentences(text: str) -> list[str]:
    return [s for s in _SENTENCE_END.split(text.strip()) if s.strip()] if text.strip() else []


def _is_question(sentence: str) -> bool:
    """The coach asking the person something — not a question inside quoted words it suggests ("Try: 'Any budget?'")."""
    return sentence.rstrip().endswith("?")


_SUGGESTION_LINE = re.compile(r"^(?:try|say|ask|next time|instead)|['‘][^'’]{12,}['’]", _I)


def _keep_last(sentence: str) -> bool:
    """A closing sentence worth keeping when the reply is cut: a question to the person, or the words to say ("Try 'Any budget in mind?'")."""
    return _is_question(sentence) or bool(_SUGGESTION_LINE.search(sentence.strip()))


_LEAD_IN = re.compile(
    r"^(?:and |but )?(?:the (?:second|other|next|bigger|last|final|third)\b|another\b|one more\b|there(?:'s| is| was) (?:also|another|one more)\b|"
    r"second(?:ly)?\b|third(?:ly)?\b|also\b|next\b|plus\b)|:\s*$",
    _I,
)


_LONG_QUOTE = re.compile(r"([“\"])([^”\"]+)([”\"])")


def shorten_quotes(text: str, keep: int = SPOKEN_QUOTE_WORDS) -> str:
    """Spoken, a quote from the call is its first few words and '…' — the full line stays on screen."""

    def cut(m: re.Match[str]) -> str:
        words = m.group(2).split()
        # Short, or words the coach suggests saying (the point of the reply): kept whole.
        if len(words) <= keep + 2 or _SUGGESTED.search(text[max(0, m.start() - 70) : m.start()]):
            return m.group(0)
        ended = m.group(2).rstrip()[-1:] if m.group(2).rstrip()[-1:] in ".!?" else ""
        return f"{m.group(1)}{' '.join(words[:keep]).rstrip(',;:—-')}…{m.group(3)}{ended}"

    return _LONG_QUOTE.sub(cut, text)


def _without_lead_in(kept: list[str]) -> list[str]:
    """When the rest was cut: a short last sentence that only announces what came next ("The second miss came at the
    end.", "Here's the thing:") promised what was cut — drop it."""
    if len(kept) > 1 and len(kept[-1].split()) <= 10 and _LEAD_IN.search(kept[-1].strip()):
        return kept[:-1]
    return kept


def cap_sentences(text: str, limit: int) -> str:
    """At most `limit` sentences. A closing question or the words to say is kept in place of a middle sentence."""
    parts = sentences(text)
    if len(parts) <= limit:
        return text.strip()
    if limit >= 2 and _keep_last(parts[-1]):
        return " ".join(parts[: limit - 1] + [parts[-1]])
    return " ".join(_without_lead_in(parts[:limit]))


def cap_words(text: str, limit: int) -> str:
    """Whole sentences up to about `limit` words (never less than the first sentence); a closing question or the words to say is kept if it nearly fits."""
    parts = sentences(text)
    if len(text.split()) <= limit or len(parts) <= 1:
        return text.strip()
    question = parts[-1] if _keep_last(parts[-1]) else None
    budget = limit - (len(question.split()) if question else 0)
    kept: list[str] = []
    used = 0
    body = parts[:-1] if question else parts
    for part in body:
        n = len(part.split())
        if kept and used + n > budget:
            break
        kept.append(part)
        used += n
    if len(kept) < len(body):
        kept = _without_lead_in(kept)
    if question and used + len(question.split()) <= limit + 15:
        kept.append(question)
    return " ".join(kept)


_FILLER = re.compile(
    r"^(?:(?:that'?s |what )?(?:a )?(?:great|good|excellent|fair|interesting) (?:question|point)[.!,:]?\s*|"
    r"(?:sure|absolutely|certainly|of course|okay|ok|alright|right|hi|hello|hey|so)(?: there)?[,.!:]\s*|"
    r"here(?: is|'s) your (?:ai coach )?(?:review|feedback|coaching)[^.!?]*[.!:]\s*)",
    _I,
)
_SIGN_OFF = re.compile(r"\s*(?:i hope (?:this|that) helps|hope (?:this|that) helps|let me know if you have (?:any )?(?:other |more )?questions)[^.!?]*[.!?]?\s*$", _I)


def strip_filler(text: str) -> str:
    out = text.strip()
    for _ in range(3):
        trimmed = _FILLER.sub("", out, count=1)
        if trimmed == out:
            break
        out = trimmed
    out = _SIGN_OFF.sub("", out).strip()
    return out[:1].upper() + out[1:] if out else out


def _score_pattern(score: Any) -> re.Pattern[str] | None:
    if not isinstance(score, (int, float)):
        return None
    forms = {f"{score:g}", f"{float(score):.1f}"}
    alternatives = "|".join(re.escape(f) for f in sorted(forms, key=len, reverse=True))
    return re.compile(rf"(?<![\d.])(?:{alternatives})\s*(?:/|out of|of)\s*(?:10|ten)\b", _I)


def _has_markdown(text: str) -> bool:
    return bool(re.search(r"^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+", text, flags=re.M))


def drop_score_sentences(text: str, pattern: re.Pattern[str] | None) -> str:
    """Sentences restating the overall score, taken out (never all of the reply)."""
    if not pattern or not pattern.search(text) or _has_markdown(text):
        return text
    kept = [s for s in sentences(text) if not pattern.search(s)]
    return " ".join(kept) if kept else text


def shape_reply(raw: dict, lines: list[dict], brief: dict, plan: dict, state: dict) -> dict:
    """The checked reply (see the module docstring, step 4)."""
    roleplay = raw.get("roleplay") if raw.get("roleplay") in ("none", "start", "continue", "end") else "none"
    phase = plan.get("roleplayPhase")
    if phase == "start" and roleplay == "none":
        roleplay = "start"
    elif phase == "continue" and roleplay == "none":
        roleplay = "continue"
    elif phase == "end":
        roleplay = "end"
    in_character = roleplay in ("start", "continue")
    if in_character:
        raw = {**raw, "grounded": "suggestion"}
    out = verify_answer(raw, lines)

    intent = plan["intent"]
    model_intent = raw.get("intent")
    if intent in ("quick", "general") and model_intent in INTENTS and model_intent not in ("opening", "quick", "general"):
        intent = model_intent
    if in_character or roleplay == "end":
        intent = "roleplay"

    answer = out["answer"]
    spoken = speakable(str(raw.get("spoken") or ""))
    if not in_character:
        answer = strip_filler(answer)
        spoken = strip_filler(spoken)
    score_pattern = _score_pattern(brief.get("scoreOutOf10"))
    # The opening is three lines — what you missed, what to change, what to do next — and all three are
    # always said: each line is held short on its own, never dropped to fit a total.
    if intent == "opening":
        parts = [strip_filler(drop_score_sentences(p.strip(), score_pattern)) for p in re.split(r"\n+", answer) if p.strip()]
        # A line that is only the score goes altogether (it would push "what to do next" out).
        parts = [re.sub(r"^\s*(?:\d+[.)]|[-*•])\s*", "", p) for p in parts if p and not (score_pattern and score_pattern.search(p))]
        if len(parts) >= 2:
            parts = [cap_words(cap_sentences(p, 2), 32) for p in parts[:3]]
            answer = "\n\n".join(parts)
            spoken = " ".join(speakable(shorten_quotes(p)) for p in parts)
            return _finish(out, raw, brief, plan, intent, answer, spoken, roleplay, in_character, score_pattern)
    # The score is on screen: the opening never recites it, and once said it isn't said again unasked.
    if intent == "opening" or (state.get("scoreSaid") and intent not in ("score", "full_review", "progress")):
        answer = drop_score_sentences(answer, score_pattern)
        spoken = drop_score_sentences(spoken, score_pattern)
    # Short and sweet; asking for detail doubles the room (never for an opening).
    more = 2 if plan.get("detail") and intent not in ("opening", "full_review", "draft") else 1
    max_sentences = SPOKEN_SENTENCES.get(intent, 2) * more
    max_words = SPOKEN_WORDS.get(intent, 35) * more
    # A conversational reply is one text, shown and spoken: held to its length on screen too (the screen
    # keeps whole quotes; it may run a little longer).
    if intent not in STRUCTURED and not _has_markdown(answer):
        answer = cap_words(cap_sentences(answer, max_sentences + (0 if intent in ("opening", "quick") else 1)), int(max_words * 1.3))
    if not spoken or intent not in STRUCTURED:
        spoken = speakable(answer)
    spoken = cap_words(cap_sentences(shorten_quotes(spoken), max_sentences), max_words)
    return _finish(out, raw, brief, plan, intent, answer, spoken, roleplay, in_character, score_pattern)


def _finish(out: dict, raw: dict, brief: dict, plan: dict, intent: str, answer: str, spoken: str, roleplay: str, in_character: bool, score_pattern) -> dict:
    """The reply as returned: the insights it used (and their skills), whether it said the score, whether it waits."""
    if not answer:
        raise ValueError("The answer came back empty.")
    known = {x["id"]: x for x in brief.get("insights") or [] if isinstance(x, dict) and x.get("id")}
    insight_ids = [i for i in dict.fromkeys(str(i) for i in raw.get("insightIds") or []) if i in known][:6]
    if not insight_ids and (intent == "opening" or plan.get("roleplayPhase") == "start"):
        insight_ids = [i for i in plan.get("focus", []) if i in known]
    skills = sorted({known[i]["skill"] for i in insight_ids if known[i].get("skill")})
    if plan.get("skill") and plan["skill"] not in skills:
        skills.append(plan["skill"])
    mentions_score = intent in ("score", "full_review") or bool(score_pattern and (score_pattern.search(answer) or score_pattern.search(spoken)))

    return {
        **out,
        "answer": answer,
        "spoken": spoken,
        "intent": intent,
        "insightIds": insight_ids,
        "skills": skills,
        "mentionsScore": mentions_score,
        # Waiting for an answer only when what is actually said ends by asking one (or the coach is playing the customer).
        "awaitsReply": in_character or bool(sentences(spoken) and _is_question(sentences(spoken)[-1])),
        "roleplay": roleplay,
    }


# ---- the reply ------------------------------------------------------------------------

LONG_REPLIES = ("full_review", "draft")


def discuss_call(
    question: str,
    lines: list[dict],
    brief: dict,
    meta: dict,
    history: list[dict],
    *,
    state: dict | None = None,
    longitudinal: dict | None = None,
    mode: str | None = None,
    language: str | None = None,
    by_voice: bool = False,
    asker: dict | None = None,
    report: dict | None = None,
    organization_id: str | None,
    user_id: str,
    request_id: str = "",
    run=_run_forced_tool_extraction,
) -> dict:
    """One reply from the coach about one call (see the module docstring). `run` is the Claude call (replaced in tests)."""
    state = state or {}
    longitudinal = longitudinal or {}
    if mode != "opening" and not question.strip():
        raise ValueError("Ask a question about the call.")
    plan = detect_intent(question, state, history, mode)
    focus = select_focus(plan, brief or {}, state, lines)
    plan["focus"] = focus["ids"]
    lines_text, truncated = format_lines(lines)
    content = [
        # The same for every question about this call: cached, so a conversation doesn't pay for the whole call each time.
        {"type": "text", "text": call_context(lines_text, truncated, brief or {}, meta, longitudinal, report), "cache_control": {"type": "ephemeral"}},
        {
            "type": "text",
            "text": turn_text(plan, focus, state, history, question, brief or {}, meta, longitudinal, asker=asker or {}, language=language, by_voice=by_voice),
        },
    ]
    raw = run(
        COACH_SYSTEM_PROMPT,
        COACH_TOOL,
        content,
        name="call_discussion",
        organization_id=organization_id,
        user_id=user_id,
        request_id=request_id,
        max_tokens=3500 if plan["intent"] in LONG_REPLIES else 1800,
    )
    return shape_reply(raw, lines, brief or {}, plan, state)

"""Who Business Knowledge may be given to: enforced by the search filter itself, checked here against a
real (in-memory) Qdrant, so a relevant but restricted passage is never even retrieved."""

import logging
from types import SimpleNamespace

import pytest
from qdrant_client import QdrantClient
from qdrant_client.http import models as qmodels

from app.rag import embeddings, hybrid_search, knowledge_access, retriever, vector_store
from app.routes import business_intelligence, business_knowledge, call_copilot, email_intelligence, finance
from app.tools import business_search_tool

ORG, OTHER = "org-1", "org-2"
COLLECTION = "knowledge-access-test"
VECTOR = [1.0, 0.0]


@pytest.fixture
def knowledge(monkeypatch):
    client = QdrantClient(location=":memory:")
    client.create_collection(COLLECTION, vectors_config=qmodels.VectorParams(size=2, distance=qmodels.Distance.COSINE))
    rows = [
        (ORG, "internal", "", "INTERNAL floor price is $3"),
        (ORG, "customer_facing", "", "SAFE mugs start at $5"),
        (ORG, "public", "", "PUBLIC we open at nine"),
        (ORG, "confidential", "", "CONFIDENTIAL payroll"),
        (ORG, "department_restricted", "Sales", "SALES commission plan"),
        (ORG, "", "", "UNLABELLED old upload"),
        (ORG, "something_new", "", "UNKNOWN audience"),
        (OTHER, "customer_facing", "", "OTHERORG price list"),
        (OTHER, "public", "", "OTHERORG hours"),
    ]
    points = []
    for i, (org, audience, department, text) in enumerate(rows):
        payload = {"source_type": "business_knowledge_document", "document_id": f"d{i}", "user_id": "*", "filename": f"f{i}", "text": text, "organization_id": org}
        payload.update({k: v for k, v in {"audience": audience, "department": department, "department_key": knowledge_access.department_key(department)}.items() if v})
        points.append(qmodels.PointStruct(id=i + 1, vector=VECTOR, payload=payload))
    client.upsert(COLLECTION, points)

    def search(_vector, top_k=5, query_filter=None, **_):
        found = client.query_points(COLLECTION, query=VECTOR, query_filter=query_filter, limit=50).points
        return [{**p.payload, "score": p.score} for p in found]

    monkeypatch.setattr(hybrid_search, "vector_search", search)
    monkeypatch.setattr(vector_store, "search", search)
    for module in (hybrid_search, embeddings):
        monkeypatch.setattr(module, "embed_one", lambda _q: VECTOR)
    monkeypatch.setattr(hybrid_search, "rerank", lambda _q, hits, **_: hits)
    people = {"sales": {"department": "sales", "all": False}, "boss": {"department": "", "all": True}}
    monkeypatch.setattr(knowledge_access, "viewer", lambda user_id, _org: people.get(user_id, {"department": "", "all": False}))
    return client


def words(hits):
    return {h["text"].split()[0] for h in hits}


def test_customer_drafts_only_ever_find_customer_safe_knowledge(knowledge):
    # Whoever is asking: an owner's draft is still read by the customer.
    for user in ("", "sales", "boss"):
        assert words(retriever.retrieve_business_knowledge("price", ORG, 20, purpose="customer", user_id=user)) == {"SAFE", "PUBLIC"}


def test_employees_find_what_they_may_read(knowledge):
    everyone = {"INTERNAL", "SAFE", "PUBLIC", "UNLABELLED", "UNKNOWN"}
    read = lambda user: words(retriever.retrieve_business_knowledge("price", ORG, 20, purpose="staff", user_id=user))  # noqa: E731
    assert read("someone") == everyone
    assert read("sales") == everyone | {"SALES"}
    assert read("boss") == everyone | {"SALES", "CONFIDENTIAL"}


def test_the_chat_search_tool_follows_the_same_rule(knowledge):
    answer = lambda user: business_search_tool.run({"query": "price", "source": "business_knowledge"}, {"user_id": user, "organization_id": ORG})  # noqa: E731
    assert "CONFIDENTIAL" not in answer("someone") and "SALES" not in answer("someone")
    assert "SALES" in answer("sales") and "CONFIDENTIAL" not in answer("sales")
    assert "CONFIDENTIAL" in answer("boss")
    assert "OTHERORG" not in answer("boss")


def test_another_businesss_knowledge_is_never_found(knowledge):
    assert words(retriever.retrieve_business_knowledge("price", OTHER, 20, purpose="customer")) == {"OTHERORG"}
    assert "OTHERORG" not in words(retriever.retrieve_business_knowledge("price", ORG, 20, purpose="staff", user_id="boss"))


def test_what_was_withheld_is_logged_without_its_words(knowledge, caplog):
    with caplog.at_level(logging.INFO, logger="app.rag.knowledge_access"):
        retriever.retrieve_business_knowledge("secret question", ORG, purpose="customer")
    line = next(r.getMessage() for r in caplog.records if "knowledge.blocked" in r.getMessage())
    assert "d0:internal" in line and "d3:confidential" in line
    for secret in ("secret question", "payroll", "floor price", "f3"):
        assert secret not in line


def test_a_caller_must_say_what_the_result_is_for(knowledge):
    with pytest.raises(TypeError):
        retriever.retrieve_business_knowledge("price", ORG)


def test_a_person_who_cannot_be_read_gets_no_restricted_knowledge(monkeypatch):
    def down():
        raise RuntimeError("mongo is down")

    monkeypatch.setattr("app.memory.mongo_client.get_db", down)
    assert knowledge_access.viewer("64b000000000000000000001", ORG) == {"department": "", "all": False}
    assert knowledge_access.viewer("*", ORG) == {"department": "", "all": False}


def test_a_persons_department_is_read_in_their_own_business_only(monkeypatch):
    asked = []
    users = SimpleNamespace(find_one=lambda match, _fields: asked.append(match) or {"roles": ["employee"], "department": "  Sales  Team "})
    monkeypatch.setattr("app.memory.mongo_client.get_db", lambda: SimpleNamespace(users=users))
    assert knowledge_access.viewer("64b0000000000000000000aa", ORG) == {"department": "sales team", "all": False}
    assert asked[0]["organizationId"] == ORG


def test_email_drafts_see_no_internal_knowledge(knowledge, monkeypatch):
    seen = {}
    reply = {"intent": "x", "priority": "low", "urgency": "low", "sentiment": "neutral", "recommendedAction": "x", "shouldDraft": True, "draftReply": "x", "draftReasoning": "x"}
    monkeypatch.setattr(email_intelligence, "analyze_email", lambda payload, **_: seen.update(payload) or reply)
    monkeypatch.setattr(email_intelligence, "EmailAnalysisResponse", lambda **kw: kw)
    monkeypatch.setattr(email_intelligence, "generate_sla_breach_followup_draft", lambda payload, **_: seen.update(sla=payload) or {"draftReply": "x"})
    monkeypatch.setattr(email_intelligence.outlook_store, "get_valid_access_token", lambda _u: None)
    user = {"sub": "boss", "organizationId": ORG}
    email_intelligence.analyze({"email": {"subject": "What does a mug cost?"}}, user=user)
    email_intelligence.sla_breach_followup_draft(email_intelligence.SlaBreachFollowupDraftRequest(subject="Mugs"), user=user)
    for context in (seen["businessKnowledgeContext"], seen["sla"]["businessKnowledgeContext"]):
        assert "SAFE" in context
        for word in ("INTERNAL", "CONFIDENTIAL", "SALES", "UNLABELLED", "UNKNOWN", "OTHERORG"):
            assert word not in context


def test_the_profile_is_stored_in_two_halves_and_an_unsplit_one_stays_internal(monkeypatch):
    stored = []
    monkeypatch.setattr(business_knowledge, "delete_by_document_id", lambda *_: None)
    monkeypatch.setattr(business_knowledge, "embed", lambda chunks: [VECTOR] * len(chunks))
    monkeypatch.setattr(business_knowledge, "upsert_chunks", lambda _id, _u, _f, chunks, _v, **kw: stored.append((kw["metadata"]["audience"], " ".join(chunks))))
    user = {"sub": "u", "organizationId": ORG}
    request = business_knowledge.BusinessProfileSyncRequest
    business_knowledge.sync_business_profile(request(organizationId=ORG, customerText="Open at nine", internalText="Margin 40%"), user=user)
    assert stored == [("customer_facing", "Open at nine"), ("internal", "Margin 40%")]
    stored.clear()
    business_knowledge.sync_business_profile(request(organizationId=ORG, text="Everything together"), user=user)
    assert stored == [("internal", "Everything together")]


def test_labels_keep_only_known_audiences():
    made = knowledge_access.labels(title="t", category="c", department=" Sales  Team", audience="department_restricted", version="1")
    assert made["audience"] == "department_restricted" and made["department_key"] == "sales team"
    assert knowledge_access.labels(title="", category="", department="", audience="everyone", version="")["audience"] == ""


# ---- each AI call is charged to the hold the backend made for it ------------------------------------


def test_finance_and_profitability_calls_carry_their_credit_hold(monkeypatch):
    seen = {}

    def spy(name, reply):
        return lambda payload, **kw: seen.update({name: (payload, kw)}) or reply

    monkeypatch.setattr(business_intelligence, "analyze_followup_priorities", spy("followups", {}))
    monkeypatch.setattr(business_intelligence, "compare_vendor_customer_pricing", spy("compare", {}))
    monkeypatch.setattr(business_intelligence, "FollowupPrioritiesResponse", lambda **kw: kw)
    monkeypatch.setattr(business_intelligence, "VendorCustomerCompareResponse", lambda **kw: kw)
    user = {"sub": "u", "organizationId": ORG}
    business_intelligence.analyze_followups({"request_id": "hold-1", "deals": []}, user=user)
    business_intelligence.compare_vendor_customer({"request_id": "hold-2", "transactions": []}, user=user)
    for name, hold in (("followups", "hold-1"), ("compare", "hold-2")):
        payload, kw = seen[name]
        assert kw["request_id"] == hold
        assert "request_id" not in payload  # billing plumbing is nothing the model should read


def test_reading_an_invoice_carries_its_credit_hold(monkeypatch):
    from app.agent import anthropic_client

    seen = {}
    monkeypatch.setattr(anthropic_client, "_run_forced_tool_extraction", lambda *_a, **kw: seen.update(kw) or {})
    anthropic_client.extract_finance_document(b"x", "image/png", "a.png", organization_id=ORG, user_id="u", request_id="hold-3")
    assert seen["request_id"] == "hold-3"
    anthropic_client.extract_finance_document_from_text("x", "a.csv", organization_id=ORG, user_id="u", request_id="hold-4")
    assert seen["request_id"] == "hold-4"
    assert "request_id" in finance.extract_finance.__annotations__


def test_the_call_review_is_charged_to_the_signed_hold_only(monkeypatch):
    seen = {}
    monkeypatch.setattr(call_copilot, "evaluate_call", lambda *_a, **kw: seen.update(kw) or {})
    monkeypatch.setattr(call_copilot, "legacy_fields", lambda _e: {})
    body = call_copilot.EvaluateRequest(sessionId="s", lines=[], meta={"category": "live"})
    call_copilot.evaluate(body, user={"sub": "u", "organizationId": ORG, "callCopilotUsage": {"executionId": "hold-5", "billable": True}})
    assert (seen["request_id"], seen["execution_ref"]) == ("hold-5", "")
    call_copilot.evaluate(body, user={"sub": "u", "organizationId": ORG})
    assert (seen["request_id"], seen["execution_ref"]) == ("", "")


def test_a_calls_context_lookup_can_be_limited_to_business_knowledge(monkeypatch):
    seen = []
    monkeypatch.setattr(call_copilot, "business_search_run", lambda tool_input, _context: seen.append(tool_input) or "found")
    call_copilot.get_context(call_copilot.ContextRequest(sessionId="s", query="mugs", source="business_knowledge"), user={"sub": "u", "organizationId": ORG})
    assert seen == [{"query": "mugs", "source": "business_knowledge"}]

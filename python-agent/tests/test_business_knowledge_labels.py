"""Business Knowledge document labels: stored with each chunk, shown beside each search hit, never able to change scoping."""

from app.rag import vector_store
from app.tools.business_search_tool import _label


def test_metadata_cannot_override_scoping_fields(monkeypatch):
    captured = []
    monkeypatch.setattr(vector_store, "upsert_points", lambda points: captured.extend(points))
    vector_store.upsert_chunks(
        "doc-1",
        "*",
        "sop.md",
        ["chunk"],
        [[0.1, 0.2]],
        source_type="business_knowledge_document",
        organization_id="org-1",
        metadata={"organization_id": "org-2", "user_id": "attacker", "source_type": "crm_deal", "category": "sop", "audience": "internal", "department": ""},
    )
    payload = captured[0].payload
    assert payload["organization_id"] == "org-1"
    assert payload["user_id"] == "*"
    assert payload["source_type"] == "business_knowledge_document"
    assert payload["category"] == "sop"
    assert payload["audience"] == "internal"
    assert "department" not in payload  # empty labels are not stored


def test_hits_say_what_the_document_is_and_who_it_is_for():
    hit = {"source_type": "business_knowledge_document", "title": "Enquiry SOP", "category": "sales_process", "department": "Sales", "version": "3", "audience": "internal"}
    assert _label(hit) == "business_knowledge_document: Enquiry SOP · sales process · department: Sales · v3 · internal — employees only"
    public = {"source_type": "business_knowledge_document", "filename": "privacy.md", "category": "privacy_policy", "audience": "customer_facing"}
    assert _label(public) == "business_knowledge_document: privacy.md · privacy policy · customer-facing"


def test_other_sources_keep_their_plain_label():
    assert _label({"source_type": "crm_deal", "title": "ignored"}) == "crm_deal"
    # Documents indexed before labels existed still read sensibly.
    assert _label({"source_type": "business_knowledge_document", "filename": "old.pdf"}) == "business_knowledge_document: old.pdf"

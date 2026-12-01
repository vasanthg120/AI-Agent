from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.agent.anthropic_client import extract_report_structure
from app.agent.crew_reports import REPORT_AGENT_ID, REPORT_PROMPTS, run_report_crew
from app.agent.governance import config as governance_config
from app.observability import monitoring
from app.security import get_current_user

router = APIRouter()


class StructureReportRequest(BaseModel):
    reply: str
    report_type: str


class ReportTask(BaseModel):
    title: str
    priority: str
    category: str | None = None
    isOverdue: bool = False
    # Optional, best-effort — only set when the report reply explicitly ties
    # a task to a specific deal/quote/email it was given in its research
    # context (see REPORT_EXTRACTION_TOOL). NestJS resolves these to a real
    # assignedUserId deterministically (a direct, read-only Deal/Quote/
    # EmailIntelligenceItem model lookup — see dashboard.service.ts's
    # attributeTask); never trusted as an id by itself, and never used to
    # invent a user id here or in the LLM.
    relatedDealId: str | None = None
    relatedQuoteId: str | None = None
    relatedEmailId: str | None = None


class StructureReportResponse(BaseModel):
    tasks: list[ReportTask]
    summary: str


@router.post("/reports/structure", response_model=StructureReportResponse)
def structure_report(payload: StructureReportRequest, user: dict = Depends(get_current_user)):
    return StructureReportResponse(**extract_report_structure(
        payload.reply, payload.report_type, organization_id=user.get("organizationId"), user_id=user.get("sub", ""),
    ))


class GenerateReportRequest(BaseModel):
    report_type: str
    request_id: str = ""
    # Optional — the full store roster, used only to pull each connected
    # user's Outlook calendar as extra reference context (see
    # crew_reports.py's _fetch_meetings_context). Omitted/empty means no
    # calendar section, identical to pre-existing behavior.
    user_ids: list[str] = []


class GenerateReportResponse(BaseModel):
    reply: str
    tasks: list[ReportTask]
    summary: str


def _report_refusal(user: dict, request_id: str) -> str | None:
    """Why the organization's policy doesn't let its scheduled report run. No
    person asks for it, so organization and agent rules apply. Always None with
    governance off."""
    if not governance_config.ENABLED:
        return None
    from app.agent.governance import gate, policy

    try:
        organization_id = gate.governing_organization(
            {"organization_id": user.get("organizationId"), "user_id": user.get("sub", "")}
        )
    except policy.GovernanceUnavailable:
        return "your organization's policy couldn't be checked, so nothing was done"
    # With a request id the backend has already held credits for it.
    return gate.unattended_refusal(organization_id, "*", REPORT_AGENT_ID, metered=bool(request_id))


@router.post("/reports/generate", response_model=GenerateReportResponse)
def generate_report(payload: GenerateReportRequest, user: dict = Depends(get_current_user)):
    """Runs the prioritize -> write crew (app/agent/crew_reports.py) for the
    scheduled morning/EOD job, then structures the result the same way the
    plain chat path already does — one round trip instead of the two the
    caller previously needed (generate, then separately structure)."""
    if payload.report_type not in REPORT_PROMPTS:
        raise ValueError(f"Unknown report_type: {payload.report_type}")

    refusal = _report_refusal(user, payload.request_id)
    if refusal is not None:
        raise HTTPException(403, detail={"code": "AGENT_NOT_PERMITTED", "message": refusal})

    with monitoring.execution(
        "scheduled_report", monitoring.organization_of(user.get("organizationId"), user.get("sub", "")),
        user_id=user.get("sub", ""), request_id=payload.request_id, agent_id=REPORT_AGENT_ID,
        category="scheduled_task",
    ):
        reply = run_report_crew(
            payload.report_type,
            organization_id=user.get("organizationId"),
            user_id=user.get("sub", ""),
            request_id=payload.request_id,
            user_ids=payload.user_ids,
        )
        structured = extract_report_structure(
            reply, payload.report_type, organization_id=user.get("organizationId"), user_id=user.get("sub", ""),
        )
    return GenerateReportResponse(reply=reply, **structured)

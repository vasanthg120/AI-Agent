from fastapi import APIRouter, Depends, HTTPException, status

from app.integrations.crm_mongo_sync import discover_source_by_id  # noqa: E402
from app.integrations.crm_mongo_sync import refresh_org_live, sync_due_for_org, sync_org, sync_source_by_id
from app.rag.business_sync import sync_for_organization
from app.security import get_current_user

router = APIRouter()


# The caller's own organization only: indexing every organization is the
# scheduler's job (app.main calls sync_all).
@router.post("/sync/business-context/run")
def run_sync(user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    return sync_for_organization(organization_id)


# The caller's own organization only: every organization's sources are the
# scheduler's job (app.main), and their results aren't for one signed-in user.
@router.post("/sync/crm-deals/run")
def run_crm_deal_sync(user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    return sync_due_for_org(organization_id)


@router.post("/sync/crm-quotes/run")
def run_crm_quote_sync(user: dict = Depends(get_current_user)):
    # Quotes sync together with each source's other modules (see sync_all_quote_orgs).
    return {}


# Called by IntegrationsService right after a customer connects (or
# reconnects) their CRM, so real data shows up on the dashboard immediately
# instead of waiting for the next crm_mongo_sync_interval_minutes poll (up to
# 10 minutes of an apparently-connected-but-empty dashboard otherwise).
# Scoped to just the caller's own org (unlike the two endpoints above, which
# sweep every org) since only one org's data actually needs to appear sooner.
@router.post("/sync/crm/run-for-org")
def run_crm_sync_for_org(user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    results = sync_org(organization_id)
    return {
        "dealsSynced": sum(int(r.get("deals", 0)) for r in results.values()),
        "quotesSynced": sum(int(r.get("quotes", 0)) for r in results.values()),
        "sources": results,
    }


# Live data: a page showing this business's CRM data was opened. Reads every stale live
# source in the background and returns at once with what is being read (Hoops, read on its
# nightly window, is listed but never read here).
@router.post("/sync/crm/refresh-live")
def refresh_crm_live(user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    return refresh_org_live(organization_id)


# "Sync now" for one data source (Settings -> Data Sources). The source must
# belong to the caller's own organization.
@router.post("/sync/crm/run-for-source")
def run_crm_sync_for_source(body: dict, user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    data_source_id = str((body or {}).get("dataSourceId") or "")
    if not data_source_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "dataSourceId is required")
    return sync_source_by_id(organization_id, data_source_id)


# The first look at a newly connected CRM (the setup wizard's "discover" step):
# reads one page of each kind of record to prove the connection works and to
# learn the CRM's field names. Writes no CRM records.
@router.post("/sync/crm/discover")
def discover_crm_source(body: dict, user: dict = Depends(get_current_user)):
    organization_id = user.get("organizationId")
    if not organization_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Token has no organizationId")
    data_source_id = str((body or {}).get("dataSourceId") or "")
    if not data_source_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "dataSourceId is required")
    return discover_source_by_id(organization_id, data_source_id)


# AI-assisted field mapping: for the HaiVE fields a name match couldn't
# settle, which of the CRM's fields (seen with example values) most likely
# holds each. Only ever a suggestion with a confidence — nothing is saved here.
@router.post("/sync/crm/suggest-mapping")
def suggest_crm_mapping(body: dict, user: dict = Depends(get_current_user)):
    from app.agent.anthropic_client import suggest_field_mapping

    return suggest_field_mapping(
        body or {},
        organization_id=user.get("organizationId"),
        user_id=user.get("sub", ""),
        request_id=(body or {}).get("request_id", ""),
    )

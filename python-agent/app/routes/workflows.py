from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.security import get_current_user
from app.workflows.engine import WorkflowNotPermitted, list_workflows, run_workflow

router = APIRouter()


@router.get("/workflows")
def get_workflows(user: dict = Depends(get_current_user)):
    return {"workflows": list_workflows()}


class RunWorkflowRequest(BaseModel):
    context: dict = {}


@router.post("/workflows/{name}/run")
def run(name: str, payload: RunWorkflowRequest, user: dict = Depends(get_current_user)):
    # Who is asking and for which organization come from the signed token only,
    # applied last: a request body must never run a workflow as another user or
    # against another organization's data. The in-process document.uploaded
    # event doesn't pass through here, and nothing in the backend calls this
    # route with a different identity.
    context = {**payload.context, "user_id": user.get("sub"), "organization_id": user.get("organizationId")}
    try:
        return run_workflow(name, context)
    except WorkflowNotPermitted as exc:
        raise HTTPException(403, detail={"code": "WORKFLOW_NOT_PERMITTED", "message": str(exc)}) from exc

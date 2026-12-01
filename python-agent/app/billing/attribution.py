"""Which backend execution a model call belongs to, for calls the backend holds
credits for itself (Call Copilot).

It comes from a claim in the short-lived bridge token the backend signs, never
from a request body, so a caller can't file usage under someone else's
reservation. A login token carries no such claim.

The backend decides whether the call is billable:

* billable: the usage row carries `requestId`, which is what settlement adds up.
* not billable: the row carries `executionRef` only. It is visible in the usage
  records and no customer is charged for it.
"""

import re

CLAIM = "callCopilotUsage"
_EXECUTION_ID = re.compile(r"[A-Za-z0-9_\-.:]{1,100}")


def from_token(user: dict) -> dict:
    """Keyword arguments for a traced model call: `request_id` (billable) and
    `execution_ref` (visibility only). At most one is non-empty."""
    nothing = {"request_id": "", "execution_ref": ""}
    claim = user.get(CLAIM)
    if not isinstance(claim, dict):
        return nothing
    execution_id = claim.get("executionId")
    if not isinstance(execution_id, str) or not _EXECUTION_ID.fullmatch(execution_id):
        return nothing
    # Only the literal true bills: a missing or odd value never charges anyone.
    if claim.get("billable") is True:
        return {"request_id": execution_id, "execution_ref": ""}
    return {"request_id": "", "execution_ref": execution_id}

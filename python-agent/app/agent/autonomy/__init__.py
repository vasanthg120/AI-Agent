"""Phase 5: multi-step business workflows on top of the Master Agent.

A workflow is a saved plan that can pause for a person and resume later. It is
reached only through app.routes.agent_workflows. Normal chat and the in-chat
delegation (app.agent.orchestrator) don't import this package.

It adds no second agent engine: every read step runs as a dynamic sub-agent
(app.agent.dynamic.master_agent), under the same tool policy, capability
discovery, spend ledger and billing hold. A step that writes to the outside
world is never run by a model: it waits for the owner's approval of the exact
payload and is then executed once by app.agent.autonomy.actions.

  config      gates, limits and the organization's workflow preferences
  planner     5.1  goal -> validated plan
  executor    5.2  runs a plan: dependencies, checkpoints, approval pauses
  actions     5.2/5.4  approved writes, idempotency, outcome classification
  adaptation  5.3  reassigns or replans when the plan can't go on
  recovery    5.4  failure classification, interrupted runs, user messages
  history     5.5  verified outcomes, metrics and planning hints
  store       persistence, scoped to one organization and owner
  service     billed runs and the operations the routes call
  views       what the owner may be shown
"""

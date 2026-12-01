"""Phase 6: enterprise agent governance.

Two gates, both needed before anything here changes behaviour:

  AGENT_GOVERNANCE_ENABLED                  the platform switch (default off)
  agent_governance_policies.<org>.enabled   the organization's own opt-in

With either off, every hook returns at once and, with the platform switch off,
without a database read.

Everything here can only take access away. It runs in addition to the existing
checks (persona tools, the sub-agent tool policy, user permissions, connection
checks, workflow approvals) and never replaces one.
"""

import os

from dotenv import load_dotenv

load_dotenv()


class Settings:
    jwt_secret: str = os.environ["JWT_SECRET"]
    # Optional: a secret of its own for the token that authorizes a delegated
    # execution's billing hold (app/service_token.py). At least 32 characters and
    # the same value as the backend's. Unset, both derive it from JWT_SECRET.
    internal_execution_secret: str = os.environ.get("INTERNAL_EXECUTION_SECRET", "")
    # Must match backend/.env's ENCRYPTION_KEY exactly (see
    # backend/src/common/encryption/encryption.service.ts) — falls back to
    # jwt_secret when unset, same fallback the Node side uses, so the two
    # stay compatible even if only one side sets this explicitly.
    encryption_key: str = os.environ.get("ENCRYPTION_KEY", "")
    # Earlier ENCRYPTION_KEY values (comma separated), read-only, for data
    # written before a key rotation. Same value as the backend's.
    encryption_key_previous: str = os.environ.get("ENCRYPTION_KEY_PREVIOUS", "")

    # No anthropic_api_key field — the Anthropic API key is no longer read
    # from the environment at all. It's a platform-wide credential stored
    # (AES-256-GCM encrypted) in MongoDB's integration_credentials collection
    # under organizationId="platform", managed from Admin-haive Settings ->
    # AI Provider, and resolved at call time by
    # anthropic_client.py._resolve_api_key(). See that function's docstring
    # for why there is deliberately no .env fallback.
    anthropic_model: str = os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-4-6")
    # Cheaper/faster model for routing decisions (classify_request, critique_response) —
    # both are one-shot forced-tool-choice judgments, not final-answer generation, so they
    # don't need the full model. Defaults to anthropic_model (no behavior change) until a
    # Haiku-tier model id your API key has access to is set here.
    anthropic_routing_model: str = os.environ.get("ANTHROPIC_ROUTING_MODEL", anthropic_model)

    # Fast path for tool-free general-knowledge/coding/casual requests
    # (see app.agent.groq_client) — empty string disables it, falling back
    # to the Anthropic-only path unchanged.
    groq_api_key: str = os.environ.get("GROQ_API_KEY", "")
    groq_model: str = os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile")

    mongo_uri: str = os.environ.get("MONGO_URI", "mongodb://localhost:27017")
    # Only used by app.notifications.client to push proactive notifications
    # (see app.workflows.definitions) — every other backend<->agent call goes
    # the other direction (NestJS calls python-agent), this is the one
    # exception, needed because only the backend owns the Socket.IO
    # connection the frontend listens on.
    backend_url: str = os.environ.get("BACKEND_URL", "http://localhost:3000")
    qdrant_url: str = os.environ.get("QDRANT_URL", "http://localhost:6333")
    qdrant_api_key: str = os.environ.get("QDRANT_API_KEY", "")
    qdrant_collection: str = os.environ.get("QDRANT_COLLECTION", "documents")
    # Separate from qdrant_collection above — Mem0 (app.memory.mem0_client) manages its
    # own point schema/ids internally, incompatible with the hand-rolled source_type
    # discriminator scheme app.rag.hybrid_search/retriever depend on for the shared
    # collection, so it gets its own collection on the same Qdrant deployment instead.
    qdrant_mem0_collection: str = os.environ.get("QDRANT_MEM0_COLLECTION", "haive_user_memory")
    redis_url: str = os.environ.get("REDIS_URL", "redis://localhost:6379/0")

    embedding_model: str = os.environ.get(
        "EMBEDDING_MODEL", "sentence-transformers/all-MiniLM-L6-v2"
    )

    rag_sync_interval_minutes: int = int(os.environ.get("RAG_SYNC_INTERVAL_MINUTES", "20"))
    rag_sync_max_pages: int = int(os.environ.get("RAG_SYNC_MAX_PAGES", "40"))

    # Mirrors connected external-CRM deals into the native crm_deals
    # collection so Owner/Manager/Consultant dashboards show real numbers
    # (see app.integrations.crm_mongo_sync) — shorter interval than the RAG
    # sync since dashboards poll every 60s and this is what backs their numbers.
    crm_mongo_sync_interval_minutes: int = int(os.environ.get("CRM_MONGO_SYNC_INTERVAL_MINUTES", "10"))

    crm_cache_ttl_seconds: int = int(os.environ.get("CRM_CACHE_TTL_SECONDS", "90"))
    outlook_cache_ttl_seconds: int = int(os.environ.get("OUTLOOK_CACHE_TTL_SECONDS", "45"))

    crm_base_url: str = os.environ.get("CRM_BASE_URL", "")
    crm_api_key: str = os.environ.get("CRM_API_KEY", "")
    # The one business the CRM above belongs to. AI search won't index that CRM
    # without it, because its records would have no business to belong to.
    crm_rag_organization_id: str = os.environ.get("CRM_RAG_ORGANIZATION_ID", "")

    google_client_id: str = os.environ.get("GOOGLE_CLIENT_ID", "")
    google_client_secret: str = os.environ.get("GOOGLE_CLIENT_SECRET", "")

    # CRM OAuth token refresh (see app/integrations/oauth_refresh.py) — this
    # app's own copy of the same app credentials the NestJS backend holds
    # (backend/src/config/configuration.ts's integrations.zoho/.salesforce),
    # (Outlook's Microsoft app is not here: outlook_store.py reads it from the
    # database, where a HaiVE admin saves it.)
    zoho_client_id: str = os.environ.get("ZOHO_CLIENT_ID", "")
    zoho_client_secret: str = os.environ.get("ZOHO_CLIENT_SECRET", "")
    zoho_accounts_base_url: str = os.environ.get("ZOHO_ACCOUNTS_BASE_URL", "https://accounts.zoho.com")

    salesforce_client_id: str = os.environ.get("SALESFORCE_CLIENT_ID", "")
    salesforce_client_secret: str = os.environ.get("SALESFORCE_CLIENT_SECRET", "")
    salesforce_auth_base_url: str = os.environ.get("SALESFORCE_AUTH_BASE_URL", "https://login.salesforce.com")

    whatsapp_phone_number_id: str = os.environ.get("WHATSAPP_PHONE_NUMBER_ID", "")
    whatsapp_access_token: str = os.environ.get("WHATSAPP_ACCESS_TOKEN", "")
    # The two variables above are ONE account shared by every organization. They are used only when this is explicitly
    # "true" (single-tenant installs that predate per-organization Meta connections); otherwise each organization sends
    # through its own connected WhatsApp number via the backend.
    whatsapp_legacy_global_credentials: bool = os.environ.get("WHATSAPP_LEGACY_GLOBAL_CREDENTIALS", "").strip().lower() == "true"

    smtp_host: str = os.environ.get("SMTP_HOST", "")
    smtp_port: int = int(os.environ.get("SMTP_PORT", "587"))
    smtp_user: str = os.environ.get("SMTP_USER", "")
    smtp_password: str = os.environ.get("SMTP_PASSWORD", "")

    search_api_key: str = os.environ.get("SEARCH_API_KEY", "")

    # Voice (Sarvam AI STT/TTS) — see app/integrations/sarvam_client.py.
    # No sarvam_api_key field — same platform-wide, MongoDB-only credential
    # rule as Anthropic above (organizationId="platform", no .env fallback),
    # resolved at call time by sarvam_client.py._require_api_key(). Never
    # sent to the frontend either way; NestJS's voice module only ever
    # forwards raw audio bytes/JSON through to this service.
    # Defaults match Sarvam's own current REST API defaults (verified against
    # docs.sarvam.ai as of this writing) — saaras:v3 for STT, bulbul:v3 for TTS.
    sarvam_stt_model: str = os.environ.get("SARVAM_STT_MODEL", "saaras:v3")
    sarvam_tts_model: str = os.environ.get("SARVAM_TTS_MODEL", "bulbul:v3")

    # Voice & Accent — ElevenLabs supplies the Australian/American/British
    # English voices Sarvam can't (see app/integrations/tts/elevenlabs.py).
    # Same platform-wide, MongoDB-only credential rule as Sarvam above
    # (provider "elevenlabs", organizationId="platform") — no key here.
    # multilingual_v2 is ElevenLabs' current default and the model that honors
    # the style/stability personality presets.
    elevenlabs_tts_model: str = os.environ.get("ELEVENLABS_TTS_MODEL", "eleven_multilingual_v2")

    # --- Response-completeness / truncation controls ---
    # Was a hardcoded 1024 in anthropic_client.call() — the main planner/
    # chat-reply function, used for every ordinary turn. 1024 tokens
    # (~700-800 words) is small for an end-of-day report or multi-part CRM
    # analysis; raised default plus automatic bounded continuation (below)
    # directly addresses replies stopping mid-sentence. Configurable so a
    # deployment can tune cost vs. completeness without a code change.
    anthropic_max_output_tokens: int = int(os.environ.get("ANTHROPIC_MAX_OUTPUT_TOKENS", "4096"))
    # How many extra "continue where you left off" calls call() may make
    # when Claude's stop_reason is "max_tokens" (see anthropic_client.py).
    # 0 disables continuation entirely, restoring the exact old behavior of
    # returning whatever fit in one call.
    anthropic_max_continuations: int = int(os.environ.get("ANTHROPIC_MAX_CONTINUATIONS", "2"))

    # Was a hardcoded module constant (5) in graph.py — how many tool-calling
    # rounds one turn may make before the planner is forced to answer with
    # whatever it has. Raised modestly: each extra round only ever *permits*
    # more thorough multi-step lookups (e.g. paging through more CRM
    # records); it never forces more rounds for turns that already finish
    # in fewer.
    max_tool_rounds: int = int(os.environ.get("MAX_TOOL_ROUNDS", "8"))

    # Dynamic recursive multi-agent delegation (app/agent/dynamic/) — an
    # isolated, feature-flagged capability (see app/agent/dynamic/limits.py's
    # own comment): how many levels a sub-agent may itself delegate further
    # (0 = this agent only, never decomposes), and the hard ceiling on total
    # dynamic agents created for one request, regardless of how the tree
    # branches. These are the PLATFORM ceiling — an organization may tighten
    # them further via its own Organization.dynamicAgentsSettings (see
    # app/agent/dynamic/org_limits.py), never loosen past them. Small,
    # conservative defaults so a first real run can never fan out unboundedly.
    dynamic_agents_max_depth: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_DEPTH", "2"))
    dynamic_agents_max_per_request: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_PER_REQUEST", "6"))
    dynamic_agents_max_execution_seconds: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_EXECUTION_SECONDS", "180"))
    # How many times a failed leaf's OWN execution (not a re-decomposition —
    # see master_agent._execute_leaf_with_retry) may be retried before its
    # failure is treated as final. Only ever applied to a genuine transient
    # failure (an exception from get_graph().invoke() itself) — never to a
    # structural "skipped" result (budget/circular/cancelled/deadline), which
    # retrying can't fix. Safe to retry the whole leaf from scratch
    # specifically because app.agent.dynamic.tool_policy already guarantees a
    # dynamic leaf can never have completed an irreversible action on an
    # earlier attempt.
    dynamic_agents_max_retries: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_RETRIES", "2"))
    # The remaining execution-limit dimensions (Phase 2.5, Sub-step C) —
    # model_calls/tool_calls are tracked as a running IN-MEMORY total across
    # the whole recursion tree (app.agent.dynamic.master_agent._RunningTotal);
    # tokens/cost_usd are read back from the real agent_executions rows this
    # request has already produced (app.agent.dynamic.usage_tracker) rather
    # than re-deriving the same cost math app.observability.tracing already
    # does. All four stop the tree from starting any NEW agent/branch once
    # already-completed work has reached the ceiling — never a mid-call cutoff
    # for whichever single leaf is already running, same honesty rule
    # MAX_EXECUTION_SECONDS above already documents for itself.
    dynamic_agents_max_model_calls: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_MODEL_CALLS", "40"))
    dynamic_agents_max_tool_calls: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_TOOL_CALLS", "60"))
    dynamic_agents_max_tokens: int = int(os.environ.get("DYNAMIC_AGENTS_MAX_TOKENS", "500000"))
    dynamic_agents_max_cost_usd: float = float(os.environ.get("DYNAMIC_AGENTS_MAX_COST_USD", "2.00"))
    # Phase 2.9 (app/agent/dynamic/spend_ledger.py). The most one sub-agent's
    # own model calls may cost; 0 = no limit tighter than the request's.
    dynamic_agents_max_cost_per_agent_usd: float = float(os.environ.get("DYNAMIC_AGENTS_MAX_COST_PER_AGENT_USD", "0"))
    # Share of the request's cost and token limits that only the final answer
    # may use, so sub-agents can't spend what reporting their results needs.
    dynamic_agents_final_answer_reserve_pct: float = float(
        os.environ.get("DYNAMIC_AGENTS_FINAL_ANSWER_RESERVE_PCT", "15")
    )

    # Was a hardcoded default (limit=20) in conversation_store.get_recent_messages.
    # Same default kept — raising this grows every prompt's size regardless
    # of whether a given conversation needs the extra history, so it's made
    # configurable rather than changed, unlike the two above.
    conversation_history_limit: int = int(os.environ.get("CONVERSATION_HISTORY_LIMIT", "20"))

    # Were hardcoded function-default parameters in rag/hybrid_search.py.
    # Same defaults kept for the same reason as conversation_history_limit —
    # this governs prompt size, not just completeness.
    rag_top_k: int = int(os.environ.get("RAG_TOP_K", "5"))
    rag_candidate_pool_size: int = int(os.environ.get("RAG_CANDIDATE_POOL_SIZE", "20"))

    # --- Real-Time AI Sales Call Copilot (app/agent/call_copilot_analysis.py,
    # app/routes/call_copilot.py) ---
    # Minimum seconds between two analysis calls for the SAME call session —
    # enforced via app.memory.rate_limiter.allow(), the same Redis
    # fixed-window primitive app.tools.registry already uses to cap tool-call
    # frequency. Exists specifically to satisfy "don't send every transcript
    # fragment to Claude unnecessarily."
    call_copilot_analysis_interval_seconds: int = int(os.environ.get("CALL_COPILOT_ANALYSIS_INTERVAL_SECONDS", "25"))
    # The OTHER half of that throttle — even after the interval has elapsed,
    # an analysis call is skipped unless at least this many new words have
    # accumulated since the last one (a silent stretch of a call shouldn't
    # burn a Claude call just because the clock ran out).
    call_copilot_min_new_words: int = int(os.environ.get("CALL_COPILOT_MIN_NEW_WORDS", "40"))
    # How much of the RUNNING transcript (most recent words) is sent as
    # context on each analysis call — bounds token usage as a call gets
    # long; the model only needs recent context plus the already-detected
    # event list, not the entire call transcribed so far.
    call_copilot_transcript_window_words: int = int(os.environ.get("CALL_COPILOT_TRANSCRIPT_WINDOW_WORDS", "500"))


settings = Settings()

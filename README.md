# HaiVE AI Agent

An AI workspace for businesses: CRM and deals, an AI email inbox, Call Copilot (live and recorded calls), Finance AI (vendor bills, payments, vendor profitability), Business Knowledge, background business findings with an approval-based Action Center, and chat with tool-using AI agents.

## Architecture

```
             React (frontend)
                   │  REST / Socket.IO
             NestJS (backend)  ──►  auth, permissions, billing/credits, every module's data and rules
                   │  REST (service token / forwarded JWT, request id for metering)
          FastAPI (python-agent) ──► agent loop, tools, RAG, email/call/finance AI
                   │
     ┌─────────────┼───────────────┬──────────┐
  MongoDB       Qdrant         Anthropic     Redis
 (all data)  (knowledge      (Claude models) (cache)
              vectors)
```

- **frontend/**: Vite, React 19, TypeScript, react-query, zustand, socket.io-client. Unit tests use vitest (`npx vitest run`).
- **backend/**: NestJS 10 and Mongoose. It owns:
  - authentication and module permissions (`common/permissions`);
  - the credit wallet: every AI operation holds credits first and is charged once (`billing/reservation.service.ts`, see [docs/AI_USAGE_AND_CREDIT_ARCHITECTURE.md](docs/AI_USAGE_AND_CREDIT_ARCHITECTURE.md));
  - every module's data, scheduled jobs (`@nestjs/schedule`) and sockets.

  Integrations live here as modules: Outlook/Microsoft Graph, Gmail, Zoho Mail, Salesforce, Zoho CRM, Xero, Zoho Books, MYOB, Square, Twilio, Plivo, Zapier, Google Drive/OneDrive and others.
- **python-agent/**: FastAPI with a LangGraph planner and tool loop.
  - **Models:** Anthropic models only (`app/agent/anthropic_client.py`). `app/agent/router.py` picks the model tier per turn (`ANTHROPIC_MODEL`, `ANTHROPIC_ROUTING_MODEL`). Groq is used only for turns already classified as needing no tools.
  - **Tools:** about 30 tools are registered in `app/tools/registry.py`. Each is classified in the governance catalog (`app/agent/governance/catalog.py`), which must match `backend/src/agent-governance/governance-catalog.contract.json`; contract tests fail when they differ.
  - **Other work it does:** dynamic sub-agents with execution budgets, email reading and drafting, call analysis, and finance document extraction.
  - **Tokens:** it re-validates the token the backend sends and is never openly callable.
- **MongoDB**: everything persistent.
- **Qdrant**: Business Knowledge and document embeddings (`sentence-transformers/all-MiniLM-L6-v2` by default). Every chunk carries an **audience** (`internal`, `customer_facing`, `public`, `confidential`, `department_restricted`), filtered in the search query itself (`app/rag/knowledge_access.py`).
- **Redis**: caching.

## Prerequisites

- Docker Desktop (everything runs with one command)
- For local development without Docker: Node.js 22 LTS, Python 3.12, MongoDB, and Qdrant reachable

## Quick start (Docker)

```bash
# 1. Configure secrets
cp backend/.env.example      backend/.env
cp python-agent/.env.example python-agent/.env
# Fill in the "Required / core" block of each. JWT_SECRET, ENCRYPTION_KEY and
# INTERNAL_EXECUTION_SECRET must be identical in both files; ANTHROPIC_API_KEY goes in python-agent/.env.
# Everything else is commented out at the code's own default.

# 2. Bring everything up
docker compose up --build
```

Then open:

- Frontend: http://localhost:5173
- Backend (health): http://localhost:3000/health
- Python agent (docs): http://localhost:8000/docs
- Qdrant dashboard: http://localhost:6333/dashboard

## Local development without Docker

```bash
# backend
cd backend && cp .env.example .env && npm install && npm run start:dev

# python-agent (Python 3.12, Mongo and Qdrant reachable)
cd python-agent && cp .env.example .env
python -m venv .venv && .venv/Scripts/activate  # or source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

# On Windows, if Activate.ps1 is blocked, call the venv's binaries directly:
#   .\.venv\Scripts\pip.exe install -r requirements.txt
#   .\.venv\Scripts\uvicorn.exe app.main:app --reload --port 8000

# frontend
cd frontend && cp .env.example .env && npm install && npm run dev
```

## Tests

| Part | Command | Notes |
|---|---|---|
| backend | `npx tsc --noEmit -p tsconfig.json` and `npx jest --ci --runInBand --forceExit` | Most data tests use a real MongoDB (`MONGODB_URI` in `backend/.env`); each test uses its own organisation ids and cleans up |
| frontend | `npx vitest run` and `npm run build` | `brandCopy.test.ts` requires every sentence naming the product to be in `src/features/branding/brandCopy.json`; regenerate with `npm run brand:copy` |
| python-agent | `python -m pytest -q tests` | Pinned versions in `requirements.txt` matter (`mcp`, `crewai`, `anthropic`) |

CI runs in `.github/workflows/deploy.yml` (backend typecheck and tests, frontend unit tests and build, Python syntax, Docker images, deploy) and `security.yml` (security-critical Python tests, Semgrep, Trivy).

## Auth flow

1. `POST /auth/login` on the backend returns a JWT.
2. The frontend sends it as `Authorization: Bearer <token>` (REST) or in the Socket.IO handshake `auth`. The call socket reads the latest token on every reconnect.
3. The backend checks the token, the role and the module permission (`@Permission`), then calls the Python agent with a service token or the forwarded JWT. The agent re-validates it with the shared `JWT_SECRET`.

## Chat flow

Frontend → Socket.IO (backend `ChatGateway`) → the backend holds credits and forwards the message to the agent's `POST /chat` → the agent reads recent history from MongoDB, runs the tool loop (tools are filtered by the governance policy and the person's permissions) and records the model usage under the request id → the backend charges the recorded usage once and emits the reply.

## Documentation

- [Production stabilisation plan](docs/PRODUCTION_STABILISATION_PLAN.md) and [bug fix tracker](docs/BUG_FIX_TRACKER.md)
- [Architecture improvements](docs/ARCHITECTURE_IMPROVEMENTS.md), [AI usage and credits](docs/AI_USAGE_AND_CREDIT_ARCHITECTURE.md)
- [Security assessment](docs/SECURITY_ASSESSMENT.md), [database changes](docs/DATABASE_MIGRATIONS.md)
- [Testing and QA report](docs/TESTING_AND_QA_REPORT.md), [deployment readiness](docs/DEPLOYMENT_READINESS.md), [EC2 deployment](docs/deployment)
- [Haive intelligence (findings and Action Center)](docs/haive-intelligence.md)

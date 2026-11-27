# Proposal: Chat Flow POC

## Goal

Build a small, runnable copy of the `gc-bridge-ai` chat flow so features can be tried quickly, without MongoDB, a real LLM, or real authentication. Then connect it to real Databricks data through Genie MCP.

| Phase | What | Status |
|-------|------|--------|
| 1 | UI, NestJS API and embedded Mastra layer (orchestrator and `genie-one-agent`) with scripted mock models | Done |
| 2 | `genie-one-agent` asks Databricks Genie through Genie MCP, with a live Genie-style status panel | Done (tested 2026-11-26) |
| 3 | Three Genie Agents (taxi, Bakehouse, Wanderbricks) reached through Genie One, which chooses the agent | Agents created and tuned. Routing works for most questions, not all. |
| 4 | Show which agent answered ("Answered by" chip) | Proposed |

## Scope

**In scope**
- `apps/ui`: React 18 + Vite + MUI + Redux Toolkit on port 3000, with a single chat screen.
- `apps/api`: NestJS 11 on port 8080, with `ChatController` (`POST /chat`) and `ChatService`.
- `apps/api/src/mastra`: a Mastra instance embedded in the API, with an `orchestrator` agent and a `genie-one-agent` sub-agent.
- Streaming over Server-Sent Events (SSE) in the AI SDK UI message stream format, the same as the real app.
- Genie One MCP on the Databricks workspace (AWS), called with a service principal.
- In-memory chat threads and Genie conversation IDs, kept for the life of the API process.

**Out of scope**
- MongoDB (threads, messages, agent registry).
- COREAPI / Apigee LLM, or any real LLM call. The agents use scripted mock models.
- Okta, `UamPermissionGuard` and capability access checks. A stub guard marks where they go later.
- Module Federation: the chat screen lives directly in `apps/ui` rather than in an `insights-ui` remote.
- Nx: plain npm workspaces keep setup fast. The folder layout matches the real repo.

## Architecture

```mermaid
flowchart LR
    User((User))

    subgraph Browser ["Browser"]
        UI["apps/ui (:3000)<br/>ChatScreen, useChat<br/>GenieStatusPanel, Markdown"]
        Store[("Redux store<br/>apiBaseUrl, threadId")]
        UI <--> Store
    end

    subgraph API ["apps/api: NestJS 11 (:8080), one Node process"]
        Guard["StubAuthGuard"]
        Controller["ChatController<br/>POST /chat<br/>GET /chat/threads/:id"]
        Service["ChatService<br/>in-memory threads"]
        subgraph Mastra ["apps/api/src/mastra"]
            Orchestrator["orchestrator agent<br/>(mock model)"]
            GenieAgent["genie-one-agent<br/>(mock model)"]
            Tool["askGenie tool"]
            Client["genie-mcp.ts<br/>@mastra/mcp MCPClient<br/>(Streamable HTTP)"]
            Auth["databricks-auth<br/>token cache"]
        end
    end

    subgraph DBX ["Databricks workspace (AWS)"]
        OIDC["/oidc/v1/token"]
        MCP["Genie One MCP<br/>system.ai.genie_one_mcp"]
        Memory[("Genie One memory<br/>per identity: genie-poc-sp")]
        subgraph Agents ["Genie Agents (shared with genie-poc-sp, Can Run)"]
            GA1["NYC Taxi Trip Data Insights<br/>samples.nyctaxi"]
            GA2["Bakehouse Sales and Customer Insights<br/>samples.bakehouse"]
            GA3["Wanderbricks Travel Service Data Overview<br/>samples.wanderbricks"]
        end
        Genie["Genie direct SQL<br/>SQL warehouse, Unity Catalog"]
    end

    User --> UI
    UI -->|"HTTPS POST /chat"| Guard --> Controller --> Service
    Controller -.->|"SSE stream + x-thread-id"| UI
    Service -->|"handleChatStream()<br/>in-process call"| Orchestrator
    Orchestrator -->|"agent-genieOneAgent tool"| GenieAgent
    GenieAgent -->|"askGenie tool call"| Tool
    Tool --> Client
    Client --> Auth
    Auth -->|"client_credentials"| OIDC
    Client -->|"MCP over HTTPS<br/>Bearer token"| MCP
    MCP <-.->|"reads / writes"| Memory
    MCP -->|"Genie chooses"| Agents
    MCP -->|"no agent found"| Genie
```

**Network hops:** only two. One is browser to API, over HTTPS for the request and SSE for the stream back. The other is API to Databricks, over HTTPS for the OAuth token and the MCP calls. Everything inside the API, from controller through to the Genie tool, is plain function calls in one Node process.

## End-to-end sequence

One question, from the user pressing Enter to the answer on screen.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant UI as UI (useChat + transport)
    participant C as ChatController
    participant S as ChatService
    participant O as Orchestrator agent
    participant G as genie-one-agent
    participant T as askGenie tool
    participant A as databricks-auth
    participant M as Genie One MCP

    U->>UI: Types question, presses Enter
    UI->>C: POST /chat (latest message, threadId)
    C->>C: StubAuthGuard, validate body
    C->>S: chatHandler(request)
    S->>S: Load thread history, add message
    S->>O: handleChatStream(messages, requestContext threadId)
    C-->>UI: 200 SSE stream opens, x-thread-id header

    O->>G: Tool call agent-genieOneAgent (prompt)
    G->>T: Tool call askGenie (question)
    T-->>UI: data-genie-status "Sending your question to Genie"

    T->>A: getDatabricksToken()
    alt Token cached and valid
        A-->>T: Cached token
    else Missing or near expiry
        A->>A: POST /oidc/v1/token (client_credentials)
        A-->>T: New token (1 hour)
    end

    T->>M: initialize + notifications/initialized
    M-->>T: mcp-session-id
    T->>M: tools/call genie_ask (question, conversation_id if follow-up)
    M-->>T: conversation_id, response_id, status in_progress
    T->>T: Save conversation_id for this threadId
    T->>T: Wait 1.5 s (let Genie register the response)

    Note over M: Genie One picks a Genie Agent<br/>(Taxi, Bakehouse, Wanderbricks)<br/>or writes SQL directly

    loop Every about 1 to 5 seconds, until status is not in_progress
        T->>M: tools/call genie_poll_response
        alt response_id not found (just after a follow-up ask)
            M-->>T: Error "not found"
            T->>T: Wait 1.5 s and retry (up to 5 times)
        else Normal poll
            M-->>T: status, progress_steps, query_items
            T->>T: Add steps not seen before, mark the last one active
            T-->>UI: data-genie-status (same id, replaces panel)
        end
    end

    alt Completed
        T->>T: Clean text, use final_answer, add Explore link
        T-->>G: answer
    else Timeout or aborted
        T->>M: tools/call genie_cancel_response
        T-->>UI: data-genie-status failed
        T-->>G: Failure message
    end

    G-->>O: Sub-agent result text
    O-->>UI: text-delta chunks (answer streams in)
    S->>S: Save assistant reply to thread
    UI->>U: Panel collapses to "Analyzed the data", answer shown
```

## askGenie flow

What the tool does on each call, including the error paths.

```mermaid
flowchart TD
    Start([askGenie called with question]) --> Emit0["Emit status: Sending your question to Genie"]
    Emit0 --> Token{"Token cached and<br/>more than 5 min left?"}
    Token -->|Yes| Session
    Token -->|No| Fetch["POST /oidc/v1/token<br/>scope: ai-gateway genie"]
    Fetch --> TokenOk{"HTTP 200?"}
    TokenOk -->|No| AuthErr(["Throw: token request failed<br/>check secret and scopes"])
    TokenOk -->|Yes| Session["Open MCP session<br/>initialize, initialized"]

    Session --> Conv{"Genie conversation_id<br/>saved for this thread?"}
    Conv -->|Yes| AskFollow["genie_ask with conversation_id<br/>(follow-up keeps context)"]
    Conv -->|No| AskNew["genie_ask (new conversation)"]
    AskFollow --> Save
    AskNew --> Save["Save conversation_id for threadId"]
    Save --> FirstWait["Wait 1.5 s before first poll"]

    FirstWait --> Check{"status is in_progress?"}
    Check -->|No| Done
    Check -->|Yes| Limit{"Timed out or<br/>request aborted?"}
    Limit -->|Yes| Cancel["genie_cancel_response<br/>Emit status: failed"] --> Fail(["Return: Genie did not finish"])
    Limit -->|No| Poll["genie_poll_response"]
    Poll --> NotFound{"Error:<br/>response_id not found?"}
    NotFound -->|"Yes, fewer than 5 retries"| Retry["Wait 1.5 s"] --> Check
    NotFound -->|"Yes, 5 retries used"| PollErr(["Throw the error"])
    NotFound -->|No| Steps["Add progress_steps not seen in any earlier poll<br/>collect query_items, deep_link"]
    Steps --> Emit["Emit data-genie-status<br/>(same id, last step active)"]
    Emit --> Wait["Wait 1 second"] --> Check

    Done{"status"} -->|completed| Clean["Strip agent notes, details, citations<br/>Use final_answer + Explore link"]
    Done -->|incomplete or failed| Clean
    Clean --> Return(["Return answer to genie-one-agent"])
```

## UI flow

How one assistant message renders as stream parts arrive.

```mermaid
flowchart TD
    Send["User sends message"] --> Post["Transport: POST /chat<br/>(latest message + threadId from Redux)"]
    Post --> Header["Read x-thread-id, store in Redux"]
    Header --> Parts{"Next stream part"}

    Parts -->|"tool-agent-genieOneAgent"| Chip["Show chip: via genieOneAgent"]
    Parts -->|"data-genie-status"| Panel["GenieStatusPanel<br/>replace previous by id"]
    Parts -->|"text-delta"| Md["Append to answer<br/>render as Markdown (tables, SQL, links)"]
    Parts -->|"data-tool-agent and others"| Ignore["Ignored by the UI"]
    Chip --> Parts
    Ignore --> Parts
    Md --> Parts

    Panel --> State{"status"}
    State -->|in_progress| Open["Expanded timeline<br/>last step: pulsing dot"]
    State -->|completed| Collapse["Collapse to 'Analyzed the data'<br/>click to expand, SQL on click"]
    State -->|failed| Err["Error icon, 'Genie could not finish'"]
    Open --> Parts
    Collapse --> Parts
    Err --> Parts

    Parts -->|finish| End(["Message complete, input enabled"])
```

## How the agents work without an LLM

Mastra agents need a model. Instead of an LLM, each agent has a small **scripted mock model** (`apps/api/src/mastra/models/mock-model.ts`) that follows the AI SDK language model interface:

| Agent | Step 1 | Step 2 (after the tool result returns) |
|-------|--------|----------------------------------------|
| `orchestrator` | Calls the `agent-genieOneAgent` tool with the user's message | Streams the sub-agent's answer unchanged |
| `genie-one-agent` | Calls the `askGenie` tool with the question | Returns Genie's answer unchanged |

This keeps the real Mastra code paths (agent, sub-agent delegation, tools, streaming) without any LLM. Swapping in the real COREAPI model later is a change to the `model:` line in each agent file. With a real model, the orchestrator would choose the sub-agent itself instead of always delegating.

## Genie MCP

Sources: [Genie MCP](https://docs.databricks.com/aws/en/agents/mcp-tools/genie-mcp), [Genie One](https://docs.databricks.com/aws/en/genie-one/), [MCP client authentication](https://learn.microsoft.com/azure/databricks/agents/mcp-tools/authentication-networking).

- A managed MCP server that Databricks hosts in the workspace. Nothing is deployed on our side.
- Genie finds the relevant data, writes and runs the SQL, and returns an answer with links. Unity Catalog permissions are enforced using the token's identity.

**Endpoint**
```
https://<workspace-host>/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=<workspace-id>
```
- Transport: streamable HTTP, with `Authorization: Bearer <token>`.
- Do not use the old Beta endpoint `/api/2.0/mcp/genie`. It reaches end of life on 30 November 2026.

**Tools** (confirmed by `tools/list`)

| Tool | Input | Output |
|------|-------|--------|
| `genie_ask` | `question`, optional `conversation_id` | `conversation_id`, `response_id`, `status: in_progress` |
| `genie_poll_response` | `conversation_id`, `response_id` | `status`, `progress_steps`, `final_answer`, `query_items`, `deep_link` |
| `genie_get_query_result` | `conversation_id`, `response_id`, `item_id` | Full result rows (not used yet) |
| `genie_cancel_response` | `conversation_id` | Cancels the running answer |

**Observed behaviour** (tested 2026-11-26 on `samples.nyctaxi.trips`)
- **Timing:** a simple question takes 17 to 27 seconds, with about 5 seconds between polls that bring new information.
- **Steps:** `progress_steps` is a list of strings, for example `Thinking: ...`, `Running SQL: ...` or `Query result: ...`.
  - Each poll returns new steps, or `null` when there are none, but can also repeat steps from earlier polls. The tool keeps every raw step it has seen and shows each one once.
- **Queries:** `query_items` gives `{ item_id, sql }` for each query.
- **Final text:** it contains HTML comments addressed to an LLM (`<!-- agent: ... -->`), a reasoning block and citation tags. The tool strips them, and uses `final_answer` plus an "Explore in Databricks" link.

## Genie Agents (phase 3)

Three Genie Agents were created in the workspace, each on one sample dataset, and shared with `genie-poc-sp` at **Can Run**.

| Agent | Space ID | Tables |
|---|---|---|
| New York City Taxi Trip Data Insights | `01f1e986d1ae1d009f3be83f15aca3e9` | `samples.nyctaxi.trips` |
| Bakehouse Sales and Customer Insights Summary | `01f1e9873b1911668fd276cc203f6d57` | `samples.bakehouse` (5 tables) |
| Wanderbricks Travel Service Data Overview | `01f1e987e22d11a984a848a14148a2cb` | `samples.wanderbricks` (6 tables) |

**Routing.** The POC keeps a single `genie-one-agent` that calls Genie One MCP, and **Genie One chooses** the Genie Agent.

```mermaid
flowchart LR
    Q["User question"] --> GO["Genie One MCP<br/>(system.ai.genie_one_mcp)"]
    GO -->|"workspace search<br/>+ agent descriptions"| Pick{"Relevant<br/>Genie Agent?"}
    Pick -->|"bakery question"| B["Bakehouse agent"]
    Pick -->|"travel question"| W["Wanderbricks agent"]
    Pick -->|"taxi question"| T["Taxi agent"]
    Pick -->|"none found"| SQL["Genie writes SQL<br/>on tables directly"]
    B --> A["Answer + link to<br/>/genie/rooms/&lt;space_id&gt;"]
    W --> A
    T --> A
    SQL --> A2["Answer + SQL steps<br/>+ query_items"]
```

**Tuning (option 2).** Each agent's description starts with which questions it owns, and its general instructions say the `samples` tables are the official data ("never decline because they are sample or demo data"), plus column hints.

**Test results after tuning**

| Question | Result |
|---|---|
| Bakery franchise with highest sales | Bakehouse agent |
| Travel bookings cancelled | Wanderbricks agent |
| Average taxi fare, zip 10001 | Correct, answered from the table directly |
| Top 5 destinations by bookings | Still refused ("demo data", "no Genie space") |

- **Remaining cause:** Genie One keeps **memory per identity**. Earlier failed chats for `genie-poc-sp` appear to bias later answers ("matches what I found earlier today"). All app users share this memory.
- **Rejected for now:** calling each agent directly through its own Genie Agent MCP endpoint (`/api/2.0/mcp/genie/<space_id>`). It is the only way to force the agent, but it is Public Preview, mostly undocumented (only `query_space_<space_id>` is named), and bypasses Unity Gateway.

**Which agent answered (proposed, not built)**

Genie One returns no "agent used" field. When a Genie Agent answers, `final_answer` contains a Markdown link to `…/genie/rooms/<space_id>` whose text is the agent's name. When Genie answers directly, there is no such link, but there are SQL steps and `query_items`.

- **API:** `askGenie` extracts those links and adds this to `data-genie-status`:
  ```json
  "answeredBy": [ { "type": "genie-agent", "id": "01f1e987…", "name": "Wanderbricks Travel Service Data Overview", "url": "https://…/genie/rooms/01f1e987…" } ]
  ```
  or `[{ "type": "direct-sql" }]`, or `[{ "type": "unknown" }]`.
- **UI:** a chip on the answer: "Answered by: <agent>" (linking to the agent), or "Answered from tables".
- **Caveat:** this relies on Genie's answer format and is not an official field, so it must fall back to "unknown".

## Authentication

| Stage | Method | Status |
|-------|--------|--------|
| POC | Service principal `genie-poc-sp`, OAuth M2M (`POST /oidc/v1/token`, `grant_type=client_credentials`, scope `ai-gateway genie`) | **In use.** The token is cached and refreshed 5 minutes before its 1-hour expiry. |
| Production | On-behalf-of user: the signed-in user's Okta identity is exchanged for a Databricks token (token federation) | Planned. Recommended by Databricks. |

- **Secret scopes:** the OAuth secret must include the **full** `ai-gateway` scope. `ai-gateway:read` is refused by MCP with `Invalid scope, required scopes: ai-gateway`. Include `genie` as well.
- **Data access today:** with a service principal, every chat user sees whatever `genie-poc-sp` can see. That is acceptable for the POC, not for real users.
- **Permissions:** the service principal reached Genie MCP and the `samples` catalog through the default permissions of the `users` group, with no extra grants. Your own tables will need `USE CATALOG`, `USE SCHEMA` and `SELECT` grants, and possibly `EXECUTE` on `system.ai.genie_one_mcp` if defaults change.

## Configuration (`.env`)

| Variable | Used by | Purpose |
|----------|---------|---------|
| `API_PORT` | API | NestJS port (8080) |
| `UI_ORIGIN` | API | Origin allowed by CORS |
| `MOCK_STREAM_DELAY_MS` | API | Delay between streamed words from the mock models |
| `UI_PORT` | UI | Vite port (3000) |
| `VITE_API_BASE_URL` | UI | API address used by the browser |
| `DATABRICKS_HOST` | API | `dbc-27b4e145-1edf.cloud.databricks.com` |
| `DATABRICKS_WORKSPACE_ID` | API | The `o=` value of the workspace URL |
| `DATABRICKS_CLIENT_ID` | API | Service principal application ID |
| `DATABRICKS_CLIENT_SECRET` | API | OAuth secret (secret value, never commit) |
| `DATABRICKS_OAUTH_SCOPE` | API | `ai-gateway genie` |
| `GENIE_POLL_TIMEOUT_MS` | API | Maximum wait for an answer (default 180000) |

## Folder layout

```text
DatabricksPOC/
├── package.json                    npm workspaces; "dev" runs both apps
├── .env / .env.example             configuration (.env is git-ignored)
├── apps/
│   ├── ui/                         React 18 + Vite + MUI + Redux Toolkit, :3000
│   │   └── src/
│   │       ├── main.tsx            Redux Provider, MUI theme
│   │       ├── store/              Redux store, chat slice (apiBaseUrl, threadId)
│   │       └── app/
│   │           ├── App.tsx         App bar, "New chat"
│   │           └── chat/           ChatScreen, chat-transport, GenieStatusPanel, Markdown
│   └── api/                        NestJS 11, :8080
│       └── src/
│           ├── main.ts             Bootstrap, CORS, exposes x-thread-id
│           ├── app/
│           │   ├── chat/           ChatController, ChatService
│           │   └── common/         StubAuthGuard
│           └── mastra/
│               ├── index.ts        Mastra instance
│               ├── agents/         orchestrator-agent.ts, genie-one-agent.ts
│               ├── models/         mock-model.ts (scripted, no LLM)
│               ├── tools/          ask-genie.tool.ts
│               └── genie/          databricks-auth.ts, genie-mcp.ts, genie-types.ts
├── research/                       reference screenshots (statuses.png)
├── architecture.md                 full gc-bridge-ai architecture
├── proposal-poc.md                 this document
└── README.md                       how to run
```

## API contract

```http
POST http://localhost:8080/chat
Content-Type: application/json

{ "id": "<chat id>", "messages": [ <latest UI message> ], "threadId": "<optional>" }
```

- **Response:** SSE stream in the AI SDK UI message stream format, carrying `text-delta`, `tool-*`, `data-tool-agent` and `data-genie-status` parts.
- **`x-thread-id` header:** the thread to send with the next message.
- **`GET /chat/threads/:id`:** the stored messages of a thread.
- **`GET /health`:** liveness check.

**`data-genie-status` part**
```json
{
  "type": "data-genie-status",
  "id": "genie-<timestamp>",
  "data": {
    "title": "Analyzing the data",
    "status": "in_progress",
    "steps": [
      { "label": "Sending your question to Genie", "kind": "info", "state": "done" },
      { "label": "Executed SQL query", "detail": "SELECT ...", "kind": "sql", "state": "active" }
    ],
    "queries": [ { "itemId": "pub_..._output", "sql": "SELECT ..." } ],
    "deepLink": "https://<workspace-host>/one/chat/threads/...",
    "elapsedMs": 11500
  }
}
```

## Tech versions

| Part | Version |
|------|---------|
| Node | 24 |
| React | 18 |
| Vite | 8 |
| MUI | `@mui/material` 6 |
| Redux Toolkit | 2 |
| NestJS | 11 |
| TypeScript | 7 |
| Mastra | `@mastra/core` 1.86, `@mastra/ai-sdk` 1.12 |
| AI SDK | `ai` 7, `@ai-sdk/react` 4 |

## How to run

```bash
npm install
cp .env.example .env    # then fill in the Databricks values
npm run dev             # API on :8080, UI on :3000
```

Open http://localhost:3000 and ask, for example, "What is the average fare in samples.nyctaxi.trips?"

## Done when

1. `npm run dev` starts both apps with no errors. **Done**
2. A question shows the live status panel, then the answer streams in with tables and links. **Done**
3. A follow-up question ("break that down by...") keeps Genie's context. **Done**
4. Both apps type-check and the UI builds. **Done**

## Risks and open questions

| Item | Status |
|------|--------|
| Mastra API differences between versions | **Resolved.** The code was written against the installed type definitions. |
| Sub-agent delegation with a mock model | **Resolved.** Mastra exposes the sub-agent as the tool `agent-genieOneAgent` (input `prompt`). |
| Nested data parts (sub-agent tool to UI) | **Resolved.** `writer.custom()` inside `askGenie` reaches the UI through both agents. |
| NestJS and SSE | **Resolved.** The stream is written to the raw Express response with `pipeUIMessageStreamToResponse`. |
| `progress_steps` format | **Resolved.** See Observed behaviour. |
| M2M scope | **Resolved.** Full `ai-gateway` plus `genie`. |
| Persistence | **Open.** Threads and Genie conversation IDs live in memory and are lost on API restart (including each code save under `apps/api`). |
| Which Genie | **Decided.** Genie One chooses among the three Genie Agents. Per-agent Genie Agent MCP was reviewed and put on hold. |
| Agent routing reliability | **Open.** Genie One sometimes misses the right agent or treats `samples` as demo data. Agent tuning improved this but did not fix it fully. |
| Genie One memory | **Open.** Memory is kept per identity, so all users share `genie-poc-sp`'s memory, including earlier failed answers. |
| Which agent answered | **Open.** No official field. Proposed: detect the `/genie/rooms/<space_id>` link in `final_answer`. |
| Duplicate tables | **Open.** Genie's own `final_answer` sometimes contains the same table twice. |
| Per-user data access | **Open.** Needs on-behalf-of-user auth before real users. |

## Next steps

1. **"Answered by" chip:** detect the agent link in `askGenie`, add `answeredBy` to `data-genie-status`, and show it in the UI.
2. **Genie One memory:** check whether `genie-poc-sp`'s memory can be cleared or turned off.
3. **Charts:** finish the MCP Apps (`view_ask`) research, then choose between embedding Genie's view and drawing our own charts.
4. **Full query results:** expand a query step to show its rows (`genie_get_query_result`).
5. **Persistence:** Mastra storage with LibSQL, then MongoDB, for threads and Genie conversation IDs.
6. **Real LLM:** swap the mock models for the COREAPI model, so the orchestrator routes between sub-agents itself.
7. **Auth:** Okta guard in the API, then on-behalf-of-user tokens for Databricks.
8. **Offline mode:** optional `GENIE_MODE=mock` for fast UI work without Databricks.
9. **Move to the monorepo:** chat screen into the `insights-ui` remote, API code into `apps/api` of `gc-bridge-ai`.
10. **Per-agent MCP (on hold):** revisit only if exact routing becomes a must-have.

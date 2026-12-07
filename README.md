# Chat Flow POC: Mastra + Databricks Genie MCP

A small, runnable copy of the `gc-bridge-ai` chat flow:

- **UI:** React 18
- **API:** NestJS 11
- **Agents:** a Mastra orchestrator and a `genie-one-agent` sub-agent, both running inside the API.
- **Data:** the sub-agent answers questions about Databricks data through the **Genie One MCP** server.
- **Live status:** while Genie works, the chat shows a live Genie-style status panel.

**What it leaves out:** there is no LLM of our own (the agents use scripted mock models), no MongoDB (threads live in memory), and no real user login (a stub guard marks where Okta goes).

| Document | Contents |
|----------|----------|
| [`research/proposal-poc.md`](research/proposal-poc.md) | Design, diagrams, contracts, risks |
| [`research/what_we_did.md`](research/what_we_did.md) | Step-by-step story of what was built and learned |
| [`research/test.md`](research/test.md) | Demo test results and recommended demo questions |
| [`architecture.md`](architecture.md) | Architecture of the real `gc-bridge-ai` system |

## Architecture

```mermaid
flowchart LR
    User((User))

    subgraph Browser ["Browser"]
        UI["apps/ui (:3000)<br/>ChatScreen, useChat<br/>GenieStatusPanel, Markdown"]
    end

    subgraph API ["apps/api: NestJS 11 (:8080), one Node process"]
        Controller["ChatController<br/>POST /chat"]
        Service["ChatService<br/>in-memory threads"]
        subgraph Mastra ["apps/api/src/mastra"]
            Orchestrator["orchestrator agent<br/>(mock model)"]
            GenieAgent["genie-one-agent<br/>(mock model)"]
            Tool["askGenie tool"]
            Auth["databricks-auth<br/>token cache"]
        end
    end

    subgraph DBX ["Databricks workspace"]
        OIDC["/oidc/v1/token"]
        MCP["Genie One MCP<br/>system.ai.genie_one_mcp"]
        subgraph Agents ["Genie Agents"]
            GA1["NYC Taxi"]
            GA2["Bakehouse"]
            GA3["Wanderbricks"]
        end
        SQL["Genie direct SQL"]
    end

    User --> UI
    UI -->|"HTTPS POST /chat"| Controller --> Service
    Controller -.->|"SSE stream"| UI
    Service -->|"handleChatStream()<br/>in-process"| Orchestrator
    Orchestrator -->|"agent-genieOneAgent"| GenieAgent
    GenieAgent -->|"askGenie"| Tool
    Tool --> Auth -->|"client_credentials"| OIDC
    Tool -->|"MCP over HTTPS<br/>Bearer token"| MCP
    MCP -->|"Genie chooses"| Agents
    MCP -->|"no agent found"| SQL
```

Only two hops cross the network:
- **Browser to API:** an HTTPS request, with the answer streamed back over Server-Sent Events (SSE).
- **API to Databricks:** HTTPS for the OAuth token and the MCP calls.

Everything inside the API is plain function calls.

## How a question flows

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant UI as UI
    participant API as ChatController + ChatService
    participant O as orchestrator
    participant G as genie-one-agent
    participant T as askGenie
    participant M as Genie One MCP

    U->>UI: Asks a question
    UI->>API: POST /chat (latest message, threadId)
    API-->>UI: SSE stream opens (x-thread-id header)
    API->>O: handleChatStream (in-process)
    O->>G: delegates (agent-genieOneAgent tool)
    G->>T: calls askGenie(question)
    T->>M: genie_ask (+ conversation_id for follow-ups)
    M-->>T: conversation_id, response_id, in_progress
    T->>T: wait 1.5 s
    loop until status is not in_progress
        T->>M: genie_poll_response (retry if "not found")
        M-->>T: status, progress steps, queries
        T->>M: genie_get_query_result (each new query)
        M-->>T: columns, rows
        T-->>UI: data-genie-status (live status panel + result tables)
    end
    opt user presses Stop, timeout or error
        T->>M: genie_cancel_response
    end
    T-->>G: cleaned answer + Explore in Databricks link
    G-->>O: answer
    O-->>UI: answer streams in as text
```

1. The UI posts only the latest message and the `threadId`.
2. The API keeps the thread history in memory and calls the orchestrator in the same process.
3. The orchestrator's mock model always delegates to `genie-one-agent`, whose mock model always calls `askGenie`.
4. `askGenie` asks Genie, then polls.
   - **Status:** after each poll it streams a `data-genie-status` part, which the UI shows as a live timeline.
   - **Text cleanup:** it strips the notes Genie writes for LLMs from the final text.
   - **Follow-ups:** it stores Genie's `conversation_id` per chat thread, so follow-up questions keep their context.
   - **Result tables:** for each query Genie runs, it calls `genie_get_query_result` (up to `GENIE_RESULT_ROW_LIMIT` rows) and sends the columns and rows to the UI, which shows them as tables under the answer. Genie's own markdown copy of those tables is dropped from the answer text.
   - **Cancel:** the Stop button aborts the request. The API then calls `genie_cancel_response`, as it does on timeout or on an error.
   - **Approvals:** if Genie reports `pending_approval`, it continues with `resumed_by_response_id` once the approval is answered; otherwise it stops and links to Databricks, where the approval happens.
5. Genie One decides which Genie Agent answers, or writes SQL against the tables directly.

## Run

```bash
npm install
cp .env.example .env    # first time only; fill in the Databricks values
npm run dev             # API on :8080, UI on :3000
```

- **UI:** http://localhost:3000
- **API:** http://localhost:8080 (`GET /health`, `POST /chat`, `GET /chat/threads/:id`)
- **Other scripts:** `npm run typecheck` (both apps), `npm run build -w apps/ui`.

Example questions:
- "What is the average fare amount in samples.nyctaxi.trips?"
- "Which bakery franchise had the highest total sales?"
- "How many travel bookings were cancelled?"

`research/test.md` has the tested list.

### Without Databricks: mock Genie server

```bash
npm run dev:mock        # mock Genie on :8090, API pointed at it, UI
```

Or run `npm run mock:genie` and set `GENIE_MCP_URL=http://localhost:8090/mcp` in `.env`. See `apps/genie-mock/README.md` for the scenarios and the second option, which also fakes OAuth.

## Configuration

Both apps read the `.env` file in the project root. `.env` is git-ignored; `.env.example` is the committed template.

| Variable | Used by | Default | Purpose |
|----------|---------|---------|---------|
| `API_PORT` | API | `8080` | NestJS port |
| `UI_ORIGIN` | API | `http://localhost:3000` | Origin allowed by CORS |
| `MOCK_STREAM_DELAY_MS` | API | `30` | Delay between streamed words from the mock models |
| `UI_PORT` | UI | `3000` | Vite port |
| `VITE_API_BASE_URL` | UI | `http://localhost:8080` | API address used by the browser |
| `DATABRICKS_HOST` | API | | Workspace host, without `https://`. A value with a scheme, such as `http://localhost:8090`, is used as is (mock server) |
| `DATABRICKS_WORKSPACE_ID` | API | | The `o=` value of the workspace URL |
| `DATABRICKS_CLIENT_ID` | API | | Service principal application ID |
| `DATABRICKS_CLIENT_SECRET` | API | | Service principal OAuth secret. **Never commit.** |
| `DATABRICKS_OAUTH_SCOPE` | API | `ai-gateway genie` | Scopes requested for the token |
| `GENIE_POLL_TIMEOUT_MS` | API | `180000` | Maximum wait for a Genie answer |
| `GENIE_RESULT_ROW_LIMIT` | API | `100` | Most rows fetched per query result table (`genie_get_query_result`) |
| `GENIE_MCP_URL` | API | | Optional. Sends MCP calls to this URL (such as the mock) and skips Databricks OAuth |
| `GENIE_MCP_TOKEN` | API | `mock-token` | Bearer token sent when `GENIE_MCP_URL` is set |
| `GENIE_MCP_CONNECT_TIMEOUT_MS` | API | `30000` | Time allowed for the first MCP connection (token, `initialize`, `tools/list`) |
| `GENIE_MCP_APP` | API | `on` | `off` disables Genie's MCP Apps view: questions go through `genie_ask` and only our own result tables are shown |

Only `VITE_*` variables reach the browser, so never give a secret that prefix. Restart `npm run dev` after changing `.env`.

## Genie MCP Apps view

Genie One MCP ships an interactive view (`ui://genie/mcp-app.html`) that draws its answer, tables and charts. The chat hosts it with `@mcp-ui/client`'s `AppRenderer`:

1. The API declares MCP Apps support in `initialize` (the `io.modelcontextprotocol/ui` extension). Without it Genie hides `view_ask` and the view tools.
2. `askGenie` calls `view_ask` instead of `genie_ask`, polls `view_poll_response` and streams Genie's activity as progress steps. When the answer is ready it streams a `data-genie-view` part (tool input, final tool result, resource URI), so the view itself does not poll.
3. `GenieAppView` loads the view's HTML through `POST /genie/app/resources/read` and renders it in a sandbox proxy served by `GET /genie/app/sandbox`, on the API origin, so it is a different origin from the chat.
4. The view calls back through `POST /genie/app/tools/call`, which only forwards `view_poll_response`, `view_fetch_query_results`, `view_respond_approval` and `genie_get_query_result`.

The sandbox's Content Security Policy comes from the resource's `_meta.ui.csp`. It also allows `'unsafe-eval'`, because Genie's chart renderer needs it. Charts appear only when Genie builds one (for example for SQL run directly on a table); answers from a Genie space can show "did not generate a valid visualization". Set `GENIE_MCP_APP=off` to go back to the plain flow. Diagrams of the full flow: [research/genie-mcp-app-view.md](research/genie-mcp-app-view.md).

## Databricks setup

1. **Service principal:** in workspace settings, open Identity and access, then Service principals, and add a new one, for example `genie-poc-sp`, with Workspace access and Databricks SQL access.
2. **OAuth secret:**
   - On the service principal's **Secrets** tab, choose **Other APIs** and add the scopes **`ai-gateway`** and **`genie`**.
   - Use the **full** access level. `ai-gateway:read` is refused by Genie MCP with `Invalid scope, required scopes: ai-gateway`.
   - Put the secret only in `.env`.
3. **Data access:** the `samples` catalog worked through the default `users` group. Your own tables need `USE CATALOG`, `USE SCHEMA` and `SELECT` grants for the service principal.
4. **Genie Agents (optional):**
   - Create Genie Agents in the Databricks sidebar, one per topic.
   - Share each with the service principal at **Can Run**.
   - Start each description with the questions the agent owns. Genie One uses it to choose the agent.

## Project layout

```text
apps/
├── ui/                             React 18 + Vite + MUI + Redux Toolkit, :3000
│   └── src/
│       ├── main.tsx                Redux Provider, MUI theme
│       ├── store/                  Redux store, chat slice (apiBaseUrl, threadId)
│       └── app/
│           ├── App.tsx             App bar, "New chat"
│           └── chat/
│               ├── ChatScreen.tsx       useChat, message list, input
│               ├── chat-transport.ts    POST /chat, reads x-thread-id
│               ├── GenieStatusPanel.tsx Genie-style live status timeline
│               └── Markdown.tsx         answers with tables, SQL, links
├── api/                            NestJS 11, :8080 (hosts Mastra)
│   └── src/
│       ├── main.ts                 Bootstrap, CORS, exposes x-thread-id
│       ├── app/
│       │   ├── chat/               ChatController (SSE), ChatService (threads, dispatch)
│       │   └── common/             StubAuthGuard (placeholder for Okta / UAM)
│       └── mastra/
│           ├── index.ts            Mastra instance
│           ├── agents/             orchestrator-agent.ts, genie-one-agent.ts
│           ├── models/             mock-model.ts (scripted models, no LLM)
│           ├── tools/              ask-genie.tool.ts
│           └── genie/              databricks-auth.ts, genie-mcp.ts (@mastra/mcp MCPClient), genie-types.ts
└── genie-mock/                     mock Genie One MCP server, :8090 (see its README)
research/                           proposal, findings, test results, screenshots
```

## Changing behaviour

- **Agent routing (no LLM):** edit `apps/api/src/mastra/models/mock-model.ts`. The orchestrator always delegates to `genie-one-agent`, which always calls `askGenie`.
- **Real LLM later:** replace `model:` in the two agent files with the COREAPI model.
- **Genie timeout:** set `GENIE_POLL_TIMEOUT_MS`.

## Known limits

- **Chats are not saved:** threads and Genie conversation IDs live in memory and are lost when the API restarts. `tsx watch` also restarts the API on every save under `apps/api`.
- **One identity for everyone:** every user acts as the service principal, so they all see the same data and share one Genie One memory, including earlier failed answers.
- **Routing is Genie's choice:** Genie One does not always pick the right Genie Agent. Some travel questions are refused as "demo data".
- **No charts:** Genie MCP returns text and tables only.
- **Slow answers:** 15 to 45 seconds is typical.
- **Expected start-up warning:** Mastra logs that no storage is configured.
- **Explicit injection:** the API runs through `tsx`, which does not emit decorator metadata, so Nest providers are injected with an explicit `@Inject(...)`.

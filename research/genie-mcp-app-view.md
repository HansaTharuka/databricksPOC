# Genie MCP Apps View: How It Works

This note explains how the chat shows Genie's own interactive view, with its answer, tables and charts (bar, pie, line, scatter), inside our UI. It is built on the MCP Apps extension (`io.modelcontextprotocol/ui`) and `@mcp-ui/client`.

## 1. The parts

```mermaid
flowchart LR
    subgraph Browser
        subgraph UI["Chat UI (localhost:3000)"]
            CS["ChatScreen<br/>useChat"]
            GV["GenieAppView<br/>AppRenderer (@mcp-ui/client)"]
        end
        subgraph SBX["Sandbox proxy iframe (localhost:8080, different origin)"]
            INNER["Inner iframe<br/>Genie view: ui://genie/mcp-app.html<br/>charts and tables"]
        end
    end

    subgraph API["NestJS API (localhost:8080)"]
        CHAT["POST /chat<br/>ChatService and Mastra agents"]
        TOOL["askGenie tool<br/>ask-genie.tool.ts"]
        APP["GenieAppController<br/>GET /genie/app/sandbox<br/>POST /genie/app/resources/read<br/>POST /genie/app/tools/call"]
        MCP["genie-mcp.ts<br/>Mastra MCPClient<br/>declares MCP Apps support"]
    end

    subgraph DBX["Databricks"]
        GENIE["Genie One MCP<br/>system.ai.genie_one_mcp"]
        ASSETS["ui-assets.cloud.databricks.com<br/>view JS and CSS"]
    end

    CS -- "question (SSE stream back)" --> CHAT
    CHAT --> TOOL
    TOOL --> MCP
    APP --> MCP
    MCP -- "OAuth M2M token, JSON-RPC" --> GENIE
    CS -- "data-genie-view part" --> GV
    GV -- "load view HTML" --> APP
    GV -- "creates" --> SBX
    GV <-. "postMessage (JSON-RPC)" .-> SBX
    SBX <-. "relays postMessage" .-> INNER
    INNER -- "script, style, font" --> ASSETS
    GV -- "view's tool calls" --> APP
```

**Key point:** the Databricks token never reaches the browser. Every call the view makes goes through our API, which allows only a fixed list of tools.

## 2. One question, end to end

The server polls Genie on its own and streams progress steps to the chat. It sends Genie's view only once the answer is ready, with the final result, so the view has nothing left to poll. Only one poller talks to Genie at a time.

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant UI as ChatScreen
    participant API as API /chat (askGenie)
    participant G as Genie One MCP
    participant V as GenieAppView (AppRenderer)
    participant P as Sandbox proxy
    participant W as Genie view (inner iframe)
    participant R as API /genie/app/*

    Note over API,G: Once per session: initialize declares<br/>io.modelcontextprotocol/ui, so Genie lists view_ask and the view tools
    U->>UI: "show a line chart of order price per month"
    UI->>API: POST /chat
    API->>G: tools/call view_ask {question}
    G-->>API: {conversation_id, response_id} + _meta.ui.resourceUri
    API-->>UI: data-genie-status (viewPending: true)<br/>"Sending your question to Genie"

    loop every ~1 s until the turn ends
        API->>G: view_poll_response (app-only, answers at once)
        G-->>API: status + items_json (Genie's activity log)
        API-->>UI: data-genie-status with new steps<br/>"Reading samples.tpch.orders", "Running execute sql query", ...
    end
    Note over UI: Progress panel only.<br/>Our result tables stay hidden while viewPending,<br/>so nothing appears and then vanishes.

    API->>G: genie_poll_response (once)
    G-->>API: final answer text, query items
    API-->>UI: data-genie-view {toolInput, toolResult = last view_poll_response}
    API-->>UI: data-genie-status completed (panel collapses)
    API-->>UI: answer text (hidden while the view shows)

    UI->>V: render view part
    V->>R: POST resources/read ui://genie/mcp-app.html (cached per URI)
    R->>G: resources/read
    G-->>R: HTML + _meta.ui.csp
    R-->>V: html, csp
    V->>P: create iframe /genie/app/sandbox?csp=...
    Note over P: Response header sets a CSP built from the view's csp<br/>(+ 'unsafe-eval' for charts) and frame-ancestors = UI origin
    P-->>V: ui/notifications/sandbox-proxy-ready
    V->>P: ui/notifications/sandbox-resource-ready {html}
    P->>W: write HTML into inner iframe
    W->>V: ui/initialize (relayed)
    V-->>W: host info, capabilities, context
    V->>W: tool input + final tool result (status completed)

    W->>V: tools/call view_fetch_query_results
    V->>R: POST tools/call
    R->>G: view_fetch_query_results
    G-->>W: rows (via R and V)
    Note over W: draws chart from the viz_spec<br/>(bar, pie, line, scatter...)
    W->>V: ui/notifications/size-changed
    V->>V: set iframe height to fit the content (up to 8000px)
```

### What the user sees

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Working: question sent
    Working: Progress panel (expanded)<br/>Analyzing the data · 19s<br/>✓ Sending your question to Genie<br/>✓ Reading samples.tpch.orders<br/>✓ Running execute sql query<br/>● Running create raw viz
    Answer: Steps collapsed + Genie's view<br/>› Analyzed the data · 21s · 4 steps<br/>[ title, text, chart, table, Explore in Genie ]
    Fallback: Our own answer + result tables
    Working --> Answer: data-genie-view arrives
    Answer --> Fallback: view fails to load
    Working --> Fallback: cancelled or error (no view sent)
```

### Why the server polls `view_poll_response`

| Poll | Answers | Progress it reports |
|------|---------|---------------------|
| `genie_poll_response` | after waiting ~3 s | `progress_steps` stay empty until Genie runs its first query, often 20 s or more |
| `view_poll_response` | at once | `items_json` lists every action as it happens: memory lookups, assets read, Genie's reasoning, SQL, chart creation |

`askGenie` maps each new `function_call` or `message` item to a step (`viewItemStep` in `ask-genie.tool.ts`). When the turn ends it calls `genie_poll_response` once for the final answer and query items, and hands the last `view_poll_response` result to the view.

## 3. What each piece does

| Piece | File | Role |
|------|------|------|
| MCP client | `apps/api/src/mastra/genie/genie-mcp.ts` | Patches `initialize` to declare MCP Apps support. Builds the app-only tools that Mastra filters out. Reads resources. |
| Ask tool | `apps/api/src/mastra/tools/ask-genie.tool.ts` | Calls `view_ask` when the view is available (else `genie_ask`), polls `view_poll_response` and streams its activity as progress steps, then sends the `data-genie-view` part with the final result. |
| Relay | `apps/api/src/app/genie-app/genie-app.controller.ts` | `resources/read` (only `ui://genie/`), `tools/call` (allow-list: `view_poll_response`, `view_fetch_query_results`, `view_respond_approval`, `genie_get_query_result`). Retries "response_id not found" and logs the error's cause chain. |
| Sandbox page | `apps/api/src/app/genie-app/sandbox-page.ts` | Double-iframe proxy. Checks the parent origin, writes the view's HTML into an inner iframe, relays messages. CSP from the view's `_meta.ui.csp`. |
| Host | `apps/ui/src/app/chat/GenieAppView.tsx` | Renders `AppRenderer`, forwards tool calls and resource reads to the relay, opens links, sends follow-up messages back to the chat, sizes the iframe. |
| Chat | `apps/ui/src/app/chat/ChatScreen.tsx` | While `viewPending`, shows only the progress panel. Once the `data-genie-view` part arrives, shows the steps collapsed above `GenieAppView`; our answer text and result tables stay hidden, and come back if the view fails to load. |

## 4. Security boundaries

```mermaid
flowchart TB
    A["Chat UI origin<br/>localhost:3000<br/>cookies, app state"] -->|"postMessage only"| B["Sandbox proxy origin<br/>localhost:8080/genie/app/sandbox<br/>CSP header, frame-ancestors = UI"]
    B -->|"sandbox: allow-scripts allow-same-origin allow-forms"| C["Genie view<br/>can load only Databricks assets<br/>no fetch to other hosts"]
    C -.->|"tool calls through the host"| D["API relay<br/>allow-list of 4 tools<br/>holds the Databricks token"]
```

- **Separate origin:** the view cannot read the chat's DOM, storage or cookies.
- **CSP:** scripts and styles load only from the domains the view declares. `connect-src` is `'self'` only. `'unsafe-eval'` is allowed because Genie's chart renderer needs it.
- **Allow-list:** the view cannot ask Genie anything new on its own. It can only poll, fetch results and answer approvals for the conversation it was given.

## 5. Things we learned

- Genie hides `view_ask` and the view tools unless the client declares `{"mimeTypes": ["text/html;profile=mcp-app"]}`. Mastra sends `{}`, so we patch the request body.
- `AppRenderer` rebuilds its bridge whenever an object or function prop changes, so all props must be stable (constants, `useMemo`, ref-based handlers). Otherwise it loops on "Not connected".
- The view reports width 0, so the iframe width must be forced to 100%.
- The view caps its own `<html>` at `max-height: 700px` and ignores the host's `containerDimensions.maxHeight`. The sandbox proxy injects CSS that lifts the cap, so the view reports its full height and the frame grows to fit, with no nested scrollbar.
- Without `'unsafe-eval'` the view shows "did not generate a valid visualization".
- Charts appear only when Genie builds one. Naming the type ("pie chart", "line chart", "scatter chart") with "Using SQL directly on ..." works reliably. Answers from a Genie space often come without a chart.
- When both the server and the view polled Genie, each question made two long-poll streams, which slowed answers and caused intermittent `fetch failed` and "response_id not found" errors. Sending the view only with the final result removed the view's polling (14 view requests per question down to 2).
- `GENIE_MCP_APP=off` turns the view off and falls back to `genie_ask` and our own tables.

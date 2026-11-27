# What We Did: Chat POC with Mastra and Databricks Genie MCP

This document explains, in order, what was explored and built in this working session, what was learned along the way, and what is still open. For the detailed design, diagrams and contracts, see `research/proposal-poc.md`. For running the code, see `README.md`.

## 1. Starting point: understanding the real system

We began from the architecture of the real `gc-bridge-ai` monorepo and wrote it up in `architecture.md`.

- **Layers:**
  - **Frontend:** `apps/insights-ui`, a React remote loaded inside the `apps/ui` shell.
  - **API:** NestJS in `apps/api`.
  - **Agent layer:** Mastra, embedded inside the API.
  - **Data:** MongoDB Atlas, plus an LLM behind COREAPI / Apigee.
- **How the parts talk to each other:**
  - **Browser to API:** HTTPS `POST /chat` with an Okta bearer token. The reply streams back as Server-Sent Events (SSE) in the AI SDK "UI message stream" format. The browser sends only the latest message, and the thread ID comes back in an `x-thread-id` header.
  - **API to Mastra:** no network at all. Mastra runs in the same Node process, and the API calls `handleChatStream(...)` as an ordinary function.
  - **Orchestrator to sub-agent:** also in-process. The orchestrator agent delegates to `genie-one-agent` through Mastra's sub-agent tools.
- **Project structure:** we mapped every box in the diagram to a folder in the real repo, for example `apps/api/src/app/chat`, `apps/api/src/mastra/agents` and `agent-factory.ts`.

**Decision:** for the proof of concept (POC), leave out MongoDB, the COREAPI LLM and real authentication, and keep only the request flow.

## 2. Phase 1: a runnable copy of the chat flow

We wrote `research/proposal-poc.md` first, then built a small project with the same folder layout as the real repo. It uses npm workspaces instead of Nx, to keep setup fast.

| Part | What it is |
|------|------------|
| `apps/ui` | React 18 + Vite + MUI + Redux Toolkit on port 3000. One chat screen using `useChat` and a custom transport that mimics `genie-one-transport`. |
| `apps/api` | NestJS 11 on port 8080. `ChatController` (`POST /chat`, `GET /chat/threads/:id`), `ChatService`, and a `StubAuthGuard` that marks where Okta goes later. |
| `apps/api/src/mastra` | A Mastra instance with an `orchestrator` agent and a `genie-one-agent` sub-agent. |

**How agents run without an LLM.** Mastra agents always need a model. We wrote small *scripted mock models* that follow the AI SDK model interface and produce fixed output.

- **Orchestrator:** always calls its sub-agent tool, then repeats the answer.

This keeps the real Mastra code paths (delegation, tools, streaming) working with no API keys.

**What we learned building Phase 1**
- **Sub-agent tool:** Mastra exposes a sub-agent to its parent as a tool named `agent-<key>` (here `agent-genieOneAgent`), whose input is `{ prompt }`.
- **Streaming in NestJS:** the stream must be written straight to the Express response (`pipeUIMessageStreamToResponse`). Otherwise Nest tries to serialise it.
- **Dependency injection:** the API runs through `tsx`, which does not emit decorator metadata, so Nest services are injected with an explicit `@Inject(...)`.
- **Threads:** kept in memory and lost when the API restarts. Mastra itself stores nothing, because no Mastra memory is configured.
- **Authentication:** there is none yet. The UI sends no token, and the stub guard lets everything through.

**Configuration** moved into one root `.env` file (with `.env.example` as the committed template), read by both apps: ports, CORS origin, API URL, and later the Databricks settings.

## 3. Researching Databricks Genie MCP

The goal was to connect `genie-one-agent` to Databricks Genie. We read the Databricks docs for Genie MCP and Genie One.

- **Genie MCP:** a managed MCP server that Databricks hosts inside the workspace, so there is nothing to deploy. It answers plain-language questions about workspace data. Genie finds the data, writes and runs SQL, and returns an answer with links.
- **Endpoint:** `https://<workspace-host>/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=<workspace-id>`, over streamable HTTP with a bearer token.
- **Beta endpoint:** the older `/api/2.0/mcp/genie` reaches end of life on 30 November 2026.
- **Asynchronous:** `genie_ask` returns at once with `in_progress`, and the client must keep calling `genie_poll_response` until it finishes.
- **Identity:** Unity Catalog permissions are enforced using the identity of the token.

**Authentication options for an app running outside Databricks**

| Option | Notes |
|--------|-------|
| Personal access token | Fastest; runs as the person who owns it |
| **Service principal (OAuth machine-to-machine)** | **Chosen.** The app exchanges a client ID and secret for a 1-hour token |
| On behalf of the user | Recommended for production, so each user sees only their own data |

We also designed a **live status panel** modelled on Genie's own UI (`research/statuses.png`): show Genie's progress steps while it works, instead of a blank wait.

## 4. Setting up Databricks and authentication

The workspace turned out to be Databricks on **AWS** (`dbc-27b4e145-1edf.cloud.databricks.com`), not Azure. Genie MCP works the same on both.

1. **Service principal:** created `genie-poc-sp` through the workspace settings, driving Chrome from this session. It has Workspace access, Databricks SQL access and Consumer access; Admin is off.
2. **OAuth secret:** generated by the user, not by Claude, so the secret never appeared in the conversation. It is stored only in the git-ignored `.env`.

**Lesson learned about scopes.** The first secret was generated with read-only scopes (`ai-gateway:read`, `genie:read`).

| Step | Result |
|------|--------|
| Request a token for those scopes | Works |
| Call Genie MCP with that token | Refused: `Invalid scope, required scopes: ai-gateway` |

The fix was a new secret with the **full `ai-gateway`** scope, plus `genie`. Avoid `all-apis`; the Databricks dialog itself warns that a leaked secret would then be unrestricted.

**Permissions:** no extra `GRANT`s were needed. Through the default `users` group, the service principal could already call Genie MCP and read the built-in `samples` catalog. Your own tables will need grants later.

### How authentication works today

The POC has three hops, and each is secured differently.

| Hop | Mechanism today | Notes |
|-----|-----------------|-------|
| Browser to API | **None.** `StubAuthGuard` lets every request through and attaches a fixed `poc-user`. CORS only allows pages from `http://localhost:3000`, which is not security. | Placeholder for `OktaGuard` and `UamPermissionGuard`. |
| API to Mastra agents | **Not needed.** Same Node process, plain function calls. | `ChatService` passes the chat `threadId` to the agents and tools in a Mastra `RequestContext`. |
| API to Databricks | **OAuth machine-to-machine** with service principal `genie-poc-sp`. | Every Genie MCP call carries `Authorization: Bearer <token>`. |

**Token flow (API to Databricks)**

```mermaid
sequenceDiagram
    autonumber
    participant T as askGenie tool
    participant A as databricks-auth.ts
    participant O as Databricks /oidc/v1/token
    participant M as Genie One MCP

    T->>A: getDatabricksToken()
    alt Cached token has more than 5 minutes left
        A-->>T: Cached token
    else No token, or close to expiry
        A->>O: POST grant_type=client_credentials, scope="ai-gateway genie"<br/>Basic auth: client ID + secret
        O-->>A: access_token, expires_in 3600
        A->>A: Cache the token with its expiry time
        A-->>T: New token
    end
    T->>M: MCP request with Authorization: Bearer token
    M->>M: Check token scope (needs full ai-gateway)<br/>and Unity Catalog permissions of genie-poc-sp
    M-->>T: Result
```

- **Code:** `apps/api/src/mastra/genie/databricks-auth.ts`.
- **Caching:** the token lasts 1 hour. It is cached in memory and refreshed 5 minutes before it expires. Concurrent requests share one refresh instead of each fetching a token.
- **Errors:** if the token request fails, the error names the HTTP status and Databricks' reason, for example a wrong secret or missing scope.
- **Settings in `.env`:**

| Variable | Value / purpose |
|----------|-----------------|
| `DATABRICKS_HOST` | `dbc-27b4e145-1edf.cloud.databricks.com` |
| `DATABRICKS_WORKSPACE_ID` | The `o=` value in the workspace URL |
| `DATABRICKS_CLIENT_ID` | Application ID of `genie-poc-sp` |
| `DATABRICKS_CLIENT_SECRET` | The OAuth secret. A secret: kept only in `.env`, never committed. |
| `DATABRICKS_OAUTH_SCOPE` | `ai-gateway genie` |

**How the secret was handled**
- **Created by the user:** the user generated it in the Databricks UI and pasted it into `.env` themselves. Claude created the service principal through Chrome, but deliberately did not generate the secret, so it never appeared in screenshots or in the conversation.
- **Never printed:** the test scripts only report whether a secret is set and its length. They never print the secret or any token.
- **Git-ignored:** `.env` is listed in `.gitignore`. `.env.example` holds placeholders only.

**Whose data Genie sees**
- Genie runs every query **as `genie-poc-sp`**, so every chat user sees exactly what that service principal can see. That is fine for the `samples` catalog in a POC, but not for real users or sensitive data.

**Path to production**
1. **UI to API:** the UI signs in with Okta and sends `Authorization: Bearer <okta token>`, and `OktaGuard` and `UamPermissionGuard` replace `StubAuthGuard`.
2. **User identity to Mastra:** `ChatService` puts the verified user into the Mastra `RequestContext`, next to `threadId`, so tools know who is asking.
3. **API to Databricks:** replace the shared service principal token with an **on-behalf-of-user** token. The user's Okta identity is exchanged for a Databricks token through token federation. Genie then applies each user's own Unity Catalog permissions, and the service principal is no longer needed for chat.

### Inside `databricks-auth.ts`

The module is small, but each part has a reason.

**1. `readDatabricksConfig()`**
- Reads the host, workspace ID, client ID, client secret and scope from `.env`.
- If any value is missing, it throws an error naming it, for example `Databricks config missing in .env: clientSecret`. This fails clearly at the first question instead of with a confusing 401 later.
- The scope defaults to `ai-gateway genie`.

**2. `fetchToken()`: the OAuth call**
- Sends `POST https://<host>/oidc/v1/token`, the workspace-level OIDC token endpoint.
- The client ID and secret go in an HTTP **Basic** `Authorization` header, not in the body.
- The body is `grant_type=client_credentials` plus `scope`. The token can do only what those scopes allow.
- On failure, the error carries the HTTP status and Databricks' `error_description`.
- On success, it caches `{ token, expiresAt }`, where `expiresAt` is now plus `expires_in` (normally 3600 seconds).

**3. `getDatabricksToken()`: cache and refresh**
- **Refresh margin:** a cached token is reused only while it has more than 5 minutes left (`REFRESH_MARGIN_MS`), so a token never expires partway through a request.
- **Shared refresh:** `inFlight ??= fetchToken(...)`. If ten questions arrive while there is no valid token, the first one starts the fetch and the other nine wait on the same promise. That is one token request, not ten.
- **Reset:** `.finally(() => inFlight = null)` clears the promise after success or failure, so the next call can try again.

**4. How the MCP client uses it**
- The `@mastra/mcp` `MCPClient` in `genie/genie-mcp.ts` is given a custom `fetch`, not a fixed token string. (Before section 12, the home-grown `GenieMcpSession` took a `getToken` function instead.)
- That `fetch` calls `await getDatabricksToken(config)` before **every** HTTP request: initialize, ask, each poll and cancel.
- So a question that polls for up to 3 minutes (`GENIE_POLL_TIMEOUT_MS`) across the refresh point picks up the new token without any extra code.

**Scopes compared**

| Scope on the secret | Token request | Genie MCP call |
|---|---|---|
| `ai-gateway:read genie:read` | Works | Refused: `Invalid scope, required scopes: ai-gateway` |
| `ai-gateway genie` | Works | **Works (in use)** |
| `all-apis` | Works | Avoided: a leaked secret could call any API |

- `ai-gateway` is required because Genie One MCP is served under `/ai-gateway/mcp-services/...`.
- `genie` covers the Genie APIs.
- Besides the scopes, each Genie Agent must be shared with `genie-poc-sp` at **Can Run**, or Genie One cannot use it.

**Gaps in the current code**

| Gap | Effect | Possible fix |
|---|---|---|
| No retry on HTTP 401 | If the secret is rotated or the token revoked early, the cached token keeps failing until it would have expired (up to about 55 minutes) | On a 401 in the custom `fetch` in `genie-mcp.ts`, clear the cache and retry once |
| No timeout on the token request | If Databricks hangs, as it did during testing, every waiting caller stalls on the same `inFlight` promise | `signal: AbortSignal.timeout(10_000)` on the token `fetch` |
| One global cache | Fine for one service principal, but cannot hold per-user tokens | Key the cache by user when moving to on-behalf-of-user tokens |
| Secret in an environment variable | Acceptable for a POC | Load it from a secret store (Vault, AWS Secrets Manager or Azure Key Vault) in production |

**On-behalf-of-user tokens in more detail**
- **Exchange:** the user's verified Okta JWT is exchanged at the same `/oidc/v1/token` endpoint using `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`. Databricks must first be configured with a federation policy that trusts Okta's issuer.
- **Effect:** Genie then applies each user's own Unity Catalog permissions, and each user gets their own Genie One memory instead of sharing `genie-poc-sp`'s.
- **Code impact:** small. The custom `fetch` in `genie-mcp.ts` already receives the Mastra `RequestContext` as its third argument, so only the token provider changes, plus putting the user into that context.

## 5. Testing the connection

We used small standalone scripts that never print the secret or the token.

- **Token:** HTTP 200 for scope `ai-gateway genie`, valid for 3600 seconds.
- **MCP handshake:** succeeded. The server calls itself `genie_chat` 1.0.0, and lists four tools: `genie_ask`, `genie_poll_response`, `genie_get_query_result` and `genie_cancel_response`.
- **First real question:** "How many trips are in samples.nyctaxi.trips?" returned **21,932** after about 24 seconds.

**How Genie's responses actually look.** These findings shaped the implementation:
- **Progress steps:** `progress_steps` is a list of plain strings, such as `Thinking: …`, `Running SQL: …` or `Query result: …`.
  - Each poll returns only the **new** steps, or `null`, and sometimes repeats the last one. The client must collect them.
- **Queries:** `query_items` lists each query as `{ item_id, sql }`.
- **Narration:** `narration_instruction` is advice to an LLM, not text for users.
- **Final text:** includes notes addressed to an LLM (`<!-- agent: … -->`), a hidden reasoning block and citation tags, all of which must be removed before showing it. `final_answer` holds the clean answer.
- **Timing:** about 17 to 33 seconds for simple questions, with roughly 5 seconds between updates.

## 6. Phase 2: connecting the agent to Genie

We dropped the planned "fake status steps" stage because the real connection and data format were already known. Then we built the real integration.

**API (`apps/api/src/mastra/`)**
- **`genie/databricks-auth.ts`:** gets the service principal token, caches it, and refreshes it 5 minutes before expiry.
- **`genie/genie-mcp-client.ts`:** a small MCP client (JSON-RPC over HTTP) plus the text clean-up. A home-grown client was chosen over a library to keep token refresh under our control. **Replaced later by `@mastra/mcp`; see section 12.**
- **`tools/askGenie`:**
  - Asks, polls every second, collects and cleans the steps, and turns `Running SQL:` into an "Executed SQL query" step with the SQL as detail.
  - After each poll, sends a `data-genie-status` update into the chat stream.
  - Gives up after `GENIE_POLL_TIMEOUT_MS`, calling `genie_cancel_response`.
  - Remembers Genie's `conversation_id` per chat thread, so follow-up questions keep their context.
- **Agents:** `genie-one-agent`'s mock model now calls `askGenie`. The orchestrator passes the answer through unchanged.

**UI (`apps/ui/src/app/chat/`)**
- **`GenieStatusPanel`:** a Genie-style timeline.
  - **While working:** "Analyzing the data", with a pulsing dot on the current step.
  - **When done:** collapses to "Analyzed the data", with a tick on each step.
  - Clicking a query step shows its SQL, and an "Open in Databricks" link is included.
- **`Markdown`:** renders answers with tables, code blocks and links (`react-markdown`, `remark-gfm`).

**Verified in the browser**

| Question | Result |
|----------|--------|
| Top 5 pickup zip codes by trips | Live steps, then the SQL and a correct table (about 27 s) |
| Average trip distance | 2.85 miles over 21,932 trips (about 19 s) |
| Follow-up: "break that down by pickup zip code, top 3 only" | Genie understood "that" and answered per zip code. Conversation context works. |

**Two fixes after the first browser test**
- Repeated steps from Genie are now skipped.
- The answer uses Genie's `final_answer` (plus an "Explore in Databricks" link) instead of the full text, which repeated the SQL and tables already shown in the panel.

**Important technical confirmation:** a status update written inside the *sub-agent's* tool travels through both agents and reaches the UI unchanged. This was the biggest open risk in the design.

## 7. Charts: what Genie MCP does and does not give us

Genie's own web app shows charts (for example a donut chart of review sentiment, `research/sample_response.png`). We tested whether the MCP tools provide them.

- **`genie_ask` and `genie_poll_response`:** return text, Markdown **tables** and SQL, but **no chart and no chart description**, even when explicitly asked for a chart.
- **MCP Apps:** when the client declares support for MCP Apps (interactive views), the server offers more:
  - `view_ask`, plus tools only the view itself calls: `view_poll_response`, `view_fetch_query_results`, `view_respond_approval`.
  - A UI resource, `ui://genie/mcp-app.html`, which is most likely Databricks' own interactive Genie view, including charts.
- **Blocked:** before we could download that view, the Databricks host stopped responding from this machine (connection timeouts, even with plain `curl`).

**Options for charts** (not decided yet)

| Option | Idea | Trade-off |
|--------|------|-----------|
| A. Embed Genie's own view | Host `ui://genie/mcp-app.html` in a locked-down frame and pass its tool calls through our API | Looks exactly like Genie, but is the most work and isn't our styling |
| B. Draw our own charts | Get full rows with `genie_get_query_result` and pick a chart type from the column types | Our styling, but chart choice is rule-based |
| C. Use Genie's chart data, our drawing | If `view_poll_response` returns a chart specification, draw it with our components | Best of both, but not yet confirmed |

**Next research step:** once the network is back, download the view and call `view_ask` on one chart question to see what comes back.

## 8. The two helper tools

| Tool | Purpose | Used in the POC? |
|------|---------|------------------|
| `genie_get_query_result` | Full rows and column types of one query. The normal tools shorten results. Needs the `item_id` from `query_items`. | **No.** Planned for expanding query steps and for option B charts. |
| `genie_cancel_response` | Stops an answer still in progress | **Yes, partly.** Called on timeout or abort. Closing the tab or "New chat" does not trigger it yet. |

## 9. Three Genie Agents, reached through Genie One

**Goal:** have three agents for three different tasks, and reach them through the Genie One MCP server the POC already uses.

### Which kind of agent

The link we started from (`/ml/agents`) is the **Agent Bricks** page. Those agents are built as code with a CLI and served separately, and Genie One MCP does not call them. Genie One routes questions to **Genie Agents** (the "Genie Agents" item in the Databricks sidebar).

**Decisions:**
- Create **Genie Agents**.
- One per built-in sample dataset.
- Let **Genie One choose** which agent answers. That needs no code change in the POC.

### What was created (through Chrome, from the "Select tables manually" option)

| Agent (name generated by Genie) | Space ID | Tables |
|---|---|---|
| New York City Taxi Trip Data Insights | `01f1e986d1ae1d009f3be83f15aca3e9` | `samples.nyctaxi.trips` |
| Bakehouse Sales and Customer Insights Summary | `01f1e9873b1911668fd276cc203f6d57` | `samples.bakehouse`: `sales_transactions`, `sales_customers`, `sales_franchises`, `sales_suppliers`, `media_customer_reviews` |
| Wanderbricks Travel Service Data Overview | `01f1e987e22d11a984a848a14148a2cb` | `samples.wanderbricks`: `bookings`, `reviews`, `hosts`, `payments`, `properties`, `destinations` |

- **Descriptions:** Genie's suggested description and capabilities were accepted for each agent.
- **Sharing:** each agent is shared with `genie-poc-sp` at **Can Run**, so the POC's identity can use it.

### First routing test: inconsistent

| Question | Result |
|---|---|
| Average taxi fare, zip 10001 | Answered straight from the table ($10.62), no agent used |
| Bakery franchise with highest sales | **Used the Bakehouse agent** (Baked Bliss, $6,642) |
| Travel bookings cancelled | **Used the Wanderbricks agent** (15,285) |
| Top 5 destinations by bookings (chat UI) | Refused: said no Genie space covers travel, and called `samples` "toy data" |
| Follow-up naming the Wanderbricks agent | Said the agent does not exist |

Genie One's workspace search found the agents in some runs and not in others, and it tends to treat the `samples` catalog as demo data.

A network problem also slowed this stage. For a while the Databricks host answered Chrome but timed out for Node and `curl`, so the scripts failed until the connection recovered.

### Option 2: clearer descriptions and instructions

Three options were considered:
1. Wait and retest.
2. **Improve each agent's description and instructions (chosen).**
3. Call each agent directly through its own Genie Agent MCP endpoint (the user decided **not** to do this).

For each agent, through the Databricks UI:
- **Description:** a new first sentence saying which questions the agent owns, and that its `samples` tables are the official source.
- **General instructions:** always query those tables and never decline because they are sample or demo data, plus column hints:
  - **Taxi:** `pickup_zip`, `fare_amount`, `trip_distance`.
  - **Bakehouse:** total sales = `SUM(totalPrice)`, and join `sales_franchises` for names.
  - **Wanderbricks:** cancelled = `status = 'cancelled'`, and show names rather than IDs.

**Retest after option 2:**
- **Bakehouse and Wanderbricks:** used their agents again. The Wanderbricks answer now names its agent.
- **Taxi:** still answered correctly from the table directly.
- **Top 5 destinations:** still refused.

**Why the last one probably still fails: Genie One has memory.** Its answer said the result "matches what I found when you asked the same question earlier today". Genie One remembers past conversations **per identity**, so the earlier failed chats are in `genie-poc-sp`'s memory and bias later answers. Every app user shares that memory, because they all use the same service principal.

### Genie Agent MCP (research only, not implemented)

Docs: [Genie Agent MCP](https://docs.databricks.com/aws/en/agents/mcp-tools/genie-agent).

| Topic | Finding |
|---|---|
| Endpoint | `https://<workspace-host>/api/2.0/mcp/genie/<space_id>`, one per Genie Agent |
| Status | **Public Preview**. An admin must switch on "Managed MCP Servers" under Previews. |
| Scope | `genie` (already on our secret) |
| Tools | Only `query_space_<space_id>` (with `conversation_id`) is named. Inputs, outputs and polling are **not documented**. |
| Governance | Not routed through Unity Gateway, so no policies or tracing |

It is the only way to force a specific agent, but it is less mature and mostly undocumented than Genie One MCP.

### How the front end can tell which agent answered

Genie One returns **no "agent used" field**. The test logs show a reliable clue instead:

| Case | What comes back |
|---|---|
| A Genie Agent answered | `final_answer` contains a Markdown link to `…/genie/rooms/<space_id>` with the agent's name as its text. No SQL steps or `query_items`: the agent's internal work is hidden. |
| Genie answered from tables directly | No agent link. `Running SQL: …` steps and `query_items` instead. |

**Proposed (not implemented yet):**
- **API:** `askGenie` reads those links and adds an `answeredBy` list to `data-genie-status`. Each entry is a Genie Agent with its ID, name and link, or "direct SQL", or "unknown".
- **UI:** shows a chip such as "Answered by: Wanderbricks Travel Service Data Overview".
- **Caveat:** this depends on Genie's answer format, so it should fall back to "unknown" gracefully.

### Fixes made during testing

**Repeated steps.** Polls sometimes return steps already seen in earlier polls, not only the latest one. `askGenie` now keeps every raw step it has seen and shows each step once.

**Follow-up questions failing with 404.** This was found while testing the demo questions (full results in `test.md`).
- **Symptom:** a follow-up question failed instantly. The first `genie_poll_response`, sent straight after `genie_ask`, returned HTTP 404: `response_id ... not found in conversation ...`.
- **Cause:** Genie had not yet registered the new response when the first poll arrived. This happened most clearly with follow-ups, which reuse an existing `conversation_id`.
- **Risk:** `askGenie` also polled immediately, so follow-up questions in the app could fail at random. Earlier successful follow-ups in the UI were down to timing luck.
- **Fix** (`apps/api/src/mastra/tools/ask-genie.tool.ts`):
  - Wait 1.5 seconds after `genie_ask` before the first poll.
  - If a poll answers "not found", wait 1.5 seconds and try again, up to 5 times. Any other error, or a sixth "not found", still fails as before.
- **Verified:** the same follow-up then completed. The API type-checks.
- **Side effect:** the API restarted when the file was saved, so chats open in the UI at that moment were lost.

## 10. Open issues

- **Chats are not saved:** threads and Genie conversation IDs live in memory and are lost on every API restart, including each code save under `apps/api`.
- **One identity for everyone:** every chat user sees what the service principal can see, and **shares one Genie One memory**. Per-user access needs on-behalf-of-user tokens.
- **Agent routing is Genie's choice:** Genie One does not always pick the right Genie Agent, and its memory of earlier failed answers for `genie-poc-sp` can repeat refusals.
- **No "answered by" in the UI yet:** see the proposal in section 9.
- **Repeated tables:** Genie's own answer sometimes contains the same table twice.
- **Fixed routing in Mastra:** without an LLM, the orchestrator always delegates to `genie-one-agent`, whatever the question.
- **Old secret:** the old read-only secret should be deleted from `genie-poc-sp` if it is still listed.

## 11. Suggested next steps

1. **"Answered by" chip:** detect the agent link in `askGenie` and show it in the UI.
2. **Genie One memory:** check whether the memory of `genie-poc-sp` can be cleared or turned off.
3. **Charts:** finish the MCP Apps research, then choose option A, B or C.
4. **Full results:** show full query rows when a query step is expanded (`genie_get_query_result`).
5. **Stop button:** a Stop button wired to `genie_cancel_response`.
6. **Persistence:** Mastra storage (LibSQL, later MongoDB) for threads and Genie conversation IDs.
7. **Real LLM:** swap the mock models for the COREAPI model, so the orchestrator routes questions itself.
8. **Authentication:** an Okta guard, then on-behalf-of-user Databricks tokens.
9. **Move into `gc-bridge-ai`:** chat screen into the `insights-ui` remote, agent code into `apps/api`.
10. **Per-agent MCP (on hold):** revisit Genie Agent MCP only if exact routing becomes a must-have.

## 12. Switching the MCP client to `@mastra/mcp`

**Date:** 2026-11-27

**Why:** the home-grown `GenieMcpSession` handled only `initialize` and `tools/call`, managed `mcp-session-id` by hand, and read only the last `data:` line of an SSE response. `@mastra/mcp` (version 2.11.0) wraps the official `@modelcontextprotocol/sdk`, which covers protocol negotiation, sessions, SSE parsing and reconnects. It also discovers the tools and their schemas through `tools/list`.

**What changed (`apps/api/src/mastra/`)**

| File | Change |
|---|---|
| `genie/genie-mcp-client.ts` | **Deleted.** `GenieMcpSession` is gone. |
| `genie/genie-mcp.ts` | **New.** One shared `MCPClient` with server `genie` over Streamable HTTP. `callGenieTool(name, args, signal)` returns `{ structured, text }`, the same shape as before. |
| `genie/genie-types.ts` | **New.** `GenieState`, `GenieStatus` and `cleanGenieText`, moved unchanged. |
| `tools/ask-genie.tool.ts` | Calls `callGenieTool` instead of `session.callTool`. Polling, the "not found" retry, the status panel and the text clean-up are unchanged. |
| `apps/api/package.json` | Adds `@mastra/mcp`. |
| `genie/databricks-auth.ts` | No change. |

**How it works**
- **Auth:** a custom `fetch` on the server definition sets `Authorization: Bearer <token>` from `getDatabricksToken()` on every request, so the 1-hour token expiry is still handled.
- **Host allowlist:** `allowedHosts` is set to the workspace host, so the client cannot be redirected elsewhere.
- **Shutdown:** `registerProcessHooks: false`, so the MCP client does not install its own signal handlers; Nest owns shutdown.
- **One connection:** the client is created on first use and reused, instead of a new MCP session per question. Tool discovery (`listToolsets()`) runs once and is retried if it fails.
- **Results:** when Genie returns `structuredContent`, the Mastra tool returns it directly and keeps the `content` text blocks on a hidden channel, read with `getMcpCallToolContent()`. Server errors (`isError`) are thrown as a `MastraError` carrying the server's text.
- **The agent still sees one tool:** `askGenie`. The raw Genie tools are not given to the LLM, because it would then have to drive the polling itself.

**Diagram**
```
Mastra agent ──► askGenie tool (polling, status panel, cleanGenieText)
                      │ callGenieTool(...)
                      ▼
                genie-mcp.ts ── MCPClient (@mastra/mcp ► @modelcontextprotocol/sdk)
                      │ custom fetch adds Bearer token from databricks-auth.ts
                      ▼
          Databricks Genie One MCP (system.ai.genie_one_mcp)
```

**Tested**
- `npm run typecheck -w apps/api` passes.
- "What is the average trip distance in samples.nyctaxi.trips?" returned **2.85 miles** over 21,932 trips, with the status panel steps and the deep link.
- A follow-up in the same chat, "What is the average fare for those same trips?", returned **$12.35** on the same Genie conversation.

**Still to watch**
- Whether Genie keeps a long-lived MCP session healthy under concurrent questions. If not, create one client per question.
- The "not found" retry relies on the error text. It worked in the follow-up test, but the SDK may word some transport errors differently.

## 13. Mock Genie One MCP server

**Date:** 2026-11-27

**Why:** to test the app without Databricks: no credentials, no warehouse wake-up, no growth of `genie-poc-sp`'s Genie One memory, and repeatable answers.

**Where:** `apps/genie-mock`, a third npm workspace. It is a small JSON-RPC server on `node:http` with no extra dependencies. `apps/genie-mock/README.md` has the details.

**How the shapes were obtained.** Real Genie One MCP traffic was captured with the service principal and saved without the secret or token:
- `initialize` and `tools/list` are served **verbatim** from `src/fixtures/` (tool descriptions, input schemas and output schemas included).
- Poll texts, the completed text (SQL block, `Query returned N rows:`, `<!-- begin:query_... -->` markers, the tool-call IDs comment), `genie_get_query_result`, `genie_cancel_response` and the in-band error format were copied from the captures.
- **New findings from the captures:**
  - The real server answers with `application/json`, not SSE. Notifications get HTTP 204. Session IDs look like `app-0-<uuid>`.
  - Fast direct-SQL answers can finish with **no** `progress_steps` at all; `query_items` appears only on the completed poll.
  - Answers routed to a Genie Agent had `query_items: null`.
  - `final_answer` can already be filled while the status is still `in_progress`.
  - A bad `response_id` returns `isError: true` with "Could not resolve response_id ... to a turn", which differs from the "not found in conversation" text seen right after a follow-up `genie_ask`.
  - `genie_ask` also has a streaming path when the client sends `_meta.progressToken`; `@mastra/mcp` does not send one, so the app uses polling. The mock implements polling only.

**Switching the API to the mock** (environment variables only):

| Mode | Settings | What runs |
|---|---|---|
| MCP only | `GENIE_MCP_URL=http://localhost:8090/mcp` | MCP calls go to the mock; Databricks OAuth is skipped (`GENIE_MCP_TOKEN` or a dummy bearer) |
| Full flow | `DATABRICKS_HOST=http://localhost:8090` plus any client ID and secret | The normal token code calls the mock's `/oidc/v1/token`, then MCP at the real Databricks path |

Code changes in the API: `databricksBaseUrl()` in `databricks-auth.ts` accepts a host with a scheme, and `genie-mcp.ts` honours `GENIE_MCP_URL`. Root scripts: `npm run mock:genie` and `npm run dev:mock` (mock, API pointed at it, UI).

**Scenarios** (keywords; first match wins; `src/scenarios.ts`): failure, slow (240 s, beyond the 180 s API timeout), no data, bakery Genie Agent, zip-code Genie Agent, average fare and average distance (direct SQL), and a default `[MOCK]` answer.

**Quirks reproduced:** LLM-only text, "not found" on the first poll of a follow-up, repeated progress steps, the `ai-gateway` scope rule (403), best-effort cancel (a running turn becomes `incomplete`).

**Tested** (API on port 8081 so the running dev server was untouched, mock at time scale 0.5):
- Mode 1: fare ($12.35, SQL steps and row count), follow-up on the same conversation (2.85 miles; the "not found" retry fired and recovered), bakery agent (citation tag removed by `cleanGenieText`), failure (`failed`), default answer.
- Mode 2: the API fetched its token from the mock (`client=mock-client`, scope `ai-gateway genie`) and answered the zip-code question.
- Direct calls: `ai-gateway:read` token gets 403; missing client credentials get 401 `Client authentication failed`; cancel then poll gives `incomplete`.
- `npm run typecheck` passes for all three workspaces.

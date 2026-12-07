# Mock Genie One MCP server

A stand-alone server that behaves like the Databricks Genie One MCP server, for testing without Databricks.
It needs no Databricks credentials, and it keeps everything in memory.

The tool list, the `initialize` answer, the poll texts, the query result shape and the error texts were copied from real Genie One MCP responses captured on 2026-11-27.

## Run

```bash
npm run mock:genie        # mock only, on http://localhost:8090
npm run dev:mock          # mock + API (pointed at the mock) + UI
```

## Point the API at the mock

Two ways. Both are environment variables only; no code changes.

**1. MCP only (simplest).** The API skips the Databricks token request.

```bash
GENIE_MCP_URL=http://localhost:8090/mcp
```

**2. Full flow, OAuth included.** The API runs its normal token code against the mock's `/oidc/v1/token`, then calls MCP at the real Databricks path.

```bash
DATABRICKS_HOST=http://localhost:8090      # a value with a scheme is used as is
DATABRICKS_WORKSPACE_ID=1234567890123456
DATABRICKS_CLIENT_ID=mock-client           # any value, unless MOCK_GENIE_CLIENT_ID is set
DATABRICKS_CLIENT_SECRET=mock-secret       # any value, unless MOCK_GENIE_CLIENT_SECRET is set
```

Remove `GENIE_MCP_URL` (and restore `DATABRICKS_HOST`) to go back to real Databricks. Restart the API after changing `.env`.
A variable set on the command line wins over `.env`, for example `GENIE_MCP_URL=http://localhost:8090/mcp npm run dev -w apps/api`.

## Postman

Import `postman/genie-mock.postman_collection.json`. Its folders:

1. **Ask and poll:** initialize, list tools, `genie_ask`, `genie_poll_response`, `genie_get_query_result`
2. **Follow-up in the same conversation:** shows the "not found" first poll
3. **Cancel:** slow question, cancel, poll gives `incomplete`
4. **OAuth (full flow):** token, read-only scope (403), no credentials (401)
5. **Errors:** unknown `response_id`, unknown tool, no bearer token

- **Variables:** `conversation_id`, `response_id`, `item_id` and `session_id` are saved by test scripts. Change `question` to pick a scenario.
- **Collection Runner:** the poll requests repeat themselves until Genie finishes.
- **By hand:** click Send on the poll request until `status` is no longer `in_progress`.

## Endpoints

| Method and path | Purpose |
|---|---|
| `POST /oidc/v1/token` | OAuth M2M client credentials. Returns a fake token valid for 3600 s |
| `POST /ai-gateway/mcp-services/system.ai.genie_one_mcp` | MCP over Streamable HTTP, same path as Databricks |
| `POST /mcp` | The same MCP server, short path |
| `GET /one/chat/threads/:id` | Page behind the "Explore in Databricks" link |
| `GET /health` | Health check |

MCP tools: `genie_ask`, `genie_poll_response`, `genie_get_query_result`, `genie_cancel_response`.

## Scenarios

Chosen by keywords in the question; the first match wins. Edit `src/scenarios.ts` to change or add them.

| Keywords | Result | Shows |
|---|---|---|
| `fail`, `error`, `broken` | `status: failed` after 4 s | Failure handling |
| `slow`, `timeout` | Finishes after 240 s | API timeout (default 180 s) and `genie_cancel_response` |
| `travel`, `host`, `property`, `destination` | "Couldn't find any data" | A no-data answer |
| `bakery`, `bakehouse`, `franchise`, `sales` | Bakehouse Genie Agent answer, $6,642 | Agent routing, `:citation[...]` tag |
| `zip` | NYC Taxi Genie Agent answer, top zip codes | Agent routing, a table |
| `fare` | $12.35 over 21,932 trips | Direct SQL: steps, `query_items`, query result |
| `distance` | 2.85 miles | Direct SQL |
| anything else | Dummy `[MOCK]` answer that repeats the question | Direct SQL |

## Real Genie quirks it copies

- **LLM-only text:** the text channel carries `<!-- agent: ... -->` notes, a `<details>` reasoning block, a `**Status:**` line and `<!-- begin:query_... -->` markers.
- **"not found" on the first poll:** the first poll of a follow-up answers `response_id ... not found in conversation ...` with `isError: true`.
- **Repeated steps:** a poll with nothing new repeats the last progress step.
- **Scope rule:** a token whose scope lacks the full `ai-gateway` (for example `ai-gateway:read`) gets `403 Invalid scope, required scopes: ai-gateway`.
- **Errors in-band:** bad IDs return `isError: true` with `Your input couldn't be processed: ...`, as the real server does.
- **Cancel is best effort:** `genie_cancel_response` always returns `cancellation_requested`. A running turn then polls as `incomplete`; a finished turn is unchanged.

Not copied: the streaming path of `genie_ask` (when the client sends `_meta.progressToken`). The mock always uses the polling path, which is what the API uses.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `MOCK_GENIE_PORT` | `8090` | Port |
| `MOCK_GENIE_TIME_SCALE` | `1` | Multiplies all scenario times. `0.2` is five times faster |
| `MOCK_GENIE_NOT_FOUND_ON_FIRST_POLL` | `followup` | `followup`, `always` or `never` |
| `MOCK_GENIE_PUBLIC_URL` | `http://localhost:<port>` | Base URL used in links |
| `MOCK_GENIE_WORKSPACE_ID` | `1234567890123456` | The `o=` value in links |
| `MOCK_GENIE_CLIENT_ID` / `MOCK_GENIE_CLIENT_SECRET` | unset | When set, the token endpoint only accepts these |
| `MOCK_GENIE_STRICT_AUTH` | `false` | When `true`, MCP only accepts tokens issued by the mock (turns off mode 1) |

## Files

```text
src/main.ts                  HTTP server: OAuth, MCP JSON-RPC, sessions, thread page
src/genie.ts                 Conversations, turns, the four tools, text rendering
src/scenarios.ts             Keyword scenarios (edit here)
src/fixtures/initialize.json Real initialize result
src/fixtures/tools-list.json Real tools/list result, with input and output schemas
```

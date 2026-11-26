# Chat Request Architecture

This diagram shows how a chat message travels from the user through the frontend, the NestJS API, and the Mastra agent layer, and which protocol is used at each hop.

```mermaid
graph TD
    User -->|interacts| Frontend

    subgraph Frontend_Layer ["Frontend layer: browser, apps/insights-ui (React remote in apps/ui shell)"]
        Frontend["InsightsOverview + useGenieOneChat (useChat, @ai-sdk/react)"]
        Frontend --> Transport["genie-one-transport (DefaultChatTransport)"]
    end

    subgraph API_Layer ["API layer: apps/api, NestJS"]
        Transport -->|"HTTPS POST /chat<br/>Bearer Okta token, JSON body"| Controller["ChatController (POST /chat)<br/>OktaGuard, UamPermissionGuard, ValidationPipe"]
        Controller -.->|"SSE: AI SDK UI message stream<br/>(x-thread-id header)"| Transport
        Controller --> Service["ChatService<br/>chatHandler / dispatchToOrchestrator"]
    end

    subgraph Mastra_Layer ["Mastra layer: apps/api/src/mastra (same Node process)"]
        Service -->|"in-process async call<br/>returns ReadableStream"| Handler["handleChatStream (@mastra/ai-sdk)"]
        Handler --> Orchestrator["Orchestrator agent<br/>(DelegateFirstProcessor, sub-agent tools)"]
        Orchestrator -->|"in-process delegation"| SubAgent["genie-one-agent (sub-agent)"]
    end
```

Solid arrows are requests or calls. The dotted arrow is the streamed response.

## Communication by hop

### 1. User to frontend
- The user works in `apps/insights-ui`, a React remote loaded inside the `apps/ui` shell.
- `InsightsOverview` renders the UI. `useGenieOneChat` wraps `useChat` from `@ai-sdk/react`.
- `useChat` sends messages through the custom `genie-one-transport` (a `DefaultChatTransport`).

### 2. Frontend to API (network: HTTPS + SSE)

**Request**
```http
POST {apiBaseUrl}/chat
Authorization: Bearer <okta access token>
Content-Type: application/json

{ "id": "...", "messages": [ <latest message only> ], "threadId": "...", "capabilityId": "..." }
```
- The client sends only the latest message. The server keeps the earlier history for the thread.
- To reopen an existing thread, the client calls `GET /chat/threads/:id`.

**Response**
- The response comes back on the same HTTP connection as Server-Sent Events (SSE), in the AI SDK UI message stream format.
- The first response carries an `x-thread-id` header, so the client learns the thread ID for a new conversation.

### 3. Inside the API (NestJS)
- `ChatController` handles `POST /chat`. Before the handler runs:
  - `OktaGuard` validates the Okta bearer token.
  - `UamPermissionGuard` checks that the user has permission.
  - `ValidationPipe` validates the request body.
- The controller streams the result back through `filterAndCaptureStream`, which filters the stream and captures its contents (for example to save the final message).
- `ChatService.chatHandler` / `dispatchToOrchestrator` passes the request content, surface, registry filter, thread and memory settings on to Mastra.

### 4. API to Mastra (no network protocol: in-process)
- Mastra runs inside the NestJS process (`this.mastra`). There is no HTTP, gRPC or queue between them.
- `ChatService` calls:
  ```ts
  handleChatStream({ mastra: this.mastra, agentId: ORCHESTRATION_AGENT_ID, params })
  ```
  This is an ordinary async function call. It returns a `ReadableStream`, which `ChatService` wraps and the controller returns to the browser as the SSE UI message stream.

### 5. Inside Mastra
- `handleChatStream` from `@mastra/ai-sdk` connects Mastra's agent stream to the AI SDK UI stream format.
- The orchestrator agent uses `DelegateFirstProcessor` and sub-agent tools to hand work to sub-agents.
- `genie-one-agent` is looked up in the agent registry and called in-process for each request.

## Protocol summary

| Hop | Protocol | Auth | Direction |
|-----|----------|------|-----------|
| Browser to API | HTTPS `POST /chat` with a JSON body | Okta bearer token | Request |
| API to browser | SSE on the same HTTP response (AI SDK UI message stream) | n/a | Streamed response |
| API to Mastra | In-process function call, returns a `ReadableStream` | n/a | Same Node process |
| Orchestrator to sub-agent | In-process delegation through sub-agent tools | n/a | Same Node process |

## Where it lives in the codebase

`gc-bridge-ai` is an Nx monorepo (TypeScript, Jest).

```text
gc-bridge-ai/                        Nx monorepo (TypeScript, Jest)
├── apps/
│   ├── ui/                          Shell: React 18 + Vite + MUI + Redux Toolkit, :3000
│   ├── insights-ui/                 Insights remote: React + Webpack Module Federation, :4203
│   ├── api/                         Core backend: NestJS 11, :8080 (hosts Mastra)
│   ├── insights-api/                Empty infra shell, no endpoints, unused by chat
│   ├── treaty-broker-ui/            Another UI app
│   ├── treaty-broker-api/           Another API app
│   ├── fast-api/                    Python service
│   ├── python-utility/              Python helpers
│   ├── api-e2e, ui-e2e, e2e/        Cypress / e2e projects
│   └── api-perf/                    Performance tests
├── libs/shared/
│   ├── api/                         Shared API models (ICapability, constants, runtime context types)
│   ├── dataobjects/                 Shared data objects
│   ├── ui/                          Shared UI code (e.g. skeleton factory, spacing, imported by remotes)
│   └── nestjs-utils/, config/, utils/, styles/, capability-packages/
├── documentations-hansa/            Your docs (tasks/, research-insights/)
├── docs/, deployments/, deploy-config.json, IAC.json, polaris/   Deployment and platform config
└── CLAUDE.md, nx.json, package.json, tsconfig.base.json, eslint.config.mjs

apps/api/src (NestJS app, with Mastra embedded)
├── app/                             REST modules (the NestJS layer)
│   ├── chat/                        ChatController, ChatService, assistant-surface.config, request-context.builder
│   ├── capability/                  Capabilities API (access filtering)
│   ├── agent-registry/              Registry entity, seed definitions, migrations
│   ├── knowledge-base/, skill-registry/, template-registry/, request-hub/,
│   ├── artifacts/, auth/, activities/, pinned-items/ ... other modules
│   └── common/                      Guards, decorators, logger, migrations
└── mastra/                          Mastra layer (library code used by the API, not a separate service)
    ├── index.ts                     Mastra instance, registers orchestrationAgent
    ├── agents/                      orchestrator-agent.ts, agent-builders.ts, instructions
    ├── agent-factory.ts             Builds agents from registry rows (createAgentFromRegistry)
    ├── processors/                  DelegateFirstProcessor, EnsureFinalResponseProcessor
    ├── tools/                       *.tool.ts, tool-registry
    ├── workflows/                   pptx/, xlsx/ pipelines
    ├── models/                      model.ts (mmcModel, COREAPI provider)
    └── progress/, content-generation/, artifacts/, lib/ (storage), skill-factory.ts

apps/ui/src/app (shell)
├── components/layouts/dashboard/    sidebar, pinned capability items
├── routes/                          route objects, capability direct routes
└── views/screens/                   screens (capabilities, activity, apps, ...)
```

The chat flow touches these projects:

| Diagram box | Project / path | Notes |
|-------------|----------------|-------|
| Shell | `apps/ui` (React 18 + Vite + MUI + Redux Toolkit, `:3000`) | Hosts the remotes; sidebar, routes, screens |
| Frontend layer | `apps/insights-ui` (React + Webpack Module Federation, `:4203`) | `InsightsOverview`, `useGenieOneChat`, `genie-one-transport` |
| API layer | `apps/api/src/app/chat/` (NestJS 11, `:8080`) | `ChatController`, `ChatService`, `assistant-surface.config`, `request-context.builder` |
| Guards | `apps/api/src/app/common/` | `OktaGuard`, `UamPermissionGuard`, decorators, logger |
| Capability check | `apps/api/src/app/capability/` | Filters capabilities by user access (`capabilityId` in the request) |
| Mastra instance | `apps/api/src/mastra/index.ts` | Creates the Mastra instance and registers `orchestrationAgent` |
| Orchestrator | `apps/api/src/mastra/agents/orchestrator-agent.ts` | Plus `agent-builders.ts` and instructions |
| Processors | `apps/api/src/mastra/processors/` | `DelegateFirstProcessor`, `EnsureFinalResponseProcessor` |
| Sub-agent creation | `apps/api/src/mastra/agent-factory.ts` | `createAgentFromRegistry` builds agents such as `genie-one-agent` from registry rows |
| Agent registry | `apps/api/src/app/agent-registry/` | Registry entity, seed definitions, migrations (backed by Mongo) |
| Tools | `apps/api/src/mastra/tools/` | `*.tool.ts`, `tool-registry` |
| Model (LLM) | `apps/api/src/mastra/models/model.ts` | `mmcModel`, COREAPI provider |
| Storage | `apps/api/src/mastra/lib/` | Mastra storage setup (threads and messages) |
| Shared types | `libs/shared/api` | `ICapability`, constants, runtime context types |

Not part of the chat flow: `apps/insights-api` (empty shell), `treaty-broker-*`, `fast-api`, `python-utility`, and the e2e and perf projects.

> **Out of scope for now** (in the full design, but not part of this setup):
> - **MongoDB Atlas**: stores `threads`, `messages` and `agent_registry`. It connects over the Mongo wire protocol on TLS with X.509 client certificates.
> - **COREAPI / Apigee LLM**: external LLM inference over HTTPS, using an OpenAI-compatible API streamed through Apigee `CORE_API`.

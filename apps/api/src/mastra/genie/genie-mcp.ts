import { getMcpCallToolContent, getMcpCallToolMeta, MCPClient } from '@mastra/mcp';
import { databricksBaseUrl, getDatabricksToken, readDatabricksConfig } from './databricks-auth';

/**
 * Genie One MCP connection through @mastra/mcp (Streamable HTTP transport).
 * The client is created on first use and reused. Every HTTP request gets a fresh
 * M2M token from the cached provider, so token expiry is handled per request.
 *
 * GENIE_MCP_URL (optional) sends MCP calls to another server, such as apps/genie-mock,
 * and skips the Databricks token request. Its bearer token is GENIE_MCP_TOKEN, or a dummy value.
 *
 * MCP Apps: unless GENIE_MCP_APP=off, the client tells the server it can show MCP Apps views.
 * Genie One then also lists `view_ask` (model-visible) plus the app-only helpers the Genie
 * view calls itself, and serves the view as the resource `ui://genie/mcp-app.html`.
 */

export interface ToolResult<T> {
  structured: T;
  text: string;
}

/** An MCP CallToolResult, as sent to an MCP Apps view. */
export interface CallToolResultEnvelope {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

const SERVER = 'genie';
export const MCP_APP_ENABLED = (process.env.GENIE_MCP_APP ?? 'on').toLowerCase() !== 'off';
const MCP_APP_EXTENSION = 'io.modelcontextprotocol/ui';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Declares MCP Apps support on `initialize`, which makes Genie list view_ask and its view.
 * MCPClient always sends `extensions["io.modelcontextprotocol/ui"]` as `{}` and overwrites a
 * configured value; Genie only offers the view when the entry lists the MCP Apps MIME type.
 */
function withMcpAppSupport(body: BodyInit | null | undefined): BodyInit | null | undefined {
  if (typeof body !== 'string' || !body.includes('"initialize"')) return body;
  try {
    const message = JSON.parse(body);
    if (message?.method !== 'initialize') return body;
    message.params ??= {};
    message.params.capabilities ??= {};
    message.params.capabilities.extensions = {
      ...message.params.capabilities.extensions,
      [MCP_APP_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
    };
    return JSON.stringify(message);
  } catch {
    return body;
  }
}

let client: MCPClient | null = null;
let toolsPromise: Promise<Record<string, any>> | null = null;
const appOnlyTools = new Map<string, Promise<any>>();

function getClient(): MCPClient {
  if (client) return client;
  const override = process.env.GENIE_MCP_URL;
  let url: URL;
  let getToken: () => Promise<string>;
  if (override) {
    url = new URL(override);
    getToken = async () => process.env.GENIE_MCP_TOKEN || 'mock-token';
    console.warn(`[genie-mcp] GENIE_MCP_URL is set: using ${url.origin}${url.pathname} without Databricks OAuth`);
  } else {
    const config = readDatabricksConfig();
    url = new URL(`${databricksBaseUrl(config.host)}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${config.workspaceId}`);
    getToken = () => getDatabricksToken(config);
  }
  client = new MCPClient({
    id: 'genie-one',
    // Nest owns shutdown; do not let the MCP client install its own signal handlers.
    registerProcessHooks: false,
    servers: {
      [SERVER]: {
        url,
        allowedHosts: [url.host],
        // Genie One speaks the 2025 protocol (2025-06-18). Without this the client first probes
        // for the 2026 revision (server/discover); against Databricks that probe, plus the first
        // token request, exceeds its 3 s limit and the connection fails. Legacy mode goes
        // straight to `initialize`.
        protocolVersion: 'legacy',
        // The first connect includes the OAuth token request plus initialize and tools/list:
        // about 5-6 s against Databricks, above the 3 s default.
        connectTimeout: Number(process.env.GENIE_MCP_CONNECT_TIMEOUT_MS ?? 30_000),
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${await getToken()}`);
          const body = MCP_APP_ENABLED ? withMcpAppSupport(init?.body) : init?.body;
          return fetch(url, { ...init, headers, body });
        },
      },
    },
  });
  return client;
}

/** Model-visible Genie tools without the server prefix: genie_ask, genie_poll_response, view_ask, ... */
async function getGenieTools(): Promise<Record<string, any>> {
  toolsPromise ??= getClient()
    .listToolsets()
    .then((sets) => {
      const tools = (sets as Record<string, Record<string, any>>)[SERVER] ?? {};
      // MCPClient logs a failed connection and returns no toolset instead of throwing;
      // throw here so the empty result is not cached and the next call reconnects.
      if (Object.keys(tools).length === 0) throw new Error('Could not connect to the Genie MCP server (no tools listed); see the MCPClient error above.');
      return tools;
    })
    .catch((error) => {
      toolsPromise = null; // retry discovery on the next call
      throw error;
    });
  return toolsPromise;
}

/**
 * Tools the server marks app-only (`_meta.ui.visibility: ["app"]`), such as view_poll_response.
 * MCPClient keeps them out of its toolsets, as the MCP Apps spec requires for the model, so they
 * are rebuilt from a definition. Only the view relay (GenieAppController) calls these.
 */
function getAppOnlyTool(name: string): Promise<any> {
  let tool = appOnlyTools.get(name);
  if (!tool) {
    tool = getClient()
      .toolFromDefinition({
        serverName: SERVER,
        definition: {
          name,
          // The server validates arguments; keep the client side permissive.
          inputSchema: { type: 'object', additionalProperties: true },
          _meta: { ui: { visibility: ['app'] } },
          server: { name: SERVER },
        },
      })
      .catch((error) => {
        appOnlyTools.delete(name);
        throw error;
      });
    appOnlyTools.set(name, tool);
  }
  return tool;
}

/**
 * The MCP Apps view (`_meta.ui.resourceUri`) a model-visible tool renders, if any.
 * Undefined when the tool is missing, e.g. view_ask with GENIE_MCP_APP=off or on the mock server.
 */
export async function getGenieToolViewUri(name: string): Promise<string | undefined> {
  const tool = (await getGenieTools())[name];
  const uri = tool?.mcp?._meta?.ui?.resourceUri;
  return typeof uri === 'string' ? uri : undefined;
}

/**
 * Calls a Genie MCP tool and returns the full CallToolResult. Server errors (isError) throw.
 * `appOnly` reaches tools hidden from the model, for the MCP Apps view relay.
 */
export async function callGenieToolRaw(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options: { appOnly?: boolean } = {},
): Promise<CallToolResultEnvelope> {
  let tool: any;
  if (options.appOnly) {
    tool = await getAppOnlyTool(name);
  } else {
    const tools = await getGenieTools();
    tool = tools[name];
    if (!tool?.execute) throw new Error(`Genie MCP tool ${name} not found. Available: ${Object.keys(tools).join(', ')}`);
  }

  // Errors reported by the server (isError) are thrown as MastraError with the server's text.
  const output = await tool.execute(args, { abortSignal: signal });

  // With structuredContent, execute() returns it directly and keeps `content` and `_meta` on
  // hidden channels. Without it, execute() returns the full CallToolResult envelope.
  const hiddenContent = getMcpCallToolContent(output);
  if (hiddenContent === undefined && output && typeof output === 'object' && Array.isArray((output as any).content)) {
    return output as CallToolResultEnvelope;
  }
  const meta = getMcpCallToolMeta(output);
  return {
    content: (hiddenContent as CallToolResultEnvelope['content']) ?? [],
    structuredContent: (output ?? {}) as Record<string, unknown>,
    ...(meta ? { _meta: meta } : {}),
  };
}

/** Calls a Genie MCP tool and returns its structured content plus the joined text blocks. */
export async function callGenieTool<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult<T>> {
  const result = await callGenieToolRaw(name, args, signal);
  const text = result.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
  return { structured: (result.structuredContent ?? {}) as T, text };
}

/** Reads a resource from the Genie server, such as the MCP Apps view `ui://genie/mcp-app.html`. */
export async function readGenieResource(uri: string) {
  return getClient().resources.read(SERVER, uri);
}

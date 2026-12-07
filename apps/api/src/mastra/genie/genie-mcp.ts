import { getMcpCallToolContent, MCPClient } from '@mastra/mcp';
import { databricksBaseUrl, getDatabricksToken, readDatabricksConfig } from './databricks-auth';

/**
 * Genie One MCP connection through @mastra/mcp (Streamable HTTP transport).
 * The client is created on first use and reused. Every HTTP request gets a fresh
 * M2M token from the cached provider, so token expiry is handled per request.
 *
 * GENIE_MCP_URL (optional) sends MCP calls to another server, such as apps/genie-mock,
 * and skips the Databricks token request. Its bearer token is GENIE_MCP_TOKEN, or a dummy value.
 */

export interface ToolResult<T> {
  structured: T;
  text: string;
}

let client: MCPClient | null = null;
let toolsPromise: Promise<Record<string, any>> | null = null;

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
      genie: {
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
          return fetch(url, { ...init, headers });
        },
      },
    },
  });
  return client;
}

/** Genie tools without the server prefix: genie_ask, genie_poll_response, genie_cancel_response. */
async function getGenieTools(): Promise<Record<string, any>> {
  toolsPromise ??= getClient()
    .listToolsets()
    .then((sets) => {
      const tools = (sets as Record<string, Record<string, any>>).genie ?? {};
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

/** Calls a Genie MCP tool and returns its structured content plus the joined text blocks. */
export async function callGenieTool<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult<T>> {
  const tools = await getGenieTools();
  const tool = tools[name];
  if (!tool?.execute) throw new Error(`Genie MCP tool ${name} not found. Available: ${Object.keys(tools).join(', ')}`);

  // Errors reported by the server (isError) are thrown as MastraError with the server's text.
  const output = await tool.execute(args, { abortSignal: signal });

  // With structuredContent, execute() returns it directly and keeps `content` on a hidden channel.
  // Without it, execute() returns the full CallToolResult envelope.
  const envelope = output && typeof output === 'object' && Array.isArray((output as any).content) && !('conversation_id' in output)
    ? (output as { structuredContent?: T; content: Array<{ type: string; text?: string }> })
    : null;
  const structured = (envelope ? envelope.structuredContent ?? {} : output ?? {}) as T;
  const content = (envelope ? envelope.content : getMcpCallToolContent(output)) as Array<{ type: string; text?: string }> | undefined;
  const text = (content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
  return { structured, text };
}

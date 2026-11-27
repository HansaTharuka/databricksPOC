import { getMcpCallToolContent, MCPClient } from '@mastra/mcp';
import { getDatabricksToken, readDatabricksConfig } from './databricks-auth';

/**
 * Genie One MCP connection through @mastra/mcp (Streamable HTTP transport).
 * The client is created on first use and reused. Every HTTP request gets a fresh
 * M2M token from the cached provider, so token expiry is handled per request.
 */

export interface ToolResult<T> {
  structured: T;
  text: string;
}

let client: MCPClient | null = null;
let toolsPromise: Promise<Record<string, any>> | null = null;

function getClient(): MCPClient {
  if (client) return client;
  const config = readDatabricksConfig();
  client = new MCPClient({
    id: 'genie-one',
    // Nest owns shutdown; do not let the MCP client install its own signal handlers.
    registerProcessHooks: false,
    servers: {
      genie: {
        url: new URL(`https://${config.host}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${config.workspaceId}`),
        allowedHosts: [config.host],
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${await getDatabricksToken(config)}`);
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
    .then((sets) => (sets as Record<string, Record<string, any>>).genie ?? {})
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

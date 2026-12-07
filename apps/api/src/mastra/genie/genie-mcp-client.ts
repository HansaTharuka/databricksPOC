import { getDatabricksToken, readDatabricksConfig } from './databricks-auth';

/**
 * Minimal MCP client (JSON-RPC over streamable HTTP) for the Databricks Genie One MCP server.
 * A new MCP session is opened per question; tokens come from the cached M2M token provider.
 */

export type GenieStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'pending_approval' | 'unknown';

export interface GenieQueryItem {
  item_id: string;
  embed_id?: string | null;
  sql?: string | null;
}

/** Shared shape of `genie_ask` and `genie_poll_response` structured results. */
export interface GenieState {
  conversation_id: string;
  response_id: string;
  status: GenieStatus;
  final_answer?: string | null;
  deep_link?: string | null;
  progress_steps?: string[] | null;
  query_items?: GenieQueryItem[] | null;
  /** Set when status is pending_approval and the approval was answered: poll this response instead. */
  resumed_by_response_id?: string | null;
}

/** Structured result of `genie_get_query_result`. */
export interface GenieQueryResult {
  conversation_id: string;
  response_id: string;
  item_id: string;
  statement_state: string;
  ready: boolean;
  error?: string | null;
  columns?: Array<{ name: string; type_text?: string | null }>;
  /** Each row is aligned to `columns`; values are usually strings. */
  rows?: unknown[][];
  total_row_count?: number | null;
  truncated?: boolean;
  returned_row_count?: number | null;
  has_more?: boolean | null;
  next_offset?: number | null;
}

/** Structured result of `genie_cancel_response`. */
export interface GenieCancelResult {
  conversation_id: string;
  status: 'cancellation_requested';
}

export interface ToolResult<T> {
  structured: T;
  text: string;
}

const PROTOCOL_VERSION = '2025-06-18';

export class GenieMcpSession {
  private sessionId: string | null = null;
  private nextId = 1;

  private constructor(
    private readonly url: string,
    private readonly getToken: () => Promise<string>,
  ) {}

  static async open(signal?: AbortSignal): Promise<GenieMcpSession> {
    const config = readDatabricksConfig();
    const url = `https://${config.host}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${config.workspaceId}`;
    const session = new GenieMcpSession(url, () => getDatabricksToken(config));
    await session.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'gc-bridge-poc', version: '0.1.0' },
      },
      signal,
    );
    await session.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
    return session;
  }

  /** Starts a Genie response. Pass `conversationId` to continue an earlier conversation. */
  ask(question: string, conversationId?: string, signal?: AbortSignal) {
    return this.callTool<GenieState>(
      'genie_ask',
      { question, ...(conversationId ? { conversation_id: conversationId } : {}) },
      signal,
    );
  }

  /** Fetches the latest state of a response. The server waits about 3 seconds while it is in progress. */
  poll(conversationId: string, responseId: string, signal?: AbortSignal) {
    return this.callTool<GenieState>('genie_poll_response', { conversation_id: conversationId, response_id: responseId }, signal);
  }

  /** Fetches the columns and inline rows of one query Genie ran. */
  getQueryResult(
    args: { conversationId: string; responseId: string; itemId: string; limit?: number; offset?: number },
    signal?: AbortSignal,
  ) {
    return this.callTool<GenieQueryResult>(
      'genie_get_query_result',
      {
        conversation_id: args.conversationId,
        response_id: args.responseId,
        item_id: args.itemId,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
      },
      signal,
    );
  }

  /** Asks Genie to stop the turn running in this conversation (best effort). */
  cancel(conversationId: string, signal?: AbortSignal) {
    return this.callTool<GenieCancelResult>('genie_cancel_response', { conversation_id: conversationId }, signal);
  }

  async callTool<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult<T>> {
    const result = (await this.request('tools/call', { name, arguments: args }, signal)) as {
      structuredContent?: T;
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n');
    if (result.isError) throw new Error(`Genie tool ${name} failed: ${text.slice(0, 500)}`);
    return { structured: (result.structuredContent ?? {}) as T, text };
  }

  private async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const message = (await this.post({ jsonrpc: '2.0', id, method, params }, signal)) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (message?.error) throw new Error(`Genie MCP ${method} error ${message.error.code}: ${message.error.message}`);
    return message?.result;
  }

  private async post(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await fetch(this.url, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${await this.getToken()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    this.sessionId = res.headers.get('mcp-session-id') ?? this.sessionId;
    const body = await res.text();
    if (!res.ok) throw new Error(`Genie MCP HTTP ${res.status}: ${body.slice(0, 300)}`);
    if (!('id' in payload)) return null; // notification: no response body expected

    // The response is either plain JSON or an SSE stream; take the last data line.
    const dataLine = body
      .split('\n')
      .reverse()
      .find((l) => l.startsWith('data:'));
    return JSON.parse(dataLine ? dataLine.slice(5) : body);
  }
}

/**
 * Removes content meant for an LLM rather than for people: `<!-- agent: ... -->` notes,
 * embed markers, the collapsed reasoning block, citation tags and the status line.
 */
export function cleanGenieText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<details>[\s\S]*?<\/details>/g, '')
    .replace(/:citation\[[^\]]*\]/g, '')
    .replace(/^\*\*Status:\*\*.*$/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

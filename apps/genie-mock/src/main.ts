import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { GenieMock, UnknownToolError, type MockOptions } from './genie';

/**
 * Mock Databricks Genie One MCP server for local testing.
 *
 * Endpoints:
 *   POST /oidc/v1/token                                       OAuth M2M client credentials (fake tokens)
 *   POST /ai-gateway/mcp-services/system.ai.genie_one_mcp     MCP over Streamable HTTP (same path as Databricks)
 *   POST /mcp                                                 same MCP server, short path
 *   GET  /one/chat/threads/:id                                page behind the "Explore in Databricks" link
 *   GET  /health
 */

const PORT = Number(process.env.MOCK_GENIE_PORT ?? 8090);
const opts: MockOptions = {
  baseUrl: (process.env.MOCK_GENIE_PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/$/, ''),
  workspaceId: process.env.MOCK_GENIE_WORKSPACE_ID ?? '1234567890123456',
  timeScale: Number(process.env.MOCK_GENIE_TIME_SCALE ?? 1),
  notFoundOnFirstPoll: (process.env.MOCK_GENIE_NOT_FOUND_ON_FIRST_POLL as MockOptions['notFoundOnFirstPoll']) ?? 'followup',
};
/** When set, /oidc/v1/token only accepts these credentials; otherwise any client ID and secret work. */
const CLIENT_ID = process.env.MOCK_GENIE_CLIENT_ID;
const CLIENT_SECRET = process.env.MOCK_GENIE_CLIENT_SECRET;
/** When true, the MCP endpoint only accepts tokens issued by this mock. */
const STRICT_AUTH = process.env.MOCK_GENIE_STRICT_AUTH === 'true';

const MCP_PATHS = new Set(['/mcp', '/ai-gateway/mcp-services/system.ai.genie_one_mcp']);
const fixtures = join(__dirname, 'fixtures');
const INITIALIZE = JSON.parse(readFileSync(join(fixtures, 'initialize.json'), 'utf8'));
const TOOLS_LIST = JSON.parse(readFileSync(join(fixtures, 'tools-list.json'), 'utf8'));
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const genie = new GenieMock(opts);
const tokens = new Map<string, { scope: string; expiresAt: number }>();
const sessions = new Set<string>();

// ---- helpers ----

function log(...parts: unknown[]) {
  console.log(new Date().toISOString().slice(11, 19), ...parts);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  const isText = typeof body === 'string';
  res.writeHead(status, {
    ...(body === undefined ? {} : { 'Content-Type': isText ? 'text/html; charset=utf-8' : 'application/json' }),
    ...headers,
  });
  res.end(body === undefined ? undefined : isText ? body : JSON.stringify(body));
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

// ---- OAuth ----

async function handleToken(req: IncomingMessage, res: ServerResponse) {
  const auth = req.headers.authorization ?? '';
  const [id, secret] = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString().split(':') : [];
  const params = new URLSearchParams(await readBody(req));
  if (!id || !secret || (CLIENT_ID && id !== CLIENT_ID) || (CLIENT_SECRET && secret !== CLIENT_SECRET)) {
    log('token  401 bad client credentials');
    return send(res, 401, { error: 'invalid_client', error_description: 'Client authentication failed' });
  }
  if (params.get('grant_type') !== 'client_credentials') {
    return send(res, 400, { error: 'unsupported_grant_type', error_description: 'Only client_credentials is supported' });
  }
  const scope = params.get('scope') ?? 'all-apis';
  const token = `mock_${randomBytes(24).toString('hex')}`;
  tokens.set(token, { scope, expiresAt: Date.now() + 3600_000 });
  log(`token  200 client=${id} scope="${scope}"`);
  send(res, 200, { access_token: token, scope, token_type: 'Bearer', expires_in: 3600 });
}

/** Returns an error message, or null when the bearer token is acceptable. */
function checkBearer(req: IncomingMessage): { status: number; message: string } | null {
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer ') || auth.length <= 7) return { status: 401, message: 'Missing bearer token' };
  const issued = tokens.get(auth.slice(7));
  if (!issued) return STRICT_AUTH ? { status: 401, message: 'Invalid access token' } : null;
  if (issued.expiresAt < Date.now()) return { status: 401, message: 'Access token expired' };
  const scopes = issued.scope.split(/\s+/);
  // Same rule as Databricks: the full ai-gateway scope is required (ai-gateway:read is refused).
  if (!scopes.includes('ai-gateway') && !scopes.includes('all-apis')) return { status: 403, message: 'Invalid scope, required scopes: ai-gateway' };
  return null;
}

// ---- MCP ----

function handleRpc(msg: any, sessionId: string | null): { response: unknown | null; newSession?: string } {
  const { id, method, params } = msg ?? {};
  const isNotification = id === undefined;
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const newSession = `app-0-${randomUUID()}`;
      sessions.add(newSession);
      const result = { ...INITIALIZE, protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0] };
      log(`mcp    initialize protocol=${result.protocolVersion} session=${newSession}`);
      return { response: { jsonrpc: '2.0', id, result }, newSession };
    }
    case 'ping':
      return { response: { jsonrpc: '2.0', id, result: {} } };
    case 'tools/list':
      return { response: { jsonrpc: '2.0', id, result: TOOLS_LIST } };
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const result = genie.call(name, args);
        const s = result.structuredContent as Record<string, any> | undefined;
        log(`mcp    ${name} ${result.isError ? 'ERROR ' + result.content[0].text.slice(0, 120) : `status=${s?.status ?? '-'}`}${args.question ? ` q="${args.question}"` : ''}`);
        return { response: { jsonrpc: '2.0', id, result } };
      } catch (error) {
        if (error instanceof UnknownToolError) return { response: rpcError(id, -32602, error.message) };
        throw error;
      }
    }
    default:
      if (isNotification) return { response: null }; // notifications/initialized, notifications/cancelled, ...
      log(`mcp    ${method}: method not found`);
      return { response: rpcError(id, -32601, `Method not found: ${method}`) };
  }
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'GET') return send(res, 405, rpcError(null, -32000, 'Method not allowed: this server does not offer an SSE stream'), { Allow: 'POST, DELETE' });
  const authError = checkBearer(req);
  if (authError) {
    log(`mcp    ${authError.status} ${authError.message}`);
    return send(res, authError.status, { error_code: authError.status === 403 ? 'PERMISSION_DENIED' : 'UNAUTHENTICATED', message: authError.message });
  }
  const sessionId = (req.headers['mcp-session-id'] as string | undefined) ?? null;
  if (req.method === 'DELETE') {
    if (sessionId) sessions.delete(sessionId);
    return send(res, 200);
  }
  if (req.method !== 'POST') return send(res, 405, rpcError(null, -32000, 'Method not allowed'));
  if (sessionId && !sessions.has(sessionId)) return send(res, 404, rpcError(null, -32001, 'Session not found'));

  let payload: any;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, rpcError(null, -32700, 'Parse error'));
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  const responses: unknown[] = [];
  let newSession: string | undefined;
  for (const msg of messages) {
    const out = handleRpc(msg, sessionId);
    if (out.newSession) newSession = out.newSession;
    if (out.response) responses.push(out.response);
  }
  const headers: Record<string, string> = newSession ? { 'mcp-session-id': newSession } : {};
  if (!responses.length) return send(res, 204, undefined, headers); // the real server answers notifications with 204
  send(res, 200, Array.isArray(payload) ? responses : responses[0], headers);
}

// ---- "Explore in Databricks" page ----

function handleThreadPage(res: ServerResponse, conversationId: string) {
  const turns = genie.conversations.get(conversationId);
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const body = turns
    ? turns.map((t) => `<li><b>${esc(t.question)}</b><br><small>scenario: ${esc(t.scenario.name)} · response ${t.responseId}</small></li>`).join('')
    : '<li>Unknown conversation (the mock keeps conversations in memory only).</li>';
  send(res, 200, `<!doctype html><meta charset="utf-8"><title>Mock Genie thread</title><body style="font-family:system-ui;max-width:720px;margin:40px auto"><h1>Mock Genie One thread</h1><p><code>${esc(conversationId)}</code></p><ol>${body}</ol></body>`);
}

// ---- server ----

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  try {
    if (url.pathname === '/health') return send(res, 200, { status: 'ok' });
    if (url.pathname === '/oidc/v1/token' && req.method === 'POST') return await handleToken(req, res);
    if (MCP_PATHS.has(url.pathname)) return await handleMcp(req, res);
    const thread = url.pathname.match(/^\/one\/chat\/threads\/([^/]+)$/);
    if (thread && req.method === 'GET') return handleThreadPage(res, thread[1]);
    send(res, 404, { error_code: 'NOT_FOUND', message: `No route for ${req.method} ${url.pathname}` });
  } catch (error) {
    log('error', error);
    send(res, 500, rpcError(null, -32603, 'Internal error'));
  }
}).listen(PORT, () => {
  log(`Mock Genie One MCP listening on http://localhost:${PORT}`);
  log(`  MCP:   http://localhost:${PORT}/mcp  (also /ai-gateway/mcp-services/system.ai.genie_one_mcp)`);
  log(`  OAuth: http://localhost:${PORT}/oidc/v1/token`);
  log(`  time scale ${opts.timeScale}, not-found on first poll: ${opts.notFoundOnFirstPoll}`);
});

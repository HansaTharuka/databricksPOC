/**
 * Databricks OAuth M2M (service principal) token provider.
 * Tokens last 1 hour; they are cached and refreshed shortly before they expire.
 */

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

let cached: { token: string; expiresAt: number } | null = null;
let inFlight: Promise<string> | null = null;

export interface DatabricksConfig {
  host: string;
  workspaceId: string;
  clientId: string;
  clientSecret: string;
  scope: string;
}

export function readDatabricksConfig(): DatabricksConfig {
  const config = {
    host: process.env.DATABRICKS_HOST ?? '',
    workspaceId: process.env.DATABRICKS_WORKSPACE_ID ?? '',
    clientId: process.env.DATABRICKS_CLIENT_ID ?? '',
    clientSecret: process.env.DATABRICKS_CLIENT_SECRET ?? '',
    scope: process.env.DATABRICKS_OAUTH_SCOPE ?? 'ai-gateway genie',
  };
  const missing = Object.entries(config)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) throw new Error(`Databricks config missing in .env: ${missing.join(', ')}`);
  return config;
}

/**
 * Base URL for a workspace host. A bare host gets https://; a value with a scheme is used as is,
 * so DATABRICKS_HOST=http://localhost:8090 points the whole flow (token + MCP) at the mock server.
 */
export function databricksBaseUrl(host: string): string {
  return host.includes('://') ? host.replace(/\/+$/, '') : `https://${host}`;
}

async function fetchToken(config: DatabricksConfig): Promise<string> {
  const res = await fetch(`${databricksBaseUrl(config.host)}/oidc/v1/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: config.scope }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !body.access_token) {
    throw new Error(`Databricks token request failed (HTTP ${res.status}): ${body.error_description ?? 'no details'}`);
  }
  cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

export async function getDatabricksToken(config: DatabricksConfig): Promise<string> {
  if (cached && cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return cached.token;
  // Share one refresh between concurrent callers.
  inFlight ??= fetchToken(config).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

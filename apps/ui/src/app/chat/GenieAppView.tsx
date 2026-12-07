import { AppRenderer } from '@mcp-ui/client';
import { Alert, Box, Skeleton } from '@mui/material';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** Mirrors GenieViewData in apps/api/src/mastra/tools/ask-genie.tool.ts. */
export interface GenieViewData {
  toolName: string;
  resourceUri: string;
  toolInput: Record<string, unknown>;
  toolResult: { content: Array<Record<string, unknown>>; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };
}

interface ViewResource {
  html: string;
  csp?: Record<string, string[]>;
  permissions?: Record<string, unknown>;
}

// AppRenderer rebuilds its bridge to the view whenever an object or function prop changes
// identity, which drops the connection. Constant props live here; per-message ones are memoised.
const HOST_INFO = { name: 'gc-bridge-poc', version: '0.1.0' };
const HOST_CAPABILITIES = { openLinks: {}, serverTools: {}, serverResources: {}, logging: {}, message: { text: {} } };
/**
 * Tallest the view may grow. The view reports its content height (the sandbox proxy lifts the view's
 * own 700px cap), and the frame follows it up to this limit.
 */
const MAX_VIEW_HEIGHT = 8000;

const HOST_CONTEXT = {
  containerDimensions: { maxHeight: MAX_VIEW_HEIGHT, maxWidth: 1200 },
  theme: 'light' as const,
  displayMode: 'inline' as const,
  availableDisplayModes: ['inline' as const],
  platform: 'web' as const,
  locale: typeof navigator === 'undefined' ? 'en' : navigator.language,
};

/** The view HTML is the same for every question, so it is fetched once per URI. */
const resourceCache = new Map<string, Promise<ViewResource>>();

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

function loadViewResource(apiBaseUrl: string, uri: string): Promise<ViewResource> {
  const key = `${apiBaseUrl}|${uri}`;
  let promise = resourceCache.get(key);
  if (!promise) {
    promise = postJson<{ contents: Array<{ text?: string; blob?: string; _meta?: { ui?: { csp?: ViewResource['csp']; permissions?: ViewResource['permissions'] } } }> }>(
      `${apiBaseUrl}/genie/app/resources/read`,
      { uri },
    )
      .then(({ contents }) => {
        const content = contents?.[0];
        const html = content?.text ?? (content?.blob ? atob(content.blob) : undefined);
        if (!html) throw new Error(`Genie view ${uri} has no HTML`);
        return { html, csp: content?._meta?.ui?.csp, permissions: content?._meta?.ui?.permissions };
      })
      .catch((error) => {
        resourceCache.delete(key); // let the next message try again
        throw error;
      });
    resourceCache.set(key, promise);
  }
  return promise;
}

/**
 * Genie's own MCP Apps view (charts, tables, progress), shown in a sandboxed iframe.
 * Every request the view makes goes to the API (/genie/app/...), which forwards it to
 * Genie with the server-side token; the browser never sees a Databricks credential.
 */
export function GenieAppView({
  view,
  apiBaseUrl,
  onFollowUp,
  onUnavailable,
}: {
  view: GenieViewData;
  apiBaseUrl: string;
  /** Sends a message the view asks the host to post (ui/message), e.g. a suggested follow-up. */
  onFollowUp?: (text: string) => void;
  /** Called when the view cannot be loaded, so the chat can show its own answer and tables instead. */
  onUnavailable?: () => void;
}) {
  const [resource, setResource] = useState<ViewResource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState(360);

  // Streaming re-creates the message parts; key the view's inputs by content so they stay stable.
  const inputKey = JSON.stringify(view.toolInput);
  const resultKey = JSON.stringify(view.toolResult);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const toolInput = useMemo(() => view.toolInput, [inputKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const toolResult = useMemo(() => view.toolResult as any, [resultKey]);

  // Handlers read the latest values through refs so their identity never changes.
  const latest = useRef({ apiBaseUrl, onFollowUp, onUnavailable });
  latest.current = { apiBaseUrl, onFollowUp, onUnavailable };
  const onCallTool = useCallback(
    (params: { name: string; arguments?: Record<string, unknown> }) =>
      postJson<any>(`${latest.current.apiBaseUrl}/genie/app/tools/call`, { name: params.name, arguments: params.arguments ?? {} }),
    [],
  );
  const onReadResource = useCallback(
    (params: { uri: string }) => postJson<any>(`${latest.current.apiBaseUrl}/genie/app/resources/read`, { uri: params.uri }),
    [],
  );
  const onOpenLink = useCallback(async ({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
    return {};
  }, []);
  const onMessage = useCallback(async (params: unknown) => {
    const blocks = (params as { content?: Array<{ type: string; text?: string }> }).content ?? [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n').trim();
    if (text) latest.current.onFollowUp?.(text);
    return {};
  }, []);
  const onSizeChanged = useCallback(({ height: h }: { height?: number }) => {
    if (typeof h === 'number' && h > 0) setHeight(Math.min(Math.ceil(h), MAX_VIEW_HEIGHT));
  }, []);
  const onLoggingMessage = useCallback((m: unknown) => console.debug('[genie-view]', m), []);
  const onError = useCallback((e: Error) => console.error('[genie-view]', e), []);

  useEffect(() => {
    let active = true;
    loadViewResource(apiBaseUrl, view.resourceUri)
      .then((r) => active && setResource(r))
      .catch((e) => {
        if (!active) return;
        setError(String(e?.message ?? e));
        latest.current.onUnavailable?.();
      });
    return () => {
      active = false;
    };
  }, [apiBaseUrl, view.resourceUri]);

  // The sandbox page lives on the API origin, which differs from the UI origin as MCP Apps requires.
  const sandbox = useMemo(
    () => ({ url: new URL(`${apiBaseUrl}/genie/app/sandbox`), csp: resource?.csp }),
    [apiBaseUrl, resource?.csp],
  );

  if (error) {
    return (
      <Alert severity="warning" sx={{ my: 1.5 }}>
        Could not load Genie's view: {error}
      </Alert>
    );
  }
  if (!resource) return <Skeleton variant="rounded" height={160} sx={{ my: 1.5 }} />;

  return (
    <Box sx={{ my: 1.5, border: 1, borderColor: 'divider', borderRadius: 2, overflow: 'hidden', width: '100%',
        // AppFrame copies the size the view reports onto the iframe's inline style. Genie's view
        // reports width 0 (it fills its container), so the width must be forced here.
        '& iframe': { width: '100% !important', minHeight: 120, height, border: 0, display: 'block' } }}>
      <AppRenderer
        toolName={view.toolName}
        toolResourceUri={view.resourceUri}
        html={resource.html}
        sandbox={sandbox}
        toolInput={toolInput}
        toolResult={toolResult}
        hostInfo={HOST_INFO}
        hostCapabilities={HOST_CAPABILITIES}
        hostContext={HOST_CONTEXT}
        onCallTool={onCallTool as any}
        onReadResource={onReadResource as any}
        onOpenLink={onOpenLink}
        onMessage={onMessage as any}
        onSizeChanged={onSizeChanged}
        onLoggingMessage={onLoggingMessage}
        onError={onError}
      />
    </Box>
  );
}

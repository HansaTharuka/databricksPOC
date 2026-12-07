/**
 * Sandbox proxy page for MCP Apps views (the outer iframe of the double-iframe sandbox).
 *
 * Per the MCP Apps spec (2026-01-26, "Sandbox proxy"): the host and this page must be on
 * different origins. The UI runs on UI_ORIGIN and this page is served by the API, so in local
 * development they differ (:3000 and :8080). The page:
 *   1. checks it is framed by UI_ORIGIN,
 *   2. tells the host it is ready (`ui/notifications/sandbox-proxy-ready`),
 *   3. writes the view HTML from `ui/notifications/sandbox-resource-ready` into an inner iframe,
 *   4. relays every other message between host and view.
 * The view's CSP is sent as an HTTP header built from the `csp` query parameter, and the
 * inner iframe inherits it because its document is written with document.write.
 *
 * Adapted from the reference host in modelcontextprotocol/ext-apps (examples/basic-host).
 */

export interface McpUiResourceCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

/** Keeps only plain http(s) origins, optionally with a leading `*.` wildcard, so a value cannot inject directives. */
function origins(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((v): v is string => typeof v === 'string' && /^https?:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(v.replace(/\/+$/, ''))).map((v) => v.replace(/\/+$/, ''));
}

/** Parses the `csp` query parameter that @mcp-ui/client adds to the sandbox URL. */
export function parseCsp(raw: unknown): McpUiResourceCsp {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return {
      connectDomains: origins(value.connectDomains),
      resourceDomains: origins(value.resourceDomains),
      frameDomains: origins(value.frameDomains),
      baseUriDomains: origins(value.baseUriDomains),
    };
  } catch {
    return {};
  }
}

/** Builds the Content-Security-Policy header using the spec's directive mapping. */
export function buildCspHeader(csp: McpUiResourceCsp): string {
  const resources = (csp.resourceDomains ?? []).join(' ');
  const connect = (csp.connectDomains ?? []).join(' ');
  const frames = (csp.frameDomains ?? []).join(' ');
  const baseUri = (csp.baseUriDomains ?? []).join(' ');
  return [
    `default-src 'none'`,
    // 'unsafe-eval' is required: Genie's chart renderer compiles code at runtime, and without it
    // the view shows "did not generate a valid visualization". The page still runs in a sandboxed,
    // cross-origin frame with no access to the chat app.
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${resources}`,
    `style-src 'self' 'unsafe-inline' ${resources}`,
    `img-src 'self' data: blob: ${resources}`,
    `font-src 'self' data: ${resources}`,
    `media-src 'self' data: blob: ${resources}`,
    `connect-src 'self' ${connect}`,
    `worker-src 'self' blob:`,
    frames ? `frame-src ${frames}` : `frame-src 'none'`,
    baseUri ? `base-uri ${baseUri}` : `base-uri 'self'`,
    `object-src 'none'`,
  ]
    .map((d) => d.trim())
    .join('; ');
}

export function sandboxPageHtml(hostOrigin: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="light dark" />
<title>MCP App sandbox</title>
<style>
  html, body { margin: 0; height: 100%; width: 100%; background: transparent; }
  body { display: flex; flex-direction: column; }
  iframe { flex-grow: 1; border: 0; padding: 0; overflow: hidden; background: transparent; color-scheme: inherit; }
</style>
</head>
<body>
<script>
(function () {
  var HOST_ORIGIN = ${JSON.stringify(hostOrigin)};
  var OWN_ORIGIN = window.location.origin;
  if (window.self === window.top) throw new Error('This page only runs inside the chat UI.');
  if (!document.referrer || new URL(document.referrer).origin !== HOST_ORIGIN) {
    throw new Error('Embedding origin not allowed: ' + document.referrer);
  }
  if (HOST_ORIGIN === OWN_ORIGIN) throw new Error('The sandbox must be served from a different origin than the host.');

  var inner = document.createElement('iframe');
  inner.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  document.body.appendChild(inner);

  var PERMISSION_FEATURES = { camera: 'camera', microphone: 'microphone', geolocation: 'geolocation', clipboardWrite: 'clipboard-write' };
  function allowAttribute(permissions) {
    if (!permissions || typeof permissions !== 'object') return '';
    return Object.keys(permissions).filter(function (k) { return PERMISSION_FEATURES[k]; }).map(function (k) { return PERMISSION_FEATURES[k]; }).join('; ');
  }

  window.addEventListener('message', function (event) {
    if (event.source === window.parent) {
      if (event.origin !== HOST_ORIGIN) return;
      var data = event.data;
      if (data && data.method === 'ui/notifications/sandbox-resource-ready') {
        var params = data.params || {};
        if (typeof params.sandbox === 'string') inner.setAttribute('sandbox', params.sandbox);
        var allow = allowAttribute(params.permissions);
        if (allow) inner.setAttribute('allow', allow);
        if (typeof params.html === 'string') {
          var doc = inner.contentDocument || (inner.contentWindow && inner.contentWindow.document);
          if (doc) {
            doc.open(); doc.write(params.html); doc.close();
            // Genie's view caps its own <html> at max-height: 700px and scrolls inside, so it never
            // reports more than 700px. Lifting the cap lets it report its full height and the host
            // grows the frame to fit, with no nested scrollbar.
            var fit = doc.createElement('style');
            fit.textContent = 'html { max-height: none !important; height: auto !important; overflow-y: visible !important; }';
            (doc.head || doc.documentElement).appendChild(fit);
          } else { inner.srcdoc = params.html; }
        }
        return;
      }
      // Other ui/notifications/sandbox-* messages are for this proxy only (spec requirement 6).
      if (data && typeof data.method === 'string' && data.method.indexOf('ui/notifications/sandbox-') === 0) return;
      if (inner.contentWindow) inner.contentWindow.postMessage(data, '*');
    } else if (event.source === inner.contentWindow) {
      if (event.origin !== OWN_ORIGIN) return;
      window.parent.postMessage(event.data, HOST_ORIGIN);
    }
  });

  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} }, HOST_ORIGIN);
})();
</script>
</body>
</html>`;
}

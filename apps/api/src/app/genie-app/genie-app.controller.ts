import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Logger, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { callGenieToolRaw, readGenieResource, type CallToolResultEnvelope } from '../../mastra/genie/genie-mcp';
import { StubAuthGuard } from '../common/stub-auth.guard';
import { buildCspHeader, parseCsp, sandboxPageHtml } from './sandbox-page';

const UI_ORIGIN = process.env.UI_ORIGIN ?? 'http://localhost:3000';

/** Only Genie's own view resources can be read through the relay. */
const RESOURCE_PREFIX = 'ui://genie/';

/**
 * Tools the Genie view may call through the relay. view_* are the view's app-only helpers;
 * genie_get_query_result is model-visible and lets the view page through a result.
 * Nothing else is reachable, so the browser cannot start new questions through this route.
 */
const APP_ONLY_TOOLS = new Set(['view_poll_response', 'view_fetch_query_results', 'view_respond_approval']);
const MODEL_TOOLS = new Set(['genie_get_query_result']);

/**
 * Host side of the Genie MCP Apps view. The browser never talks to Databricks: the view's
 * requests come here and are forwarded with the server-side token.
 */
@Controller('genie/app')
export class GenieAppController {
  private readonly logger = new Logger(GenieAppController.name);

  /** Outer sandbox iframe. Served from the API origin, which differs from the UI origin. */
  @Get('sandbox')
  sandbox(@Query('csp') csp: string | undefined, @Res() res: Response) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // The view's CSP, plus: only the chat UI may frame this page.
    res.setHeader('Content-Security-Policy', `${buildCspHeader(parseCsp(csp))}; frame-ancestors ${UI_ORIGIN}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(sandboxPageHtml(UI_ORIGIN));
  }

  /** resources/read for the view, limited to ui://genie/ resources. */
  @Post('resources/read')
  @UseGuards(StubAuthGuard)
  @Header('Cache-Control', 'no-store')
  async readResource(@Body() body: { uri?: string }) {
    const uri = body?.uri;
    if (typeof uri !== 'string' || !uri.startsWith(RESOURCE_PREFIX)) {
      throw new ForbiddenException(`Only ${RESOURCE_PREFIX} resources can be read`);
    }
    return readGenieResource(uri);
  }

  /** tools/call for the view. Errors come back as an MCP error result, as the view expects. */
  @Post('tools/call')
  @UseGuards(StubAuthGuard)
  async callTool(@Body() body: { name?: string; arguments?: Record<string, unknown> }): Promise<CallToolResultEnvelope> {
    const name = body?.name;
    if (typeof name !== 'string') throw new BadRequestException('name is required');
    const appOnly = APP_ONLY_TOOLS.has(name);
    if (!appOnly && !MODEL_TOOLS.has(name)) throw new ForbiddenException(`The Genie view cannot call ${name}`);
    const args = body.arguments && typeof body.arguments === 'object' ? body.arguments : {};
    const signal = AbortSignal.timeout(60_000);
    for (let attempt = 0; ; attempt++) {
      try {
        return await callGenieToolRaw(name, args, signal, { appOnly });
      } catch (error) {
        // Right after a question, Genie may not have registered the response yet and answers
        // "response_id ... not found". The server-side loop retries this; do the same for the view.
        if (name === 'view_poll_response' && attempt < NOT_FOUND_RETRIES && !signal.aborted && /not found/i.test(String(error))) {
          await new Promise((r) => setTimeout(r, NOT_FOUND_RETRY_MS));
          continue;
        }
        this.logger.warn(`Genie view tool ${name} failed: ${describeError(error)}`);
        return { isError: true, content: [{ type: 'text', text: String((error as Error)?.message ?? error) }] };
      }
    }
  }
}

const NOT_FOUND_RETRIES = 5;
const NOT_FOUND_RETRY_MS = 1500;

/**
 * Error text plus its cause chain. `TypeError: fetch failed` carries the real reason
 * (ECONNRESET, a timeout, a TLS error) only in `cause`.
 */
function describeError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const e = current as { code?: string; message?: string; cause?: unknown };
    parts.push(`${String(current).slice(0, 300)}${e.code ? ` [${e.code}]` : ''}`);
    current = e.cause;
  }
  return parts.join(' <- caused by: ');
}

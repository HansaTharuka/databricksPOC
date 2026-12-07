import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { callGenieTool, callGenieToolRaw, getGenieToolViewUri, MCP_APP_ENABLED, type CallToolResultEnvelope, type ToolResult } from '../genie/genie-mcp';
import {
  cleanGenieText,
  type GenieCancelResult,
  type GenieQueryItem,
  type GenieQueryResult,
  type GenieState,
} from '../genie/genie-types';

/** Genie's conversation ID per chat thread, so follow-up questions keep their context (in memory). */
const conversationsByThread = new Map<string, string>();

export interface GenieStatusStep {
  label: string;
  /** Extra detail the UI can expand, for example the SQL that ran. */
  detail?: string;
  kind: 'info' | 'sql' | 'result';
  state: 'done' | 'active';
}

/** One query result table, fetched with `genie_get_query_result`. */
export interface GenieResultTable {
  itemId: string;
  sql: string;
  columns: Array<{ name: string; type?: string }>;
  /** Rows aligned to `columns`, values as display strings (null stays null). */
  rows: Array<Array<string | null>>;
  /** Row count Genie reports for the result, when known. */
  totalRowCount?: number;
  /** True when Genie trimmed the result or we showed fewer rows than it holds. */
  truncated: boolean;
  /** Set when the query produced no rows (FAILED, CANCELED, CLOSED) or the fetch failed. */
  error?: string;
}

export type GenieUiStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'pending_approval' | 'cancelled';

/** Shape of the `data-genie-status` part streamed to the UI. */
export interface GenieStatusData {
  title: string;
  status: GenieUiStatus;
  steps: GenieStatusStep[];
  queries: Array<{ itemId: string; sql: string }>;
  results: GenieResultTable[];
  deepLink?: string;
  elapsedMs: number;
  /**
   * True when Genie's own view will replace this panel once the answer is ready. The UI then shows
   * only progress here, not result tables, so nothing appears that the view would take away again.
   */
  viewPending?: boolean;
}

/**
 * Shape of the `data-genie-view` part: everything the UI needs to show Genie's own MCP Apps
 * view for this question (the view then polls Genie itself through /genie/app).
 */
export interface GenieViewData {
  toolName: string;
  resourceUri: string;
  toolInput: Record<string, unknown>;
  toolResult: CallToolResultEnvelope;
}

/** Turns a raw Genie progress step into a short label plus optional detail. */
function toStep(raw: string): Omit<GenieStatusStep, 'state'> {
  const text = raw.replace(/<!--[\s\S]*?--\s*>/g, '').replace(/\s+/g, ' ').trim();
  const sql = text.match(/^Running SQL:\s*(.*)$/i);
  if (sql) return { label: 'Executed SQL query', detail: sql[1], kind: 'sql' };
  if (/^Query result:/i.test(text)) {
    const rows = text.match(/Query returned (\d+) rows?/i);
    return { label: rows ? `Query returned ${rows[1]} row${rows[1] === '1' ? '' : 's'}` : 'Query finished', kind: 'result' };
  }
  return { label: text, kind: 'info' };
}

const TITLES: Record<GenieUiStatus, string> = {
  in_progress: 'Analyzing the data',
  completed: 'Analyzed the data',
  incomplete: 'Genie stopped before finishing',
  failed: 'Genie could not finish',
  pending_approval: 'Genie is waiting for approval',
  cancelled: 'Cancelled',
};

/** Genie polls wait about 3 s on the server; only pause when a poll came back faster than this. */
const MIN_POLL_GAP_MS = 1000;
const RESULT_ROW_LIMIT = Number(process.env.GENIE_RESULT_ROW_LIMIT ?? 100);
const TERMINAL_STATEMENT_STATES = new Set(['FAILED', 'CANCELED', 'CLOSED']);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Removes GFM table blocks (runs of lines that start with `|`). */
function removeMarkdownTables(text: string): string {
  return text
    .replace(/(^\|.*\|[ \t]*(\r?\n|$))+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function displayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** One entry of `items_json` in a view_poll_response result: Genie's own activity log. */
interface GenieViewItem {
  id?: string;
  type?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  metadata?: { ui_type?: string; name?: string };
}

/** The parts of a view_poll_response result this tool reads. */
interface GenieViewPoll {
  status?: GenieState['status'];
  deep_link?: string | null;
  resumed_by_response_id?: string | null;
  items: GenieViewItem[];
}

/** view_poll_response returns its state as JSON text, with each item possibly JSON-encoded again. */
function parseViewPoll(result: CallToolResultEnvelope): GenieViewPoll {
  const text = result.content.find((c) => c.type === 'text')?.text;
  const raw = (result.structuredContent ?? (text ? JSON.parse(text) : {})) as Record<string, unknown>;
  let items = raw.items_json as unknown;
  if (typeof items === 'string') items = JSON.parse(items);
  const list = (Array.isArray(items) ? items : []).map((i) => (typeof i === 'string' ? JSON.parse(i) : i)) as GenieViewItem[];
  return {
    status: raw.status as GenieViewPoll['status'],
    deep_link: raw.deep_link as string | null | undefined,
    resumed_by_response_id: raw.resumed_by_response_id as string | null | undefined,
    items: list,
  };
}

/** First sentence of a thought, so a long one still fits on one line; the rest goes in the detail. */
function shortLabel(text: string, max = 120): { label: string; detail?: string } {
  const clean = text.replace(/\s+/g, ' ').trim();
  const sentence = clean.match(/^.+?[.!?](\s|$)/)?.[0].trim() ?? clean;
  const label = sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
  return label === clean ? { label } : { label, detail: clean };
}

/** Turns one of Genie's activity items into a progress step, or undefined for items not worth showing. */
function viewItemStep(item: GenieViewItem): Omit<GenieStatusStep, 'state'> | undefined {
  const uiType = item.metadata?.ui_type;
  if (item.type === 'message') {
    if (uiType === 'FINAL_RESPONSE') return { label: 'Writing the answer', kind: 'info' };
    const text = (item.content ?? []).filter((c) => c.type === 'output_text').map((c) => c.text ?? '').join(' ').trim();
    return text ? { ...shortLabel(text), kind: 'info' } : undefined;
  }
  if (item.type !== 'function_call') return undefined; // outputs only repeat their call
  switch (uiType) {
    case 'TOOL_UI_TYPE_EPISODIC_MEMORY':
      return { label: 'Checking earlier conversations', kind: 'info' };
    case 'GET_ASSET':
      return { label: `Reading ${item.metadata?.name ?? 'a data asset'}`, kind: 'info' };
    case 'ASK_GENIE_SPACE': {
      let question: string | undefined;
      try {
        question = JSON.parse(item.arguments ?? '{}').question;
      } catch {
        /* arguments are optional detail */
      }
      return { label: 'Asking a Genie space', detail: question, kind: 'sql' };
    }
    default:
      return item.name ? { label: `Running ${item.name.replace(/_/g, ' ')}`, kind: 'info' } : undefined;
  }
}

export const askGenieTool = createTool({
  id: 'askGenie',
  description: 'Ask Databricks Genie a natural-language question about workspace data and wait for the answer.',
  inputSchema: z.object({
    question: z.string().describe('The question to ask Genie'),
  }),
  execute: async ({ question }, context) => {
    const { writer, abortSignal: toolSignal, requestContext } = context;
    const threadId = requestContext?.get('threadId') as string | undefined;
    // The request's own signal travels in the request context, so a closed browser tab
    // stops Genie even if the sub-agent does not forward the tool abort signal.
    const requestSignal = requestContext?.get('abortSignal') as AbortSignal | undefined;
    const signals = [toolSignal, requestSignal].filter((s): s is AbortSignal => Boolean(s));
    const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;

    const timeoutMs = Number(process.env.GENIE_POLL_TIMEOUT_MS ?? 180000);
    const started = Date.now();
    const statusId = `genie-${started}`;

    // view_ask asks the same Genie as genie_ask and also gives the UI Genie's own view (charts).
    // It only exists when the server offers MCP Apps; otherwise fall back to genie_ask.
    const viewUri = MCP_APP_ENABLED ? await getGenieToolViewUri('view_ask').catch(() => undefined) : undefined;

    const steps: GenieStatusStep[] = [];
    const queries = new Map<string, GenieQueryItem>();
    const results = new Map<string, GenieResultTable>();
    const seenSteps = new Set<string>();
    let deepLink: string | undefined;

    const emit = async (status: GenieUiStatus) => {
      const data: GenieStatusData = {
        title: TITLES[status],
        status,
        steps: steps.map((s, i) => ({
          ...s,
          state: status === 'in_progress' && i === steps.length - 1 ? 'active' : 'done',
        })),
        queries: [...queries.values()].map((q) => ({ itemId: q.item_id, sql: q.sql ?? '' })),
        // Keep tables in the order Genie ran the queries.
        results: [...queries.keys()].map((id) => results.get(id)).filter((r): r is GenieResultTable => Boolean(r)),
        deepLink,
        elapsedMs: Date.now() - started,
        viewPending: Boolean(viewUri),
      };
      // Same id on every write, so the UI replaces the panel instead of adding a new one.
      // Writing can fail once the browser has gone away; that must not hide the real outcome.
      await writer?.custom({ type: 'data-genie-status', id: statusId, data } as any).catch(() => undefined);
    };

    steps.push({ label: 'Sending your question to Genie', kind: 'info', state: 'active' });
    await emit('in_progress');

    const previousConversation = threadId ? conversationsByThread.get(threadId) : undefined;
    const askArgs = { question, ...(previousConversation ? { conversation_id: previousConversation } : {}) };
    const askTool = viewUri ? 'view_ask' : 'genie_ask';
    const askResult = await callGenieToolRaw(askTool, askArgs, abortSignal);
    const ask: ToolResult<GenieState> = {
      structured: (askResult.structuredContent ?? {}) as unknown as GenieState,
      text: askResult.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'),
    };
    /**
     * Sends Genie's view to the UI. It is sent only once this tool has finished polling, with the
     * final result, so the view has nothing left to poll: before, the view and this loop polled
     * Genie at the same time, which doubled the load and slowed both down.
     */
    const emitView = async (toolResult: CallToolResultEnvelope) => {
      if (!viewUri) return;
      const view: GenieViewData = { toolName: askTool, resourceUri: viewUri, toolInput: askArgs, toolResult };
      await writer?.custom({ type: 'data-genie-view', id: `genie-view-${started}`, data: view } as any).catch(() => undefined);
    };
    /** The final result in the view's own shape (view_poll_response); falls back to the view_ask result. */
    let lastViewResult: CallToolResultEnvelope | undefined;
    const finalViewResult = async (): Promise<CallToolResultEnvelope> => {
      if (lastViewResult) return lastViewResult;
      try {
        return await callGenieToolRaw(
          'view_poll_response',
          { conversation_id: state.conversation_id, response_id: state.response_id },
          abortSignal,
          { appOnly: true },
        );
      } catch (error) {
        console.warn(`[askGenie] final view_poll_response failed, the view will poll itself: ${String(error).slice(0, 200)}`);
        return askResult;
      }
    };
    let state: GenieState = ask.structured;
    if (threadId) conversationsByThread.set(threadId, state.conversation_id);
    deepLink = state.deep_link ?? undefined;

    /**
     * Loads the rows of every query that has no settled result yet. A query's result can be
     * fetched as soon as it is listed, even while Genie is still working; a statement that is
     * still RUNNING or PENDING is retried on the next round.
     */
    const loadResults = async (final: boolean) => {
      for (const [itemId, item] of queries) {
        if (results.has(itemId)) continue;
        try {
          const { structured: r } = await callGenieTool<GenieQueryResult>(
            'genie_get_query_result',
            { conversation_id: state.conversation_id, response_id: state.response_id, item_id: itemId, limit: RESULT_ROW_LIMIT },
            abortSignal,
          );
          const settled = r.ready || TERMINAL_STATEMENT_STATES.has(r.statement_state);
          if (!settled && !final) continue;
          const rows = (r.rows ?? []).map((row) => row.map(displayValue));
          const total = r.total_row_count ?? undefined;
          results.set(itemId, {
            itemId,
            sql: item.sql ?? '',
            columns: (r.columns ?? []).map((c) => ({ name: c.name, type: c.type_text ?? undefined })),
            rows,
            totalRowCount: total,
            truncated: Boolean(r.truncated) || Boolean(r.has_more) || (total !== undefined && total > rows.length),
            error: r.ready ? undefined : (r.error ?? `Query ${r.statement_state.toLowerCase()}`),
          });
        } catch (error) {
          if (abortSignal?.aborted) throw error;
          // A failed table must not fail the whole answer; show why instead.
          if (final) results.set(itemId, { itemId, sql: item.sql ?? '', columns: [], rows: [], truncated: false, error: String(error) });
        }
      }
    };

    /** Asks Genie to stop the turn. Uses its own timeout because the request signal may already be aborted. */
    const cancelGenie = () =>
      callGenieTool<GenieCancelResult>('genie_cancel_response', { conversation_id: state.conversation_id }, AbortSignal.timeout(10_000))
        .then(() => console.log(`[askGenie] cancel requested for Genie conversation ${state.conversation_id}`))
        .catch((error) => console.warn(`[askGenie] cancel failed: ${String(error).slice(0, 200)}`));

    const stop = async (status: 'cancelled' | 'failed', label: string, answer: string) => {
      await cancelGenie();
      steps.push({ label, kind: 'info', state: 'done' });
      await emit(status);
      return { answer, status, deepLink };
    };

    const pollGenie = () =>
      callGenieTool<GenieState>('genie_poll_response', { conversation_id: state.conversation_id, response_id: state.response_id }, abortSignal);

    /**
     * Polls with view_poll_response, the view's own poll. genie_poll_response reports no progress
     * steps until Genie runs its first query (often 20 s or more); this one lists Genie's activity
     * as it happens: memory lookups, tables read, its reasoning and Genie space calls. It also
     * answers at once instead of waiting about 3 s. Once the turn ends (or needs approval),
     * genie_poll_response is called once for the final answer and the query items.
     */
    const seenViewItems = new Set<string>();
    const pollWithView = async (): Promise<ToolResult<GenieState>> => {
      const result = await callGenieToolRaw(
        'view_poll_response',
        { conversation_id: state.conversation_id, response_id: state.response_id },
        abortSignal,
        { appOnly: true },
      );
      const view = parseViewPoll(result);
      view.items.forEach((item, i) => {
        const key = item.id ?? `${i}`;
        if (seenViewItems.has(key)) return;
        seenViewItems.add(key);
        const step = viewItemStep(item);
        if (step && step.label !== steps.at(-1)?.label) steps.push({ ...step, state: 'done' });
      });
      const status = view.status ?? 'unknown';
      if (status === 'in_progress' || status === 'unknown') {
        const structured = { ...state, status, deep_link: view.deep_link ?? state.deep_link } as GenieState;
        return { structured, text: finalText };
      }
      if (status !== 'pending_approval') lastViewResult = result;
      const final = await pollGenie();
      // Genie's progress steps were already shown from the view's items; do not add them again.
      return { ...final, structured: { ...final.structured, progress_steps: null } };
    };

    let finalText = ask.text;
    try {
      let notFoundRetries = 0;
      // Give Genie a moment to register the new response before the first poll.
      await sleep(1500);
      while (state.status === 'in_progress' || state.status === 'unknown' || state.status === 'pending_approval') {
        if (abortSignal?.aborted) return await stop('cancelled', 'Cancelled', 'The question was cancelled.');
        if (Date.now() - started > timeoutMs) {
          return await stop('failed', 'Timed out waiting for Genie', 'Genie did not finish in time. Please try again.');
        }

        const pollStarted = Date.now();
        let poll: ToolResult<GenieState>;
        try {
          poll = viewUri ? await pollWithView() : await pollGenie();
        } catch (error) {
          // Right after genie_ask (especially a follow-up), Genie may not have registered the
          // response yet and answers "response_id ... not found". Wait and poll again.
          if (!abortSignal?.aborted && /not found/i.test(String(error)) && notFoundRetries < 5) {
            notFoundRetries++;
            await sleep(1500);
            continue;
          }
          throw error;
        }
        state = { ...state, ...poll.structured };
        finalText = poll.text;

        for (const raw of poll.structured.progress_steps ?? []) {
          // Polls can return steps already seen in earlier polls; keep each raw step once.
          if (seenSteps.has(raw)) continue;
          seenSteps.add(raw);
          steps.push({ ...toStep(raw), state: 'done' });
        }
        for (const q of poll.structured.query_items ?? []) queries.set(q.item_id, q);
        deepLink = poll.structured.deep_link ?? deepLink;

        if (state.status === 'pending_approval') {
          if (state.resumed_by_response_id && state.resumed_by_response_id !== state.response_id) {
            // The approval was answered: the turn continues as a new response.
            state = { ...state, response_id: state.resumed_by_response_id, status: 'in_progress', resumed_by_response_id: null };
            continue;
          }
          // Approvals happen in the Databricks UI; this chat cannot answer them. Genie's view can,
          // so hand it the turn and let it poll from here.
          await emitView(askResult);
          steps.push({ label: 'Genie needs your approval in Databricks to continue', kind: 'info', state: 'done' });
          await emit('pending_approval');
          const link = deepLink ? `\n\n[Approve in Databricks](${deepLink})` : '';
          return { answer: `Genie is waiting for approval before it can continue.${link}`, status: 'pending_approval', deepLink };
        }

        if (state.status === 'in_progress' && queries.size > results.size) await loadResults(false);
        await emit(state.status === 'in_progress' || state.status === 'unknown' ? 'in_progress' : state.status);

        if (state.status === 'in_progress' || state.status === 'unknown') {
          const elapsed = Date.now() - pollStarted;
          if (elapsed < MIN_POLL_GAP_MS) await sleep(MIN_POLL_GAP_MS - elapsed);
        }
      }

      await loadResults(true);
    } catch (error) {
      if (abortSignal?.aborted) return await stop('cancelled', 'Cancelled', 'The question was cancelled.');
      // Leave no Genie turn running behind a failed request.
      return await stop('failed', `Genie error: ${String(error).slice(0, 200)}`, 'Genie ran into an error. Please try again.');
    }

    const status = state.status as 'completed' | 'incomplete' | 'failed';
    if (viewUri) await emitView(await finalViewResult());
    await emit(status);

    // Prefer Genie's own answer (the SQL and result tables are shown in the UI); fall back to the full text.
    let core = cleanGenieText(state.final_answer ?? '') || cleanGenieText(finalText) || 'Genie returned no answer.';
    // The UI renders every result as a real table, so drop Genie's markdown copy of the same rows.
    const allTablesShown = results.size > 0 && [...results.values()].every((r) => !r.error);
    if (allTablesShown) core = removeMarkdownTables(core) || core;
    const answer = deepLink ? `${core}\n\n[Explore in Databricks](${deepLink})` : core;
    return { answer, status, deepLink };
  },
});

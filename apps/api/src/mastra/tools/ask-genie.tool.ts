import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { cleanGenieText, GenieMcpSession, type GenieState } from '../genie/genie-mcp-client';

/** Genie's conversation ID per chat thread, so follow-up questions keep their context (in memory). */
const conversationsByThread = new Map<string, string>();

export interface GenieStatusStep {
  label: string;
  /** Extra detail the UI can expand, for example the SQL that ran. */
  detail?: string;
  kind: 'info' | 'sql' | 'result';
  state: 'done' | 'active';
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

/** Shape of the `data-genie-status` part streamed to the UI. */
export interface GenieStatusData {
  title: string;
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed';
  steps: GenieStatusStep[];
  queries: Array<{ itemId: string; sql: string }>;
  deepLink?: string;
  elapsedMs: number;
}

const POLL_INTERVAL_MS = 1000;

export const askGenieTool = createTool({
  id: 'askGenie',
  description: 'Ask Databricks Genie a natural-language question about workspace data and wait for the answer.',
  inputSchema: z.object({
    question: z.string().describe('The question to ask Genie'),
  }),
  execute: async ({ question }, context) => {
    const { writer, abortSignal, requestContext } = context;
    const threadId = requestContext?.get('threadId') as string | undefined;
    const timeoutMs = Number(process.env.GENIE_POLL_TIMEOUT_MS ?? 180000);
    const started = Date.now();
    const statusId = `genie-${started}`;

    const steps: GenieStatusStep[] = [];
    const queries = new Map<string, string>();
    const seenSteps = new Set<string>();
    let deepLink: string | undefined;

    const emit = async (status: GenieStatusData['status']) => {
      const data: GenieStatusData = {
        title: status === 'in_progress' ? 'Analyzing the data' : status === 'completed' ? 'Analyzed the data' : 'Genie could not finish',
        status,
        steps: steps.map((s, i) => ({
          ...s,
          state: status === 'in_progress' && i === steps.length - 1 ? 'active' : 'done',
        })),
        queries: [...queries].map(([itemId, sql]) => ({ itemId, sql })),
        deepLink,
        elapsedMs: Date.now() - started,
      };
      // Same id on every write, so the UI replaces the panel instead of adding a new one.
      await writer?.custom({ type: 'data-genie-status', id: statusId, data } as any);
    };

    steps.push({ label: 'Sending your question to Genie', kind: 'info', state: 'active' });
    await emit('in_progress');

    const session = await GenieMcpSession.open();
    const previousConversation = threadId ? conversationsByThread.get(threadId) : undefined;
    const ask = await session.callTool<GenieState>(
      'genie_ask',
      { question, ...(previousConversation ? { conversation_id: previousConversation } : {}) },
      abortSignal,
    );
    let state = ask.structured;
    if (threadId) conversationsByThread.set(threadId, state.conversation_id);

    let finalText = ask.text;
    let notFoundRetries = 0;
    // Give Genie a moment to register the new response before the first poll.
    await new Promise((r) => setTimeout(r, 1500));
    while (state.status === 'in_progress') {
      if (abortSignal?.aborted || Date.now() - started > timeoutMs) {
        await session.callTool('genie_cancel_response', { conversation_id: state.conversation_id }).catch(() => undefined);
        steps.push({ label: abortSignal?.aborted ? 'Cancelled' : 'Timed out waiting for Genie', kind: 'info', state: 'done' });
        await emit('failed');
        return { answer: 'Genie did not finish in time. Please try again.', status: 'failed' as const };
      }

      let poll: Awaited<ReturnType<typeof session.callTool<GenieState>>>;
      try {
        poll = await session.callTool<GenieState>(
          'genie_poll_response',
          { conversation_id: state.conversation_id, response_id: state.response_id },
          abortSignal,
        );
      } catch (error) {
        // Right after genie_ask (especially a follow-up), Genie may not have registered the
        // response yet and answers "response_id ... not found". Wait and poll again.
        if (/not found/i.test(String(error)) && notFoundRetries < 5) {
          notFoundRetries++;
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw error;
      }
      state = { ...state, ...poll.structured };
      finalText = poll.text;

      // Each poll returns only the steps that are new since the previous poll.
      for (const raw of poll.structured.progress_steps ?? []) {
        // Polls can return steps already seen in earlier polls; keep each raw step once.
        if (seenSteps.has(raw)) continue;
        seenSteps.add(raw);
        steps.push({ ...toStep(raw), state: 'done' });
      }
      for (const q of poll.structured.query_items ?? []) queries.set(q.item_id, q.sql ?? '');
      deepLink = poll.structured.deep_link ?? deepLink;
      await emit(state.status);

      if (state.status === 'in_progress') await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }

    // Prefer Genie's own answer (the SQL is already shown in the status panel); fall back to the full text.
    const core = cleanGenieText(state.final_answer ?? '') || cleanGenieText(finalText) || 'Genie returned no answer.';
    const answer = deepLink ? `${core}

[Explore in Databricks](${deepLink})` : core;
    return { answer, status: state.status, deepLink };
  },
});

import { randomBytes } from 'node:crypto';
import { pickScenario, type Scenario } from './scenarios';

/**
 * In-memory Genie One engine: conversations, turns and the four Genie tools.
 * Payload shapes and text formats copy real Genie One MCP responses captured on 2026-11-27.
 */

export interface MockOptions {
  baseUrl: string;
  workspaceId: string;
  timeScale: number;
  /** When the first poll of a turn answers "not found": 'followup' (default), 'always' or 'never'. */
  notFoundOnFirstPoll: 'followup' | 'always' | 'never';
}

interface Turn {
  conversationId: string;
  responseId: string;
  question: string;
  scenario: Scenario;
  isFollowUp: boolean;
  startedAt: number;
  cancelledAt?: number;
  stepsDelivered: number;
  polls: number;
  itemId?: string;
  embedId: string;
}

export interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

const NARRATION =
  'Briefly share what Genie is doing with the user — one short sentence using the specific table, query, or result detail from the most recent progress step, then call `genie_poll_response` again to continue.';

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

export class GenieMock {
  readonly conversations = new Map<string, Turn[]>();
  private readonly turns = new Map<string, Turn>();

  constructor(private readonly opts: MockOptions) {}

  call(name: string, args: Record<string, any>): ToolCallResult {
    switch (name) {
      case 'genie_ask':
        return this.ask(args);
      case 'genie_poll_response':
        return this.poll(args);
      case 'genie_get_query_result':
        return this.queryResult(args);
      case 'genie_cancel_response':
        return this.cancel(args);
      default:
        throw new UnknownToolError(name);
    }
  }

  // ---- tools ----

  private ask(args: Record<string, any>): ToolCallResult {
    const question = String(args.question ?? '').trim();
    if (!question) return inputError('`question` is required.');
    const existing = args.conversation_id ? String(args.conversation_id) : undefined;
    const conversationId = existing ?? hex(16);
    const scenario = pickScenario(question);
    const turn: Turn = {
      conversationId,
      responseId: hex(16),
      question,
      scenario,
      isFollowUp: Boolean(existing && this.conversations.get(existing)?.length),
      startedAt: Date.now(),
      stepsDelivered: 0,
      polls: 0,
      itemId: scenario.query ? `pub_toolu_mock_${hex(12)}_output` : undefined,
      embedId: `query_${hex(3)}`,
    };
    this.turns.set(turn.responseId, turn);
    this.conversations.set(conversationId, [...(this.conversations.get(conversationId) ?? []), turn]);

    const structured = { response_id: turn.responseId, conversation_id: conversationId, status: 'in_progress' };
    return ok(JSON.stringify(structured), structured);
  }

  private poll(args: Record<string, any>): ToolCallResult {
    const turn = this.turns.get(String(args.response_id ?? ''));
    if (!turn || turn.conversationId !== String(args.conversation_id ?? '')) {
      return inputError(
        `polling Genie response failed with HTTP 404: Could not resolve response_id ${args.response_id} to a turn. Check the conversation/response IDs and question wording, then try again.`,
      );
    }
    turn.polls++;

    // Quirk: right after genie_ask (mostly follow-ups) the real server may not know the response yet.
    const mode = this.opts.notFoundOnFirstPoll;
    if (turn.polls === 1 && (mode === 'always' || (mode === 'followup' && turn.isFollowUp))) {
      return inputError(
        `polling Genie response failed with HTTP 404: response_id ${turn.responseId} not found in conversation ${turn.conversationId}. Check the conversation/response IDs and question wording, then try again.`,
      );
    }

    const status = this.statusOf(turn);
    const deepLink = this.deepLink(turn.conversationId);
    const reached = this.reachedSteps(turn);

    if (status === 'in_progress') {
      const fresh = reached.slice(turn.stepsDelivered);
      turn.stepsDelivered = reached.length;
      // Quirk: with nothing new, the real server repeats the last step instead of returning none.
      const steps = fresh.length ? fresh : reached.length ? [reached[reached.length - 1]] : null;
      const structured = {
        response_id: turn.responseId,
        conversation_id: turn.conversationId,
        status,
        deep_link: deepLink,
        final_answer: null,
        progress_steps: steps,
        narration_instruction: steps ? NARRATION : null,
        query_items: null,
      };
      return ok(this.renderInProgress(steps, reached, deepLink), structured);
    }

    const finalAnswer = status === 'incomplete' ? null : turn.scenario.answer(this.context(turn));
    const queryItems = status === 'completed' && turn.scenario.query && turn.itemId ? [{ item_id: turn.itemId, sql: turn.scenario.query.sql }] : null;
    const structured = {
      response_id: turn.responseId,
      conversation_id: turn.conversationId,
      status,
      deep_link: deepLink,
      final_answer: finalAnswer,
      progress_steps: null,
      narration_instruction: null,
      query_items: queryItems,
    };
    return ok(this.renderFinished(turn, status, finalAnswer, reached, deepLink), structured);
  }

  private queryResult(args: Record<string, any>): ToolCallResult {
    const turn = this.turns.get(String(args.response_id ?? ''));
    if (!turn || turn.conversationId !== String(args.conversation_id ?? '')) {
      return inputError(`fetching query result failed with HTTP 404: Could not resolve response_id ${args.response_id} to a turn.`);
    }
    if (!turn.itemId || String(args.item_id) !== turn.itemId || !turn.scenario.query) {
      return inputError(`fetching query result failed with HTTP 404: Could not resolve item_id ${args.item_id} in response ${turn.responseId}. Use an item_id from query_items (looks like pub_..._output).`);
    }
    const done = this.statusOf(turn) === 'completed';
    const q = turn.scenario.query;
    const structured = {
      conversation_id: turn.conversationId,
      response_id: turn.responseId,
      item_id: turn.itemId,
      statement_state: done ? 'SUCCEEDED' : 'RUNNING',
      ready: done,
      columns: done ? q.columns : null,
      rows: done ? q.rows : null,
      total_row_count: done ? q.rows.length : null,
      truncated: false,
    };
    return ok(JSON.stringify(structured), structured);
  }

  private cancel(args: Record<string, any>): ToolCallResult {
    const conversationId = String(args.conversation_id ?? '');
    const turns = this.conversations.get(conversationId);
    if (!turns) return inputError(`cancelling Genie response failed with HTTP 404: Could not resolve conversation_id ${conversationId}.`);
    const last = turns[turns.length - 1];
    // Best effort, like the real server: a finished turn is not changed.
    if (this.statusOf(last) === 'in_progress') last.cancelledAt = Date.now();
    const structured = { conversation_id: conversationId, status: 'cancellation_requested' };
    return ok(
      `Cancellation requested for conversation \`${conversationId}\`. Genie will stop the in-flight response shortly if one was still running. This is best-effort — if the turn had already finished, nothing changes.\n\nTo ask a follow-up, call \`genie_ask\` again with this same \`conversation_id\` to continue the conversation.`,
      structured,
    );
  }

  // ---- state ----

  private statusOf(turn: Turn): 'in_progress' | 'completed' | 'failed' | 'incomplete' {
    if (turn.cancelledAt) return 'incomplete';
    const elapsed = Date.now() - turn.startedAt;
    return elapsed >= turn.scenario.durationMs * this.opts.timeScale ? turn.scenario.status : 'in_progress';
  }

  private reachedSteps(turn: Turn): string[] {
    const until = (turn.cancelledAt ?? Date.now()) - turn.startedAt;
    return turn.scenario.steps.filter((s) => s.atMs * this.opts.timeScale <= until).map((s) => s.text);
  }

  private context(turn: Turn) {
    return { question: turn.question, baseUrl: this.opts.baseUrl, workspaceId: this.opts.workspaceId, isFollowUp: turn.isFollowUp };
  }

  deepLink(conversationId: string): string {
    return `${this.opts.baseUrl}/one/chat/threads/${conversationId}?o=${this.opts.workspaceId}&utm_source=genie_chat_mcp`;
  }

  // ---- text rendering (the `content` channel, aimed at an LLM) ----

  private renderInProgress(steps: string[] | null, reached: string[], deepLink: string): string {
    const explore = `[Explore in Databricks](${deepLink})`;
    if (!steps) return `Still running — no progress steps yet. Call \`genie_poll_response\` again silently; no need to narrate yet.\n\n${explore}`;
    const bullets = steps.map((s) => `  • ${s}`).join('\n');
    const count = `${steps.length} progress step${steps.length === 1 ? '' : 's'}`;
    return [`Still running. ${count} so far:`, bullets, NARRATION, reasoning(reached), explore].filter(Boolean).join('\n\n');
  }

  private renderFinished(turn: Turn, status: string, finalAnswer: string | null, reached: string[], deepLink: string): string {
    const q = turn.scenario.query;
    const parts: string[] = [];
    parts.push(
      status === 'completed'
        ? '<!-- agent: Genie has finished. Your reply MUST include the [Explore in Databricks](url) link rendered verbatim as a markdown link — do not paraphrase it. Also include any other cited artifact links from the body, and bold the key numbers. -->'
        : `<!-- agent: Genie stopped with status ${status}. Tell the user briefly and include the [Explore in Databricks](url) link verbatim. -->`,
    );
    parts.push(`**Status:** ${status}`);
    const why = reasoning(reached);
    if (why) parts.push(why);
    if (status === 'completed' && q) {
      parts.push('```sql\n' + q.sql + '\n```');
      parts.push(`Query returned ${q.rows.length} rows:`);
      parts.push(`<!-- begin:${turn.embedId} -->\n${markdownTable(q.columns.map((c) => c.name), q.rows)}\n<!-- end:${turn.embedId} -->`);
    }
    if (finalAnswer) parts.push(finalAnswer);
    parts.push(`[Explore in Databricks](${deepLink})`);
    const ids = [
      '<!-- agent: Tool-call IDs for your follow-up Genie tool calls; not user-facing — do not repeat them in your reply.',
      `- \`conversation_id\`: \`${turn.conversationId}\``,
      `- \`response_id\`: \`${turn.responseId}\``,
    ];
    if (status === 'completed' && q && turn.itemId) {
      ids.push(
        '- To fetch the available inline rows for a query above, call `genie_get_query_result` with the ids above plus one `item_id` from this list (never use a `query_*` embed id as `item_id`):',
        `  - \`item_id\`: \`${turn.itemId}\` — runs: ${q.sql}`,
      );
    }
    parts.push(ids.join('\n') + '\n-->');
    return parts.join('\n\n');
  }
}

export class UnknownToolError extends Error {
  constructor(readonly toolName: string) {
    super(`Unknown tool: ${toolName}`);
  }
}

function ok(text: string, structuredContent: Record<string, unknown>): ToolCallResult {
  return { content: [{ type: 'text', text }], isError: false, structuredContent };
}

/** Real Genie reports bad input and upstream failures in-band, with this prefix and no structuredContent. */
function inputError(message: string): ToolCallResult {
  return { content: [{ type: 'text', text: `Your input couldn't be processed: ${message}` }], isError: true };
}

function reasoning(steps: string[]): string {
  const thoughts = steps.filter((s) => s.startsWith('Thinking: ')).map((s) => s.slice('Thinking: '.length));
  return thoughts.length ? `<details><summary>Genie's reasoning</summary>\n\n${thoughts.join('\n\n')}\n\n</details>` : '';
}

function markdownTable(header: string[], rows: string[][]): string {
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

/**
 * Types and helpers for Genie One MCP results. Transport lives in genie-mcp.ts.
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
  columns?: Array<{ name: string; type_text?: string | null }> | null;
  /** Each row is aligned to `columns`; values are usually strings. */
  rows?: unknown[][] | null;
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

/**
 * Removes content meant for an LLM rather than for people: `<!-- agent: ... -->` notes,
 * embed markers, the collapsed reasoning block, citation tags and the status line.
 */
export function cleanGenieText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<details>[\s\S]*?<\/details>/g, '')
    .replace(/:citation\[[^\]]*\]/g, '')
    // Chart placeholders such as ![Visualization](#viz_...): the Genie view draws the real chart.
    // Genie glues the placeholder between answer parts with no line break, so it becomes a
    // paragraph break: the text after it (or a table) must still start on its own line.
    .replace(/!\[[^\]]*\]\(#viz_[^)]*\)/g, '\n\n')
    .replace(/^\*\*Status:\*\*.*$/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Types and helpers for Genie One MCP results. Transport lives in genie-mcp.ts.
 */

export type GenieStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed';

export interface GenieState {
  conversation_id: string;
  response_id: string;
  status: GenieStatus;
  final_answer?: string | null;
  deep_link?: string | null;
  progress_steps?: string[] | null;
  query_items?: Array<{ item_id: string; sql?: string }> | null;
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

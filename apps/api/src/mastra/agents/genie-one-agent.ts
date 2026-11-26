import { Agent } from '@mastra/core/agent';
import { genieOneModel } from '../models/mock-model';
import { askGenieTool } from '../tools/ask-genie.tool';

export const GENIE_ONE_AGENT_ID = 'genie-one-agent';

export const genieOneAgent = new Agent({
  id: GENIE_ONE_AGENT_ID,
  name: 'genie-one-agent',
  description: 'Answers questions about Databricks workspace data by asking Databricks Genie.',
  instructions: 'You are genie-one-agent. Use the askGenie tool to answer questions about data.',
  // Mock model: no LLM call. It always calls askGenie and returns Genie's answer.
  model: genieOneModel as any,
  tools: { askGenie: askGenieTool },
});

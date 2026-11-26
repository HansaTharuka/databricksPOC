import { Mastra } from '@mastra/core/mastra';
import { genieOneAgent } from './agents/genie-one-agent';
import { orchestrationAgent } from './agents/orchestrator-agent';

export const mastra = new Mastra({
  agents: { orchestrationAgent, genieOneAgent },
});

export { ORCHESTRATION_AGENT_ID } from './agents/orchestrator-agent';

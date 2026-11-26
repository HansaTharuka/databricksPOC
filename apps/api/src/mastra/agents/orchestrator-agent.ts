import { Agent } from '@mastra/core/agent';
import { orchestratorModel } from '../models/mock-model';
import { genieOneAgent } from './genie-one-agent';

export const ORCHESTRATION_AGENT_ID = 'orchestrator';

export const orchestrationAgent = new Agent({
  id: ORCHESTRATION_AGENT_ID,
  name: 'orchestrator',
  instructions: 'You are the orchestrator. Delegate user requests to the right sub-agent.',
  // Mock model: no LLM call. It always delegates to genie-one-agent, then wraps the answer.
  model: orchestratorModel as any,
  agents: { genieOneAgent },
});

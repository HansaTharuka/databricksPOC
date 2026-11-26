/**
 * Scripted mock language models. They follow the AI SDK LanguageModelV2 interface,
 * so Mastra agents run without calling a real LLM.
 *
 * Replace these with the real COREAPI model (`mmcModel`) when the LLM is in scope.
 */

type StreamPart = Record<string, unknown> & { type: string };

interface CallOptions {
  prompt: Array<{ role: string; content: unknown }>;
  tools?: Array<{ type: string; name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
}

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

/** Returns the plain text of the last user message in the prompt. */
function lastUserText(prompt: CallOptions['prompt']): string {
  const user = [...prompt].reverse().find((m) => m.role === 'user');
  if (!user) return '';
  if (typeof user.content === 'string') return user.content;
  return (user.content as Array<{ type: string; text?: string }>)
    .filter((p) => p.type === 'text')
    .map((p) => p.text ?? '')
    .join(' ');
}

/** Returns the output of the most recent tool result in the prompt, if there is one. */
function lastToolResult(prompt: CallOptions['prompt']): unknown | undefined {
  const tool = [...prompt].reverse().find((m) => m.role === 'tool');
  if (!tool) return undefined;
  const parts = tool.content as Array<{ type: string; output?: { type: string; value: unknown } }>;
  const result = parts.find((p) => p.type === 'tool-result');
  return result?.output?.value;
}

/** Splits text into word chunks so the UI visibly streams it. */
function textParts(text: string, id = 'text-1'): StreamPart[] {
  const words = text.split(/(\s+)/).filter(Boolean);
  return [
    { type: 'text-start', id },
    ...words.map((delta) => ({ type: 'text-delta', id, delta })),
    { type: 'text-end', id },
  ];
}

const STREAM_DELAY_MS = Number(process.env.MOCK_STREAM_DELAY_MS ?? 30);

function toStream(parts: StreamPart[], delayMs = STREAM_DELAY_MS): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    async start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      for (const part of parts) {
        controller.enqueue(part);
        if (part.type === 'text-delta') await new Promise((r) => setTimeout(r, delayMs));
      }
      controller.close();
    },
  });
}

function createScriptedModel(modelId: string, script: (options: CallOptions) => StreamPart[]) {
  return {
    specificationVersion: 'v2' as const,
    provider: 'poc-mock',
    modelId,
    supportedUrls: {},
    async doGenerate(options: CallOptions) {
      const parts = script(options);
      const text = parts
        .filter((p) => p.type === 'text-delta')
        .map((p) => p.delta as string)
        .join('');
      const toolCalls = parts.filter((p) => p.type === 'tool-call');
      const finish = parts.find((p) => p.type === 'finish');
      return {
        content: [...(text ? [{ type: 'text', text }] : []), ...toolCalls],
        finishReason: (finish?.finishReason as string) ?? 'stop',
        usage,
        warnings: [],
      };
    },
    async doStream(options: CallOptions) {
      return { stream: toStream(script(options)) };
    },
  };
}

/**
 * genie-one-agent model: no LLM.
 * Step 1: calls the askGenie tool with the delegated question.
 * Step 2: returns Genie's answer unchanged.
 */
export const genieOneModel = createScriptedModel('genie-one-mock', (options) => {
  const toolResult = lastToolResult(options.prompt) as { answer?: string } | string | undefined;

  if (toolResult === undefined) {
    const hasGenie = options.tools?.some((t) => t.name === 'askGenie');
    if (!hasGenie) {
      return [...textParts('genie-one-agent: the askGenie tool is not available.'), { type: 'finish', finishReason: 'stop', usage }];
    }
    return [
      {
        type: 'tool-call',
        toolCallId: `call-${Date.now()}`,
        toolName: 'askGenie',
        input: JSON.stringify({ question: lastUserText(options.prompt) }),
      },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ];
  }

  const answer = typeof toolResult === 'string' ? toolResult : (toolResult.answer ?? JSON.stringify(toolResult));
  return [...textParts(answer), { type: 'finish', finishReason: 'stop', usage }];
});

/**
 * Orchestrator model: no LLM.
 * Step 1: delegates to the genie-one sub-agent by calling its tool.
 * Step 2: once the tool result is back, writes the final answer around it.
 */
export const orchestratorModel = createScriptedModel('orchestrator-mock', (options) => {
  const toolResult = lastToolResult(options.prompt);

  if (toolResult === undefined) {
    const genieTool = options.tools?.find((t) => t.name.toLowerCase().includes('genie'));
    if (!genieTool) {
      return [
        ...textParts('Orchestrator: the genie-one sub-agent is not available.'),
        { type: 'finish', finishReason: 'stop', usage },
      ];
    }
    // Mastra exposes each sub-agent as a tool named `agent-<key>` that takes a `prompt`.
    const input = { prompt: lastUserText(options.prompt) };
    return [
      { type: 'tool-call', toolCallId: `call-${Date.now()}`, toolName: genieTool.name, input: JSON.stringify(input) },
      { type: 'finish', finishReason: 'tool-calls', usage },
    ];
  }

  const subAgentText =
    typeof toolResult === 'string'
      ? toolResult
      : ((toolResult as { text?: string })?.text ?? JSON.stringify(toolResult));
  // Pass the sub-agent's answer through unchanged; the UI already shows which agent handled it.
  return [...textParts(subAgentText), { type: 'finish', finishReason: 'stop', usage }];
});

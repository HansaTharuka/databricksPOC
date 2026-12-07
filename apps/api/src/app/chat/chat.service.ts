import { Injectable, Logger } from '@nestjs/common';
import { handleChatStream } from '@mastra/ai-sdk';
import { RequestContext } from '@mastra/core/request-context';
import type { UIMessage, UIMessageChunk } from 'ai';
import { randomUUID } from 'node:crypto';
import { mastra, ORCHESTRATION_AGENT_ID } from '../../mastra';

export interface ChatRequest {
  id?: string;
  /** Only the latest message, the same as the real app. */
  messages: UIMessage[];
  threadId?: string;
}

/**
 * Handles chat requests and dispatches them to the Mastra orchestrator.
 * Threads live in memory for the life of the process (MongoDB is out of scope).
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly threads = new Map<string, UIMessage[]>();

  getThread(threadId: string): UIMessage[] | undefined {
    return this.threads.get(threadId);
  }

  async chatHandler(request: ChatRequest, abortSignal?: AbortSignal): Promise<{ threadId: string; stream: ReadableStream<UIMessageChunk> }> {
    const threadId = request.threadId && this.threads.has(request.threadId) ? request.threadId : randomUUID();
    const history = this.threads.get(threadId) ?? [];
    const latest = request.messages[request.messages.length - 1];
    const messages = [...history, latest];
    this.threads.set(threadId, messages);

    const stream = await this.dispatchToOrchestrator(messages, threadId, abortSignal);
    return { threadId, stream: this.captureAssistantReply(stream, threadId) };
  }

  /** In-process call into Mastra: no network hop between the API and the agents. */
  private async dispatchToOrchestrator(
    messages: UIMessage[],
    threadId: string,
    abortSignal?: AbortSignal,
  ): Promise<ReadableStream<UIMessageChunk>> {
    this.logger.log(`Dispatching ${messages.length} message(s) to agent "${ORCHESTRATION_AGENT_ID}"`);
    // Request context reaches agents and tools (askGenie uses threadId to continue Genie conversations).
    const requestContext = new RequestContext();
    requestContext.set('threadId', threadId);
    // askGenie reads this too, so cancelling reaches Genie even through sub-agent delegation.
    if (abortSignal) requestContext.set('abortSignal', abortSignal);
    const stream = await handleChatStream({
      mastra,
      agentId: ORCHESTRATION_AGENT_ID,
      version: 'v7',
      params: { messages: messages as any, requestContext, abortSignal },
    } as any);
    return stream as unknown as ReadableStream<UIMessageChunk>;
  }

  /** Passes the stream through unchanged and saves the assistant's final text to the thread. */
  private captureAssistantReply(stream: ReadableStream<UIMessageChunk>, threadId: string) {
    let text = '';
    return stream.pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        transform: (chunk, controller) => {
          if (chunk.type === 'text-delta') text += chunk.delta;
          controller.enqueue(chunk);
        },
        flush: () => {
          this.threads.get(threadId)?.push({
            id: randomUUID(),
            role: 'assistant',
            parts: [{ type: 'text', text }],
          } as UIMessage);
          this.logger.log(`Reply saved to thread ${threadId} (${text.length} chars)`);
        },
      }),
    );
  }
}

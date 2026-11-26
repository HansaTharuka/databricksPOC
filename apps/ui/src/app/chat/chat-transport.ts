import { DefaultChatTransport, type UIMessage } from 'ai';

interface TransportOptions {
  apiBaseUrl: string;
  /** Read at send time so the latest thread ID is always used. */
  getThreadId: () => string | null;
  onThreadId: (threadId: string) => void;
}

/**
 * POC version of genie-one-transport.
 * Sends only the latest message plus the thread ID, and reads x-thread-id from the response.
 */
export function createChatTransport({ apiBaseUrl, getThreadId, onThreadId }: TransportOptions) {
  return new DefaultChatTransport<UIMessage>({
    api: `${apiBaseUrl}/chat`,
    prepareSendMessagesRequest: ({ id, messages }) => ({
      body: {
        id,
        messages: messages.slice(-1),
        threadId: getThreadId() ?? undefined,
      },
    }),
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      const threadId = response.headers.get('x-thread-id');
      if (threadId) onThreadId(threadId);
      return response;
    },
  });
}

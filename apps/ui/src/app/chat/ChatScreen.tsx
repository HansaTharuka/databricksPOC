import { useChat } from '@ai-sdk/react';
import SendIcon from '@mui/icons-material/Send';
import StopCircleOutlinedIcon from '@mui/icons-material/StopCircleOutlined';
import { Alert, Box, Chip, IconButton, Paper, Stack, TextField, Tooltip, Typography } from '@mui/material';
import type { UIMessage } from 'ai';
import { useEffect, useMemo, useRef, useState } from 'react';
import { store, useAppDispatch, useAppSelector } from '../../store';
import { threadIdReceived } from '../../store/chat-slice';
import { createChatTransport } from './chat-transport';
import { GenieAppView, type GenieViewData } from './GenieAppView';
import { GenieResultTable } from './GenieResultTable';
import { GenieStatusPanel, type GenieStatusData } from './GenieStatusPanel';
import { Markdown } from './Markdown';

function messageText(message: UIMessage): string {
  return message.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
}

/** Latest Genie status for this message (each update replaces the previous one by id). */
function genieStatus(message: UIMessage): GenieStatusData | undefined {
  const parts = message.parts.filter((part) => part.type === 'data-genie-status') as Array<{ data: GenieStatusData }>;
  return parts.at(-1)?.data;
}

/** Genie's MCP Apps view for this message, when the server offered one. */
function genieView(message: UIMessage): GenieViewData | undefined {
  const parts = message.parts.filter((part) => part.type === 'data-genie-view') as Array<{ data: GenieViewData }>;
  return parts.at(-1)?.data;
}

/** Names of sub-agents the orchestrator delegated to in this message. */
function delegatedAgents(message: UIMessage): string[] {
  return message.parts
    .filter((part) => part.type.startsWith('tool-agent-'))
    .map((part) => part.type.replace('tool-agent-', ''));
}

export function ChatScreen({ chatId }: { chatId: string }) {
  const dispatch = useAppDispatch();
  const apiBaseUrl = useAppSelector((s) => s.chat.apiBaseUrl);
  const [input, setInput] = useState('');
  // Messages whose Genie view failed to load; they show our own answer and tables instead.
  const [failedViews, setFailedViews] = useState<Set<string>>(() => new Set());
  const bottomRef = useRef<HTMLDivElement>(null);

  const transport = useMemo(
    () =>
      createChatTransport({
        apiBaseUrl,
        getThreadId: () => store.getState().chat.threadId,
        onThreadId: (id) => dispatch(threadIdReceived(id)),
      }),
    [apiBaseUrl, dispatch],
  );

  // stop() aborts the request; the API then cancels the running Genie turn (genie_cancel_response).
  const { messages, sendMessage, status, error, stop } = useChat({ id: chatId, transport });
  const busy = status === 'submitted' || status === 'streaming';

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const send = () => {
    const text = input.trim();
    if (!text || busy) return;
    sendMessage({ text });
    setInput('');
  };

  return (
    <Stack sx={{ height: '100%', minHeight: 0 }}>
      <Box sx={{ flex: 1, overflowY: 'auto', p: 2 }}>
        {messages.length === 0 && (
          <Typography color="text.secondary" align="center" sx={{ mt: 8 }}>
            Ask a question about your data, for example: What is the average fare in samples.nyctaxi.trips?
          </Typography>
        )}
        <Stack spacing={1.5}>
          {messages.map((m) => {
            const isUser = m.role === 'user';
            const agents = delegatedAgents(m);
            const latest = isUser ? undefined : genieStatus(m);
            // After Stop (or a dropped connection) the API cannot send a final status,
            // so a panel still "in progress" while the chat is idle was cancelled.
            const status: GenieStatusData | undefined =
              latest && latest.status === 'in_progress' && !busy
                ? {
                    ...latest,
                    status: 'cancelled',
                    title: 'Cancelled',
                    steps: [
                      ...latest.steps.map((s) => ({ ...s, state: 'done' as const })),
                      { label: 'Stopped by you', kind: 'info', state: 'done' },
                    ],
                  }
                : latest;
            const text = messageText(m);
            const view = isUser ? undefined : genieView(m);
            // Genie's view draws the answer, charts and tables itself, so while it is shown our own
            // answer text and tables would only repeat it. They come back if it fails. Our status panel
            // stays above the view, collapsed, so the steps Genie took remain one click away.
            const showView = !!view && !failedViews.has(m.id);
            // While Genie's view is on its way, show progress only: tables shown now would vanish
            // when the view arrives. They still show if the view fails or never comes (cancel, error).
            const awaitingView =
              !view && !failedViews.has(m.id) && !!status?.viewPending && (status.status === 'in_progress' || status.status === 'completed' || status.status === 'incomplete');
            return (
              <Box key={m.id} sx={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start' }}>
                <Paper
                  elevation={0}
                  sx={{
                    px: 2,
                    py: 1.25,
                    maxWidth: isUser ? '75%' : '100%',
                    // Genie's view fills its container, so the bubble must not shrink to the text.
                    width: showView ? '100%' : undefined,
                    minWidth: 0,
                    bgcolor: isUser ? 'primary.main' : 'transparent',
                    color: isUser ? 'primary.contrastText' : 'text.primary',
                  }}
                >
                  {agents.length > 0 && (
                    <Stack direction="row" spacing={0.5} sx={{ mb: 1 }}>
                      {agents.map((a) => (
                        <Chip key={a} size="small" variant="outlined" label={`via ${a}`} />
                      ))}
                    </Stack>
                  )}
                  {status && <GenieStatusPanel data={status} />}
                  {showView ? null : isUser ? (
                    <Typography variant="body1" sx={{ whiteSpace: 'pre-wrap' }}>
                      {text}
                    </Typography>
                  ) : text ? (
                    <Markdown text={text} />
                  ) : (
                    !status && <Typography color="text.secondary">…</Typography>
                  )}
                  {view && showView ? (
                    <GenieAppView
                      view={view}
                      apiBaseUrl={apiBaseUrl}
                      onFollowUp={(t) => !busy && sendMessage({ text: t })}
                      onUnavailable={() => setFailedViews((prev) => new Set(prev).add(m.id))}
                    />
                  ) : (
                    !awaitingView && status?.results?.map((r) => <GenieResultTable key={r.itemId} result={r} deepLink={status.deepLink} />)
                  )}
                </Paper>
              </Box>
            );
          })}
        </Stack>
        <div ref={bottomRef} />
      </Box>

      {error && (
        <Alert severity="error" sx={{ mx: 2 }}>
          {error.message}. Is the API running on {apiBaseUrl}?
        </Alert>
      )}

      <Box
        component="form"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
        sx={{ display: 'flex', gap: 1, p: 2, borderTop: 1, borderColor: 'divider' }}
      >
        <TextField
          fullWidth
          size="small"
          placeholder="Type a message"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          autoFocus
        />
        {busy ? (
          <Tooltip title="Stop">
            <IconButton color="primary" onClick={() => stop()} aria-label="Stop">
              <StopCircleOutlinedIcon />
            </IconButton>
          </Tooltip>
        ) : (
          <IconButton type="submit" color="primary" disabled={!input.trim()} aria-label="Send">
            <SendIcon />
          </IconButton>
        )}
      </Box>
    </Stack>
  );
}

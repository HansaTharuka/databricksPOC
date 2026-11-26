import { AppBar, Box, Button, Toolbar, Typography } from '@mui/material';
import { useState } from 'react';
import { useAppDispatch, useAppSelector } from '../store';
import { newChatStarted } from '../store/chat-slice';
import { ChatScreen } from './chat/ChatScreen';

export function App() {
  const dispatch = useAppDispatch();
  const threadId = useAppSelector((s) => s.chat.threadId);
  const [chatId, setChatId] = useState(() => crypto.randomUUID());

  const newChat = () => {
    dispatch(newChatStarted());
    setChatId(crypto.randomUUID());
  };

  return (
    <Box sx={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <AppBar position="static" elevation={0}>
        <Toolbar sx={{ gap: 2 }}>
          <Typography variant="h6" sx={{ flex: 1 }}>
            Chat POC
          </Typography>
          <Typography variant="caption" sx={{ opacity: 0.8, display: { xs: 'none', sm: 'block' } }}>
            thread: {threadId ?? 'new'}
          </Typography>
          <Button color="inherit" variant="outlined" size="small" onClick={newChat}>
            New chat
          </Button>
        </Toolbar>
      </AppBar>
      <Box sx={{ flex: 1, minHeight: 0, maxWidth: 900, width: '100%', mx: 'auto' }}>
        <ChatScreen key={chatId} chatId={chatId} />
      </Box>
    </Box>
  );
}

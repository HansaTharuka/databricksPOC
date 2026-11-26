import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

/**
 * App-level chat state. Message content itself lives in useChat;
 * Redux keeps what other parts of the shell might need (thread ID, API URL).
 */
interface ChatState {
  apiBaseUrl: string;
  threadId: string | null;
}

const initialState: ChatState = {
  apiBaseUrl: import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8080',
  threadId: null,
};

const chatSlice = createSlice({
  name: 'chat',
  initialState,
  reducers: {
    threadIdReceived(state, action: PayloadAction<string>) {
      state.threadId = action.payload;
    },
    newChatStarted(state) {
      state.threadId = null;
    },
  },
});

export const { threadIdReceived, newChatStarted } = chatSlice.actions;
export const chatReducer = chatSlice.reducer;

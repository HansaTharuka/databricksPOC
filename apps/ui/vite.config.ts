import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Read config from the .env file in the project root.
const envDir = '../..';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, envDir, '');
  return {
    envDir,
    plugins: [react()],
    server: { port: Number(env.UI_PORT ?? 3000), strictPort: true },
  };
});

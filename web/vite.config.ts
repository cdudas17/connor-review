/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Work jobs and issue drafts go to the work runner (server/src/runner.ts) so hub restarts don't kill jobs.
      '^/api/(work-jobs|issues/[^/]+/[^/]+/[^/]+/(work|draft))(/|\\?|$)': 'http://localhost:5175',
      '/api': 'http://localhost:5174',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['tests/setup.ts'],
    globals: true,
    include: ['tests/**/*.test.{ts,tsx}'],
  },
});

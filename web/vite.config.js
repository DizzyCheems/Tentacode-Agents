import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev server proxies API and socket traffic to the Node backend so the app
// is same-origin in development, matching how it behaves once built.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 4518,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4517',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:4517',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});

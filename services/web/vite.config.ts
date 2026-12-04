import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development /api goes to the API on :3000; on the server nginx does the same.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://localhost:3000', rewrite: (p) => p.replace(/^\/api/, '') } },
  },
});

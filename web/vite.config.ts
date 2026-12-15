/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Two apps from one code base, each its own bundle and Keycloak client:
//   portal      (customers realm: SME Portal, Buyer Portal, Partner Bank Portal) on :5173
//   backoffice  (staff realm: operations, credit, finance, compliance)           on :5174
// The API is reached on the same origin under /api (Vite proxies it in development;
// the gateway does it in production), so no CORS and no tokens in URLs.
const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const app = mode === 'backoffice' ? 'backoffice' : 'portal';
  return {
    root: resolve(__dirname, 'src', app),
    envDir: __dirname,
    plugins: [react()],
    server: { proxy: { '/api': { target: process.env.API_URL ?? 'http://localhost:3000', rewrite: (p) => p.replace(/^\/api/, '') } } },
    build: { outDir: resolve(__dirname, 'dist', app), emptyOutDir: true },
    test: { root: __dirname, environment: 'jsdom', globals: true, setupFiles: ['test/setup.ts'], include: ['test/**/*.test.{ts,tsx}'] },
  };
});

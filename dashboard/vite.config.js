import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// [YAHIA] Two ways to run the dashboard:
//
//   Production / demo:  npm run dashboard:build, then `node server.js` serves
//                       dashboard/dist on port 3000. One process, one port.
//   Development:        `npm run dashboard:dev` on 5173 with hot reload, with
//                       /api proxied to the backend on 3000.
//
// The SSE proxy needs no special config, but it DOES need buffering disabled -
// see the X-Accel-Buffering header the backend sets in lib/bus.js. Vite's dev
// proxy streams correctly by default.
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.BACKEND_URL || 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});

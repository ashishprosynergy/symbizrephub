import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Symbiz Hub is served from /hub on the same site as Rep Hub, so it shares
// Rep Hub's API (/api) and its sign-in.
export default defineConfig({
  root: __dirname,
  base: '/hub/',
  plugins: [react()],
  build: { outDir: '../public/hub', emptyOutDir: true, sourcemap: false },
  server: { proxy: { '/api': process.env.HUB_API || 'http://localhost:8888' } },
});

import { defineConfig } from 'vite';

// Optional repo-root .env (gitignored) for local settings; real env wins.
try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch {}

const bridge = process.env.EDGE_BRIDGE ?? 'localhost:8123';
// Absolute origin for the Open Graph / Twitter link-preview tags in index.html.
const publicUrl = (process.env.EDGE_PUBLIC_URL || 'https://edge-defender.example.com').replace(/\/+$/, '');

export default defineConfig({
  build: { target: 'es2022' },
  plugins: [{
    name: 'edge-public-url',
    transformIndexHtml: html => html.replaceAll('%EDGE_PUBLIC_URL%', publicUrl),
  }],
  server: {
    host: "0.0.0.0",
    port: 5177,
    proxy: {
      '/ws': { target: `ws://${bridge}`, ws: true },
      '/api': { target: `http://${bridge}` },
    },
  },
});

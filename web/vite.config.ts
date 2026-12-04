import { defineConfig } from "vite";

// Swarm owner PWA. Built into web/dist and served by the Worker (Workers static assets) only on
// the Access-protected owner host. No runtime CDN, no inline scripts (strict CSP).
export default defineConfig({
  root: import.meta.dirname,
  base: "/",
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, target: "es2022", assetsInlineLimit: 0 },
  server: { port: 5174 },
});

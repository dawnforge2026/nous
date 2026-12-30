import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function resolveManualChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) return undefined;
  const normalized = id.replace(/\\/g, "/");
  if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:react|react-dom|scheduler)\//.test(normalized)) {
    return "vendor-react";
  }
  if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@radix-ui\/|cmdk\/|sonner\/)/.test(normalized)) {
    return "vendor-radix";
  }
  if (/\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@uiw\/react-codemirror|@codemirror\/|@lezer\/|codemirror\/)/.test(normalized)) {
    return "vendor-codemirror";
  }
  if (
    /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?@git-diff-view\//.test(normalized) ||
    /\/lowlight\/lib\/all\.js$/.test(normalized)
  ) {
    return "vendor-diff";
  }
  if (
    /\/lowlight\/lib\/(?:index|common)\.js$/.test(normalized) ||
    /\/highlight\.js\/lib\/core\.js$/.test(normalized) ||
    /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?devlop\//.test(normalized)
  ) {
    return "vendor-hljs-core";
  }
  if (
    /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:react-markdown|remark-|rehype-|unified|mdast-|hast-|micromark|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities)/.test(
      normalized,
    )
  ) {
    return "vendor-markdown";
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/health": "http://127.0.0.1:8787",
      "/ws": {
        target: "ws://127.0.0.1:8787",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
});

import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import path from "node:path";
import { DEFAULT_WORKBENCH_DEV_PORT, resolveWorkbenchApiTarget, validateWorkbenchProxyRequest } from "../src/workbench/proxyGuard.js";

const apiTarget = resolveWorkbenchApiTarget(process.env["SOLOFORGE_WORKBENCH_API_TARGET"]);

export default defineConfig({
  root: __dirname,
  plugins: [vue()],
  server: {
    host: "127.0.0.1",
    port: DEFAULT_WORKBENCH_DEV_PORT,
    strictPort: true,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        bypass(req, res) {
          const validation = validateWorkbenchProxyRequest(req.headers, { port: DEFAULT_WORKBENCH_DEV_PORT });
          if (validation.ok) return undefined;
          const body = JSON.stringify({ error: { code: validation.code, message: validation.message } });
          if (res !== undefined) {
            res.statusCode = validation.statusCode;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Content-Length", String(Buffer.byteLength(body)));
            res.setHeader("Cache-Control", "no-store");
            res.end(body);
          }
          return req.url ?? "/";
        },
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq, req) => {
            // The guard above has already validated the raw browser Host/Origin.
            // Only then translate Origin to the loopback API origin expected by the backend.
            if (req.headers.origin !== undefined) proxyReq.setHeader("Origin", apiTarget);
          });
        },
      },
    },
  },
  build: { outDir: path.resolve(__dirname, "dist"), emptyOutDir: true },
});

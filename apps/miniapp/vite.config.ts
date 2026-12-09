import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5175,
    proxy: {
      // Local dev: wrangler dev serves the Worker API on :8787.
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/stream": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      "/poster": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 5175,
  },
});

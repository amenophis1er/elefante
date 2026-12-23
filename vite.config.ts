import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  root: path.resolve(__dirname, "src/dashboard"),
  plugins: [react(), tailwindcss()],
  build: {
    outDir: path.resolve(__dirname, "dist/dashboard"),
    emptyOutDir: true,
  },
  server: {
    // `elefante serve --dev` prints a link to this port, so don't fall back to another one
    port: 5173,
    strictPort: true,
    // The dashboard is same-origin; no other local site needs these responses
    cors: false,
    proxy: {
      "/api": "http://localhost:3333",
    },
  },
});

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
    // `elefante serve --dev` prints a link with the token to this exact address. Use 127.0.0.1
    // rather than localhost, which can also mean ::1, where another app may be listening.
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // The dashboard is same-origin; no other local site needs these responses
    cors: false,
    proxy: {
      "/api": "http://127.0.0.1:3333",
    },
  },
});

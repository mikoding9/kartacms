import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Hono dev server runs on the host; Vite forwards the three route prefixes to it.
// Storage is never proxied: a signed URL includes the host in its signature.
const target = `http://127.0.0.1:${process.env.KARTA_PORT ?? 3000}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": target,
      "/ogc": target,
      "/pub": target,
    },
  },
});

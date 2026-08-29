import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const proxied = ["/admin", "/scrape", "/screenshot", "/sessions", "/healthz", "/stats", "/artifacts"];

export default defineConfig({
  base: "/ui/",
  plugins: [react()],
  server: {
    proxy: Object.fromEntries(proxied.map((p) => [p, "http://localhost:3000"])),
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["src/vitest.setup.ts"],
  },
});

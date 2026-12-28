import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Native build outputs and disposable A/B checkouts can also contain index.html.
  optimizeDeps: { entries: ["index.html"] },
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ["**/.mygo/**", "**/build/**", "**/benchmarks/out/**", "**/nsh/**"] },
  },
});

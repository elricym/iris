import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: process.env.IRIS_NSH ? "iris://app/" : "/",
  optimizeDeps: { entries: ["index.html"] },
  server: {
    port: 5173,
    strictPort: true,
    watch: { ignored: ["**/.mygo/**", "**/build/**", "**/benchmarks/out/**", "**/target/**"] },
  },
});

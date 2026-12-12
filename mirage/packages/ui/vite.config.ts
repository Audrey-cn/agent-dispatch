import { defineConfig, searchForWorkspaceRoot } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: 18766,
    strictPort: true,
    fs: {allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL("../../../docs/assets", import.meta.url))]},
  },
});

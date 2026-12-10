import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Default: Streamdown + Tailwind 4 (Streamdown styles its output with Tailwind classes).
// `vite build --mode lite`: the Markdown method of the Solid view, no Tailwind, output in dist-lite.
export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === "lite" ? [] : [tailwindcss()])],
  resolve: { alias: { "#markdown": fileURLToPath(new URL(mode === "lite" ? "./src/markdown-lite.tsx" : "./src/markdown-streamdown.tsx", import.meta.url)) } },
  build: { target: "es2022", outDir: mode === "lite" ? "dist-lite" : "dist" },
}));

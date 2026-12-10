import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // A cloudflared quick tunnel (trycloudflare.com) can show the dev server on a phone.
  server: { host: true, port: 5180, allowedHosts: [".trycloudflare.com"] },
  preview: { host: true, port: 5181 },
  build: { target: "es2022" },
});

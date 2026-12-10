// Bundle sizes of each production build: raw, gzip (level 9), brotli (quality 11); JS and CSS separately.
// "initial" = the files that index.html loads (script, modulepreload, stylesheet). "lazy" = the other chunks
// (for example @pierre/diffs and its Shiki languages, loaded when a person opens an edit).
// Run: node bench/size.ts
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, brotliCompressSync, constants } from "node:zlib";

const root = join(import.meta.dirname, "..");
const kb = (n: number) => (n / 1024).toFixed(1);
const out: string[] = ["| view | part | files | raw (KB) | gzip (KB) | brotli (KB) |", "| --- | --- | --- | --- | --- | --- |"];
const json: Record<string, unknown> = {};
for (const fw of process.argv.slice(2).length ? process.argv.slice(2) : ["react", "react-lite", "solid"]) {
  const dist = fw === "react-lite" ? join(root, "react", "dist-lite") : join(root, fw, "dist");
  const html = readFileSync(join(dist, "index.html"), "utf8");
  const initial = new Set([...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]!));
  const files = readdirSync(join(dist, "assets")).map((f) => "assets/" + f);
  const sum = (sel: string[]) => {
    let raw = 0, gz = 0, br = 0;
    for (const f of sel) {
      const b = readFileSync(join(dist, f));
      raw += b.length;
      gz += gzipSync(b, { level: 9 }).length;
      br += brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    }
    return { files: sel.length, raw, gz, br };
  };
  const parts = {
    "initial JS": sum(files.filter((f) => initial.has(f) && f.endsWith(".js"))),
    "initial CSS": sum(files.filter((f) => initial.has(f) && f.endsWith(".css"))),
    "lazy JS (all chunks)": sum(files.filter((f) => !initial.has(f) && f.endsWith(".js"))),
    "other (wasm, ...)": sum(files.filter((f) => !initial.has(f) && !f.endsWith(".js") && !f.endsWith(".css"))),
  };
  json[fw] = parts;
  for (const [k, v] of Object.entries(parts)) out.push(`| ${fw} | ${k} | ${v.files} | ${kb(v.raw)} | ${kb(v.gz)} | ${kb(v.br)} |`);
}
console.log(out.join("\n"));
console.log(JSON.stringify(json));

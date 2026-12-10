// The pages of the docs site: the Markdown files of docs/ and README.md of the repository, in the build.
// The docs route loads this module on its first visit, so the docs are a separate file of the build.
import { buildDocs, type DocsSite } from "@sand/ui-session/lib/docs.ts";
import site from "../../../docs/site.json";

const raw = {
  ...import.meta.glob(["../../../docs/**/*.md", "!../../../docs/research/**"], { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob("../../../README.md", { query: "?raw", import: "default", eager: true }),
} as Record<string, string>;

// "../../../docs/guide.md" -> "docs/guide.md"
const files = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.replace(/^(\.\.\/)+/, ""), v.replace(/\r\n/g, "\n")]));

export const docs = buildDocs(site as DocsSite, files);

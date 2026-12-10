// The docs site of the web app: the pages of docs/site.json, the link rewrite, the heading anchors, and the search.
// This part has no DOM and no React, so that the tests of the repository root can use it.
import { Marked, type Tokens } from "marked";

/** docs/site.json. A page is a path relative to docs/. A section with `dir` also has all the pages of that folder. */
export interface DocsSite { sections: { title: string; pages: string[]; dir?: string }[] }
/** One page. `file` is the path in the repository (docs/guide.md, README.md). */
export interface DocPage { file: string; slug: string; title: string; section: string; text: string }
export interface DocSection { title: string; pages: DocPage[] }
export interface Docs { sections: DocSection[]; pages: DocPage[]; byFile: Map<string, DocPage>; bySlug: Map<string, DocPage> }
export interface TocItem { id: string; text: string; depth: number }

/** Normalize a path of the repository: no "." parts, no ".." parts, forward slashes. Null if it goes above the root. */
export function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!out.length) return null; out.pop(); continue; }
    out.push(part);
  }
  return out.join("/");
}

/** The repository path of a page of site.json (relative to docs/). */
export function siteFile(page: string): string | null { return normalizePath(`docs/${page}`); }

/** The slug of a page: docs/guide.md -> "guide", docs/upgrades/0.9.11.md -> "upgrades/0.9.11", README.md -> "readme", docs/index.md -> "". */
export function docSlug(file: string): string {
  if (file === "docs/index.md") return "";
  if (file === "README.md") return "readme";
  return file.replace(/^docs\//, "").replace(/\.md$/, "");
}

/** The text of the first "# " heading, or the file name. README.md is "Project README" (its heading is the name only). */
export function docTitle(text: string, file: string): string {
  if (file === "README.md") return "Project README";
  const m = /^# (.+)$/m.exec(text);
  return m?.[1]?.trim() ?? file.split("/").pop()!.replace(/\.md$/, "");
}

const isExternal = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");

/** The repository path and the anchor of a relative link in a page. Null for an external link or a link to the same page. */
export function resolveLink(fromFile: string, href: string): { path: string; hash: string } | null {
  if (!href || isExternal(href) || href.startsWith("#")) return null;
  const i = href.indexOf("#");
  const raw = i < 0 ? href : href.slice(0, i);
  const hash = i < 0 ? "" : href.slice(i + 1);
  const dir = fromFile.includes("/") ? fromFile.slice(0, fromFile.lastIndexOf("/")) : "";
  let decoded: string;
  try { decoded = decodeURI(raw); } catch { decoded = raw; }
  const path = normalizePath(raw.startsWith("/") ? decoded : `${dir}/${decoded}`);
  return path === null ? null : { path, hash };
}

/** The anchor of a heading, as GitHub makes it: lower case, no punctuation, spaces to "-". */
export function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/<[^>]*>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

/** A heading anchor that is unique in the page: the second "setup" is "setup-1". */
export function uniqueSlug(text: string, used: Map<string, number>): string {
  const base = headingSlug(text);
  const n = used.get(base);
  used.set(base, (n ?? -1) + 1);
  return n === undefined ? base : `${base}-${n + 1}`;
}

/** The plain text of Markdown inline text: no code marks, no emphasis, the text of links. */
export function plainInline(text: string): string {
  return text.replace(/`([^`]*)`/g, "$1").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/(\*\*|__|\*|_)(.+?)\1/g, "$2").trim();
}

/** The anchors of all headings of a page (for the link test). */
export function headingAnchors(text: string): Set<string> {
  const used = new Map<string, number>();
  const out = new Set<string>();
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m?.[1]) out.add(uniqueSlug(plainInline(m[1]), used));
  }
  return out;
}

function compareVersionNames(a: string, b: string): number {
  const name = (f: string) => f.split("/").pop()!.replace(/\.md$/, "");
  const va = name(a), vb = name(b);
  if (va === vb) return 0;
  if (va === "unreleased") return -1;
  if (vb === "unreleased") return 1;
  const pa = va.split(".").map(Number), pb = vb.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d) return Number.isNaN(d) ? vb.localeCompare(va) : d;
  }
  return 0;
}

/** Make the docs from site.json and the text of the files (repository path -> text). A missing page is not in the result. */
export function buildDocs(site: DocsSite, files: Record<string, string>): Docs {
  const sections: DocSection[] = [];
  const byFile = new Map<string, DocPage>();
  for (const s of site.sections) {
    const list: string[] = [];
    for (const p of s.pages) { const f = siteFile(p); if (f !== null) list.push(f); }
    if (s.dir) {
      const prefix = `${siteFile(s.dir)}/`;
      list.push(...Object.keys(files).filter((f) => f.startsWith(prefix) && !list.includes(f)).sort(compareVersionNames));
    }
    const pages: DocPage[] = [];
    for (const file of list) {
      const text = files[file];
      if (text === undefined || byFile.has(file)) continue;
      const page: DocPage = { file, slug: docSlug(file), title: docTitle(text, file), section: s.title, text };
      byFile.set(file, page);
      pages.push(page);
    }
    sections.push({ title: s.title, pages });
  }
  const pages = sections.flatMap((s) => s.pages);
  return { sections, pages, byFile, bySlug: new Map(pages.map((p) => [p.slug, p])) };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The href of a page in the web app. `base` is the address of the docs route, for example "/app/docs". */
export function docHref(base: string, slug: string, hash = ""): string {
  return `${base}${slug ? `/${slug}` : ""}${hash ? `#${hash}` : ""}`;
}

/**
 * The HTML of a page (not sanitized: the web app sanitizes it) and its table of contents (the headings of level 2 and 3).
 * A link to a page of the site goes to that page in the web app (with the attribute data-doc). A link to a different
 * file of the repository becomes code text: the web app has no copy of the source code.
 */
export function renderDoc(docs: Docs, page: DocPage, base: string): { html: string; toc: TocItem[] } {
  const toc: TocItem[] = [];
  const used = new Map<string, number>();
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, { tokens, depth, text }: Tokens.Heading) {
        const id = uniqueSlug(plainInline(text), used);
        if (depth === 2 || depth === 3) toc.push({ id, text: plainInline(text), depth });
        return `<h${depth} id="${escapeHtml(id)}"><a class="doc-anchor" href="#${escapeHtml(id)}" aria-hidden="true">#</a>${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      link(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, { href, title, tokens }: Tokens.Link) {
        const inner = this.parser.parseInline(tokens);
        const t = title ? ` title="${escapeHtml(title)}"` : "";
        if (href.startsWith("#")) return `<a href="${escapeHtml(href)}"${t}>${inner}</a>`;
        const target = resolveLink(page.file, href);
        if (target === null) return `<a href="${escapeHtml(href)}"${t}>${inner}</a>`;
        const to = docs.byFile.get(target.path);
        if (to) return `<a href="${escapeHtml(docHref(base, to.slug, target.hash))}" data-doc="${escapeHtml(to.slug)}" data-hash="${escapeHtml(target.hash)}"${t}>${inner}</a>`;
        return `<span class="doc-path" title="${escapeHtml(target.path)} in the repository">${inner}</span>`;
      },
    },
  });
  const html = marked.parse(page.text, { async: false });
  return { html, toc };
}

/** The plain text of the line at a position of the text, at most about 160 characters around the position. */
function snippetAt(text: string, at: number): string {
  const lineStart = text.lastIndexOf("\n", at) + 1;
  const lineEnd = text.indexOf("\n", at);
  const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
  const plain = plainInline(line.replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, "").replace(/\|/g, " ")).replace(/\s+/g, " ").trim();
  const col = Math.max(0, plain.toLowerCase().indexOf(text.slice(at, at + 20).toLowerCase().split(/\s/)[0] ?? ""));
  const start = Math.max(0, col - 60);
  const end = Math.min(plain.length, start + 160);
  return `${start ? "…" : ""}${plain.slice(start, end)}${end < plain.length ? "…" : ""}`;
}

export interface DocHit { page: DocPage; heading: string | null; snippet: string }

/** Find the pages that contain all words of the query. The title counts more than the text. At most `limit` hits. */
export function searchDocs(docs: Docs, query: string, limit = 20): DocHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: { hit: DocHit; score: number }[] = [];
  for (const page of docs.pages) {
    const lower = page.text.toLowerCase();
    if (!words.every((w) => lower.includes(w) || page.title.toLowerCase().includes(w))) continue;
    const title = page.title.toLowerCase();
    let score = words.filter((w) => title.includes(w)).length * 10;
    const first = lower.indexOf(words[0]!);
    for (const w of words) score += Math.min(5, lower.split(w).length - 1);
    let heading: string | null = null;
    let snippet = "";
    if (first >= 0) {
      const before = page.text.slice(0, first);
      const h = [...before.matchAll(/^#{2,4}\s+(.+)$/gm)].pop();
      heading = h?.[1] ? plainInline(h[1]) : null;
      snippet = snippetAt(page.text, first);
    }
    scored.push({ hit: { page, heading, snippet }, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.hit);
}

// The docs site of the web app (docs/site.json): each page is in the site, and each link of a page resolves.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildDocs, docSlug, headingAnchors, renderDoc, resolveLink, searchDocs, siteFile, type DocsSite } from "../packages/ui-session/src/lib/docs.ts";
import { cliDocs } from "../scripts/cli-docs.ts";

const root = join(import.meta.dir, "..");
const site = JSON.parse(readFileSync(join(root, "docs", "site.json"), "utf8")) as DocsSite;

/** All Markdown files of docs/ (not docs/research: the web app does not show research notes) and README.md. */
function docFiles(): string[] {
  const out = ["README.md"];
  const walk = (dir: string) => {
    for (const name of readdirSync(join(root, dir))) {
      const rel = `${dir}/${name}`;
      if (rel === "docs/research") continue;
      if (statSync(join(root, rel)).isDirectory()) walk(rel);
      else if (name.endsWith(".md")) out.push(rel);
    }
  };
  walk("docs");
  return out.sort();
}
const files = Object.fromEntries(docFiles().map((f) => [f, readFileSync(join(root, f), "utf8").replace(/\r\n/g, "\n")]));
const docs = buildDocs(site, files);

describe("docs site", () => {
  test("each page of site.json exists", () => {
    const missing = site.sections.flatMap((s) => s.pages).map((p) => siteFile(p)!).filter((f) => !existsSync(join(root, f)));
    expect(missing).toEqual([]);
  });

  test("each Markdown file of docs/ is a page of the site", () => {
    expect(docFiles().filter((f) => !docs.byFile.has(f))).toEqual([]);
  });

  test("the slugs are unique, and docs/index.md is the start page", () => {
    expect(new Set(docs.pages.map((p) => p.slug)).size).toBe(docs.pages.length);
    expect(docs.bySlug.get("")?.file).toBe("docs/index.md");
    expect(docSlug("docs/upgrades/0.9.11.md")).toBe("upgrades/0.9.11");
  });

  test("the upgrade notes start with unreleased, then the newest version", () => {
    const notes = docs.sections.find((s) => s.title === "Upgrade notes")!.pages.map((p) => p.slug);
    expect(notes[0]).toBe("upgrades/unreleased");
    expect(notes.indexOf("upgrades/0.9.11")).toBeLessThan(notes.indexOf("upgrades/0.9.2"));
    expect(notes.indexOf("upgrades/0.9.10")).toBeLessThan(notes.indexOf("upgrades/0.9.9"));
  });

  test("each relative link of a page goes to a file of the repository", () => {
    const broken: string[] = [];
    for (const page of docs.pages) {
      for (const m of page.text.replace(/```[\s\S]*?```/g, "").matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = resolveLink(page.file, m[1]!);
        if (target && !existsSync(join(root, target.path))) broken.push(`${page.file}: ${m[1]}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test("each anchor of a link to a page of the site is a heading of that page", () => {
    const broken: string[] = [];
    for (const page of docs.pages) {
      const text = page.text.replace(/```[\s\S]*?```/g, "");
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const href = m[1]!;
        const target = href.startsWith("#") ? { path: page.file, hash: href.slice(1) } : resolveLink(page.file, href);
        if (!target?.hash) continue;
        const to = docs.byFile.get(target.path);
        if (to && !headingAnchors(to.text).has(target.hash)) broken.push(`${page.file}: ${href}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test("a link to a page goes to the web route; a link to a source file becomes code text", () => {
    const page = { file: "docs/x.md", slug: "x", title: "X", section: "T", text: "# X\n\n[guide](guide.md#install) [src](../src/cli/main.ts) [web](https://example.com)\n\n## Setup\n\n## Setup\n" };
    const one = buildDocs({ sections: [{ title: "T", pages: ["guide.md"] }] }, { "docs/guide.md": "# Guide\n" });
    const { html, toc } = renderDoc(one, page, "/app/docs");
    expect(html).toContain('href="/app/docs/guide#install" data-doc="guide"');
    expect(html).toContain('<span class="doc-path" title="src/cli/main.ts in the repository">src</span>');
    expect(html).toContain('href="https://example.com"');
    expect(toc.map((t) => t.id)).toEqual(["setup", "setup-1"]);
  });

  test("the search finds a page by a word of its title", () => {
    expect(searchDocs(docs, "user guide")[0]?.page.file).toBe("docs/guide.md");
    expect(searchDocs(docs, "")).toEqual([]);
  });

  test("docs/cli.md is the current help text (run `bun scripts/cli-docs.ts`)", () => {
    expect(files["docs/cli.md"]).toBe(cliDocs());
  });
});

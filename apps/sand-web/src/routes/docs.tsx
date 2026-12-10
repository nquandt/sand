// The docs site: "/docs" (the start page) and "/docs/<page>". The pages are the Markdown files of docs/ (docs/site.json).
// A side list shows the sections and a search. A wide screen also shows the headings of the page.
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Link, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { BookOpen, Menu, Search, X } from "lucide-react";
import { useAsync } from "@sand/ui-session/lib/hooks.ts";
import { renderDoc, searchDocs, type Docs, type DocPage } from "@sand/ui-session/lib/docs.ts";
import { sanitizeDocHtml } from "@sand/ui-session/lib/doc-html.ts";
import { cn } from "@sand/ui-session/lib/utils.ts";
import { LoadingState } from "@sand/ui-session/components/app-state.tsx";
import { useWide } from "@/lib/media.ts";

const DOCS_BASE = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/docs`;

export function DocsPage() {
  const params = useParams({ strict: false }) as { _splat?: string };
  const slug = (params._splat ?? "").replace(/\/$/, "");
  const content = useAsync(() => import("@/docs-content.ts"), []);
  if (!content) return <LoadingState label="Loading the docs…" className="p-4" />;
  return <DocsView docs={content.docs} slug={slug} />;
}

function DocsView({ docs, slug }: { docs: Docs; slug: string }) {
  const wide = useWide();
  const [navOpen, setNavOpen] = useState(false);
  const page = docs.bySlug.get(slug);
  useEffect(() => { setNavOpen(false); }, [slug]);
  useEffect(() => {
    const before = document.title;
    document.title = page ? `${page.title} · sand docs` : "sand docs";
    return () => { document.title = before; };
  }, [page]);

  const nav = <DocsNav docs={docs} current={page} />;
  return (
    <div className="flex h-full min-h-0">
      {wide && <aside className="w-64 shrink-0 overflow-y-auto border-r border-border scrollbar-thin">{nav}</aside>}
      {!wide && navOpen && (
        <div className="fixed inset-0 z-40 flex" role="dialog" aria-label="Docs pages">
          <div className="w-72 max-w-[85vw] overflow-y-auto border-r border-border bg-background pt-safe">
            <div className="flex justify-end p-2">
              <button type="button" aria-label="Close the list" className="flex size-10 items-center justify-center rounded-md hover:bg-accent" onClick={() => setNavOpen(false)}><X className="size-5" /></button>
            </div>
            {nav}
          </div>
          <button type="button" aria-label="Close the list" className="flex-1 bg-black/40" onClick={() => setNavOpen(false)} />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {!wide && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1">
            <button type="button" aria-label="Show the docs pages" className="flex size-10 items-center justify-center rounded-md hover:bg-accent" onClick={() => setNavOpen(true)}><Menu className="size-5" /></button>
            <span className="truncate text-sm font-medium">{page?.title ?? "Docs"}</span>
          </div>
        )}
        {page ? <DocArticle docs={docs} page={page} wide={wide} /> : <NotFound slug={slug} />}
      </div>
    </div>
  );
}

function DocsNav({ docs, current }: { docs: Docs; current: DocPage | undefined }) {
  const [query, setQuery] = useState("");
  const hits = useMemo(() => searchDocs(docs, query), [docs, query]);
  return (
    <nav aria-label="Docs pages" className="p-3 text-[13px]">
      <Link to="/docs" className="mb-3 flex items-center gap-2 px-2 font-semibold"><BookOpen className="size-4" />sand docs</Link>
      <label className="mb-3 flex items-center gap-2 rounded-md border border-border px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the docs" aria-label="Search the docs" className="min-w-0 flex-1 bg-transparent outline-none" />
      </label>
      {query.trim() ? (
        <ul className="space-y-1" aria-label="Search results">
          {hits.length === 0 && <li className="px-2 text-muted-foreground">No page contains these words.</li>}
          {hits.map((h) => (
            <li key={h.page.file}>
              <Link to="/docs/$" params={{ _splat: h.page.slug }} onClick={() => setQuery("")} className="block rounded-md px-2 py-1.5 hover:bg-accent">
                <span className="block font-medium">{h.page.title}</span>
                {h.heading && <span className="block text-[12px] text-muted-foreground">{h.heading}</span>}
                <span className="line-clamp-2 block text-[12px] text-muted-foreground">{h.snippet}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : docs.sections.map((s) => (
        <div key={s.title} className="mb-4">
          <div className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{s.title}</div>
          <ul>
            {s.pages.map((p) => (
              <li key={p.file}>
                <Link to="/docs/$" params={{ _splat: p.slug }} aria-current={p === current ? "page" : undefined}
                  className={cn("block truncate rounded-md px-2 py-1 hover:bg-accent", p === current && "bg-accent font-medium text-foreground")}>{p.title}</Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function DocArticle({ docs, page, wide }: { docs: Docs; page: DocPage; wide: boolean }) {
  const navigate = useNavigate();
  const hash = useRouterState({ select: (s) => s.location.hash });
  const scroller = useRef<HTMLDivElement>(null);
  const { html, toc } = useMemo(() => {
    const r = renderDoc(docs, page, DOCS_BASE);
    return { html: sanitizeDocHtml(r.html), toc: r.toc };
  }, [docs, page]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const target = hash ? document.getElementById(decodeURIComponent(hash)) : null;
    if (target) target.scrollIntoView({ block: "start" });
    else el.scrollTop = 0;
  }, [page, hash]);

  // A link to a page of the site, or to a heading, stays in the app (no new load of the page).
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (a.dataset.doc !== undefined) {
      e.preventDefault();
      void navigate({ to: "/docs/$", params: { _splat: a.dataset.doc }, hash: a.dataset.hash || undefined });
    } else if (href.startsWith("#")) {
      e.preventDefault();
      void navigate({ to: "/docs/$", params: { _splat: page.slug }, hash: href.slice(1), replace: true });
    }
  };

  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
      <div className="mx-auto flex max-w-6xl gap-8 px-4 py-6 md:px-8">
        <article className="doc md min-w-0 max-w-3xl flex-1" onClick={onClick}>
          <div className="mb-4 text-[12px] text-muted-foreground">{page.section}</div>
          <div dangerouslySetInnerHTML={{ __html: html }} />
        </article>
        {wide && toc.length > 1 && (
          <nav aria-label="On this page" className="sticky top-0 hidden w-52 shrink-0 self-start text-[12px] xl:block">
            <div className="mb-2 font-semibold text-muted-foreground">On this page</div>
            <ul className="space-y-1">
              {toc.map((t) => (
                <li key={t.id} className={cn(t.depth === 3 && "pl-3")}>
                  <Link to="/docs/$" params={{ _splat: page.slug }} hash={t.id} replace className="block text-muted-foreground hover:text-foreground">{t.text}</Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}

function NotFound({ slug }: { slug: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
      <BookOpen className="size-8 opacity-40" />
      <p className="text-sm">There is no docs page "{slug}".</p>
      <Link to="/docs" className="text-sm text-info underline">Go to the start page of the docs</Link>
    </div>
  );
}

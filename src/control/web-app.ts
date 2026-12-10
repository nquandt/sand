/**
 * The files of the built web app (apps/sand-web/, `bun run build:control`) under the path `/app/`.
 * A path with no file extension gets `index.html`: the router of the app shows the page.
 * The files in `assets/` have a hash in the name, thus the browser can keep them. All other files: `no-cache`.
 */
import { join, normalize, sep } from "node:path";

export const APP_PREFIX = "/app";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

export class WebApp {
  private readonly root: string;

  constructor(dir: string) {
    this.root = normalize(dir);
  }

  /** The answer for a path below `/app`, or null when the path is not below `/app`. */
  async serve(pathname: string): Promise<Response | null> {
    if (pathname !== APP_PREFIX && !pathname.startsWith(`${APP_PREFIX}/`)) return null;
    if (pathname === APP_PREFIX) return new Response(null, { status: 308, headers: { location: `${APP_PREFIX}/` } });
    let relative: string;
    try {
      relative = decodeURIComponent(pathname.slice(APP_PREFIX.length + 1));
    } catch {
      return notFound();
    }
    if (relative.includes("\0")) return notFound();
    const name = relative.split("/").pop() ?? "";
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot).toLowerCase() : "";
    // A page of the app (no extension): the router of the app shows it.
    const target = ext ? relative : "index.html";
    const path = normalize(join(this.root, target));
    if (path !== this.root && !path.startsWith(this.root.endsWith(sep) ? this.root : this.root + sep)) return notFound();
    const file = Bun.file(path);
    if (!(await file.exists())) return notFound();
    const type = TYPES[ext || ".html"] ?? "application/octet-stream";
    const cache = target.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    return new Response(file, {
      headers: { "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff" },
    });
  }
}

const notFound = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });

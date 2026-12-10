import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const { brandIconSvg } = require("../packages/ui-session/src/components/brand.tsx") as {
  brandIconSvg: (name: "sand") => string;
};

interface Manifest {
  theme_color: string;
  icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
}

const apps = [
  { name: "sand-web", appleTitle: "sand", mark: "sand" },
] as const;
const expectedLinks = ["manifest.webmanifest", "icon.svg", "favicon-32.png", "apple-touch-icon.png"];
const pngSizes = {
  "apple-touch-icon.png": 180,
  "icon-192.png": 192,
  "icon-512.png": 512,
  "icon-maskable-512.png": 512,
  "favicon-32.png": 32,
};
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\b${name}=["']([^"']*)["']`, "i").exec(tag)?.[1];
}

function expectPublicFile(reference: string, publicDir: string, base: string): void {
  const pathname = new URL(reference, base).pathname;
  expect(pathname.startsWith("/app/")).toBe(true);
  expect(existsSync(join(publicDir, decodeURIComponent(pathname.slice("/app/".length))))).toBe(true);
}

for (const app of apps) {
  const publicDir = join(import.meta.dir, "..", "apps", app.name, "public");
  test(`${app.name} public SVG matches the shared brand definition`, () => {
    expect(readFileSync(join(publicDir, "icon.svg"), "utf8")).toBe(brandIconSvg(app.mark));
  });
  test(`${app.name} HTML and manifest icon references resolve to public files`, () => {
    const html = readFileSync(join(publicDir, "..", "index.html"), "utf8");
    const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map(([tag]) => tag!);
    const links = linkTags.map((tag) => ({
      rel: attr(tag, "rel"),
      href: attr(tag, "href"),
      type: attr(tag, "type"),
      sizes: attr(tag, "sizes"),
    }));
    expect(links.map((link) => link.href)).toEqual(expectedLinks);
    for (const link of links) expectPublicFile(link.href!, publicDir, "https://icons.test/app/");

    expect(links).toContainEqual({ rel: "icon", href: "icon.svg", type: "image/svg+xml", sizes: undefined });
    expect(links).toContainEqual({ rel: "icon", href: "favicon-32.png", type: "image/png", sizes: "32x32" });
    expect(links).toContainEqual({ rel: "apple-touch-icon", href: "apple-touch-icon.png", type: undefined, sizes: "180x180" });
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />');
    expect(html).toContain(`<meta name="apple-mobile-web-app-title" content="${app.appleTitle}" />`);

    const manifest = JSON.parse(readFileSync(join(publicDir, "manifest.webmanifest"), "utf8")) as Manifest;
    expect(manifest.icons).toEqual([
      { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
      { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ]);
    for (const icon of manifest.icons) {
      expectPublicFile(icon.src, publicDir, "https://icons.test/app/manifest.webmanifest");
    }
    const themeColor = /<meta name="theme-color" content="([^"]+)" media="\(prefers-color-scheme: dark\)"/.exec(html)?.[1];
    expect(themeColor).toBe(manifest.theme_color);
  });

  test(`${app.name} PNG icon IHDR dimensions match the declared sizes`, () => {
    for (const [filename, size] of Object.entries(pngSizes)) {
      const png = readFileSync(join(publicDir, filename));
      expect(png.subarray(0, 8)).toEqual(pngSignature);
      expect(png.toString("ascii", 12, 16)).toBe("IHDR");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    }
  });
}

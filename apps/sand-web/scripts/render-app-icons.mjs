import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { BRAND_BACKGROUND, brandIconSvg } from "../../../packages/ui-session/src/components/brand.tsx";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const apps = [
  { name: "sand-web", mark: "sand" },
];
const variants = [
  { filename: "apple-touch-icon.png", size: 180, opaque: true },
  { filename: "icon-192.png", size: 192, opaque: false },
  { filename: "icon-512.png", size: 512, opaque: false },
  { filename: "icon-maskable-512.png", size: 512, opaque: true },
  { filename: "favicon-32.png", size: 32, opaque: false },
];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const app of apps) {
    const publicDir = join(repo, "apps", app.name, "public");
    const svg = brandIconSvg(app.mark);
    await writeFile(join(publicDir, "icon.svg"), svg);
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    for (const variant of variants) {
      const output = join(publicDir, variant.filename);
      await page.setViewportSize({ width: variant.size, height: variant.size });
      await page.setContent(`<!doctype html><html><head><style>html,body{width:100%;height:100%;margin:0;background:${variant.opaque ? BRAND_BACKGROUND : "transparent"};}body{display:grid;place-items:center;}img{display:block;width:100%;height:100%;}</style></head><body><img alt="" src="${src}"></body></html>`);
      await page.waitForFunction(() => document.images[0]?.complete && document.images[0].naturalWidth > 0);
      await page.screenshot({ path: output, type: "png", omitBackground: !variant.opaque });
      console.log(`${app.name}/public/${variant.filename} (${variant.size}x${variant.size})`);
    }
  }

  const sections = [];
  for (const app of apps) {
    const images = [];
    for (const variant of variants) {
      const path = join(repo, "apps", app.name, "public", variant.filename);
      const png = await readFile(path);
      images.push(`<figure><img src="data:image/png;base64,${png.toString("base64")}" alt=""><figcaption>${variant.filename}</figcaption></figure>`);
    }
    sections.push(`<h2>${app.name}</h2><section>${images.join("")}</section>`);
  }
  const screenshotDir = join(repo, ".screens");
  await mkdir(screenshotDir, { recursive: true });
  const sheet = await browser.newPage({ viewport: { width: 1400, height: 500 }, deviceScaleFactor: 1 });
  await sheet.setContent(`<!doctype html><html><head><style>body{margin:0;padding:24px;font:14px system-ui,sans-serif;color:#18181b;background:#fff}h1{font-size:20px;margin:0 0 16px}h2{font-size:14px;margin:14px 0 8px}section{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}figure{margin:0;text-align:center}img{display:block;width:100%;height:132px;object-fit:contain;background:#f4f4f5;border-radius:8px}figcaption{padding:5px 0;font-size:11px}</style></head><body><h1>Rendered app icons</h1>${sections.join("")}</body></html>`);
  await sheet.screenshot({ path: join(screenshotDir, "icons.png"), fullPage: true, type: "png" });
  console.log(".screens/icons.png");
} finally {
  await browser.close();
}

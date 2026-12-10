import type { FeedView } from "../contract/feeds.ts";

/**
 * The client settings of the package feeds of a sandbox (docs/package-feeds.md, section 4.4). For each feed with
 * `configure: true`, Sand writes user-level settings with the real URL of the feed and no credential: the egress
 * layer sends a request on the feed's path to the control plane, which adds the credential. Sand writes only between
 * its markers; the rest of each file stays. A file that Sand cannot read as expected stays as it is.
 */

const HOME = "/state/home";
/** The user-level NuGet settings on Linux. */
export const NUGET_CONFIG_PATH = `${HOME}/.nuget/NuGet/NuGet.Config`;
/** The user-level npm settings. */
export const NPMRC_PATH = `${HOME}/.npmrc`;

const XML_BEGIN = "<!-- sand:feeds:begin -->";
const XML_END = "<!-- sand:feeds:end -->";
const INI_BEGIN = "# sand:feeds:begin";
const INI_END = "# sand:feeds:end";

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Replace the text between the markers (the markers too) with `block`, or remove it when `block` is empty. Null: no markers. */
function replaceBlock(text: string, begin: string, end: string, block: string): string | null {
  const start = text.indexOf(begin);
  const stop = text.indexOf(end, start);
  if (start === -1 || stop === -1) return null;
  let lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (text.slice(lineStart, start).trim() !== "") lineStart = start;
  let after = stop + end.length;
  if (text[after] === "\r") after++;
  if (text[after] === "\n") after++;
  return text.slice(0, lineStart) + block + text.slice(after);
}

/**
 * The NuGet settings with the NuGet feeds to configure in `packageSources`, or null: Sand leaves the file as it is
 * (no change, or a file that has no `</configuration>`).
 */
export function nugetConfig(current: string, feeds: FeedView[]): string | null {
  const nuget = feeds.filter((feed) => feed.configure && feed.kind === "nuget");
  const block = nuget.length === 0
    ? ""
    : `    ${XML_BEGIN}\n${nuget.map((feed) => `    <add key="${xml(feed.name)}" value="${xml(feed.url)}" protocolVersion="3" />\n`).join("")}    ${XML_END}\n`;
  const replaced = replaceBlock(current, XML_BEGIN, XML_END, block);
  if (replaced !== null) return replaced === current ? null : replaced;
  if (!block) return null;
  if (!current.trim()) {
    return `<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n${block}  </packageSources>\n</configuration>\n`;
  }
  const sources = current.indexOf("</packageSources>");
  if (sources !== -1) {
    const lineStart = current.lastIndexOf("\n", sources - 1) + 1;
    const at = current.slice(lineStart, sources).trim() === "" ? lineStart : sources;
    return current.slice(0, at) + block + current.slice(at);
  }
  // An empty element `<packageSources />` or none: Sand adds its own element only when there is none.
  if (/<packageSources\b/.test(current)) return null;
  const end = current.lastIndexOf("</configuration>");
  if (end === -1) return null;
  return `${current.slice(0, end)}  <packageSources>\n${block}  </packageSources>\n${current.slice(end)}`;
}

/**
 * The npm settings with the npm feeds to configure: `@<scope>:registry=<url>` for each scope of a feed, else
 * `registry=<url>` (only the first such feed). `audit=false` when the default registry is a feed with a credential:
 * an audit is a POST, and the feed route forwards only GET and HEAD. Null: no change.
 */
export function npmrc(current: string, feeds: FeedView[]): string | null {
  const npm = feeds.filter((feed) => feed.configure && feed.kind === "npm");
  const lines: string[] = [];
  let registry: FeedView | null = null;
  for (const feed of npm) {
    const scopes = feed.scopes ?? [];
    if (scopes.length > 0) {
      for (const scope of scopes) lines.push(`${scope}:registry=${feed.url}`);
    } else if (!registry) {
      registry = feed;
      lines.push(`registry=${feed.url}`);
    }
  }
  if (registry && registry.credential.owner !== "public") lines.push("audit=false");
  const block = lines.length === 0 ? "" : `${INI_BEGIN}\n${lines.join("\n")}\n${INI_END}\n`;
  const replaced = replaceBlock(current, INI_BEGIN, INI_END, block);
  if (replaced !== null) return replaced === current ? null : replaced;
  if (!block) return null;
  // At the end: a later key wins in npm settings.
  return current ? `${current.endsWith("\n") ? current : `${current}\n`}${block}` : block;
}

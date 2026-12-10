// The rule for links in the transcript. No DOM and no framework code: the tests of the repository root import it.

/**
 * A link to a different origin (for example a GitHub pull request or compare page) opens in a new tab, thus the
 * app stays open. A link inside the app stays in the same tab.
 */
export function isExternalHref(href: string, origin: string): boolean {
  try {
    const url = new URL(href, origin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== origin;
  } catch {
    return false;
  }
}

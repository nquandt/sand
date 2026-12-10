// Sanitize the HTML of a docs page (lib/docs.ts renderDoc) in the browser.
import DOMPurify from "dompurify";

/**
 * The pages come from the repository. DOMPurify still removes scripts and event attributes. SANITIZE_DOM is off, so
 * that DOMPurify keeps heading ids such as "images" (the name of a document property).
 */
export function sanitizeDocHtml(html: string): string {
  return DOMPurify.sanitize(html, { SANITIZE_DOM: false, ADD_ATTR: ["data-doc", "data-hash"] });
}

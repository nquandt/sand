/**
 * Remove credentials from a text that a person can see: an error text of a provider, a harness, or a startup step of a
 * sandbox. The patterns keep the name of a header or a field and remove its value. Redaction by pattern does not find
 * each secret: the callers keep the texts short and do not record command output of the person.
 */
const SECRETS: [RegExp, string][] = [
  // A URL with a user and a password (a Git remote with a token). First: "x-access-token:" is not a field name.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@"],
  // A header or a JSON field with a credential: keep the name, remove the value (with its scheme: "Bearer x").
  [/("?(?:authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|cookie|set-cookie|password|secret)"?\s*[:=]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic|token)\s+[^\s,;}]+|[^\s,;}]+)/gi, "$1[redacted]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // GitHub tokens and the Copilot session token.
  [/\b(?:gh[opusr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[redacted]"],
  [/\btid=[^\s"']+/g, "[redacted]"],
  // A JWT.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
];

/** The text with the credentials replaced by "[redacted]". The length does not change otherwise. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  return out;
}

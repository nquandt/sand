// The token usage of a session: one fold over the `usage` events of the log. The control plane folds the full log
// for the snapshot, and the client folds the stream events after the snapshot with the same function. Thus a page
// that opens late shows the same totals as a page that was open from the start.

/** The data of one `usage` event of the log (the contract `usage` adapter event). */
export interface UsageEventData {
  scope?: "call" | "turn" | "session" | string;
  /** `provider/model` (omp) or the model ID (Claude). */
  model?: string;
  /** The input tokens that did not come from the cache (pi-ai and the Anthropic API report them apart). */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  contextUsed?: number;
  contextSize?: number;
}

/** The token counts of a sum. A field with no value: no event reported it. */
export interface TokenCounts {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * The fold state. It is JSON, because the snapshot of the control plane sends it (`usage` of the snapshot).
 * The requests are the "call" events (omp: one for each model request, subagents included) and the "turn" events
 * (Claude: one for each turn). A "session" event (omp `get_session_stats`) is a total of the harness; the totals use
 * it only when the log has no request event.
 */
export interface UsageTotals {
  /** The request events ("call" or "turn") with token numbers. */
  requests: number;
  tokens: TokenCounts;
  /** The sum of the list prices of the requests with a price. Subscription requests count 0, as in `sand usage`. */
  costUsd?: number;
  /** The requests of a subscription provider (GitHub Copilot): no list price. */
  subscriptionRequests: number;
  /** The requests that reported tokens but no cost (and are not of a subscription). */
  unpricedRequests: number;
  /** The last "session" total of the harness. */
  session?: TokenCounts & { costUsd?: number; model?: string };
  contextUsed?: number;
  contextSize?: number;
}

/** The providers that sell a subscription, not tokens. `sand usage` shows their requests at 0.00 list USD. */
export const SUBSCRIPTION_PROVIDERS: readonly string[] = ["github-copilot"];

/** True when the model (`provider/model`) is of a subscription provider. */
export function isSubscriptionModel(model: string | undefined): boolean {
  if (!model) return false;
  const slash = model.indexOf("/");
  return slash > 0 && SUBSCRIPTION_PROVIDERS.includes(model.slice(0, slash));
}

export function emptyUsageTotals(): UsageTotals {
  return { requests: 0, tokens: {}, subscriptionRequests: 0, unpricedRequests: 0 };
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const add = (now: number | undefined, value: number | undefined): number | undefined =>
  value === undefined ? now : (now ?? 0) + value;

/** Add one `usage` event to the totals. It does not change `totals`; it returns new totals. */
export function addUsageEvent(totals: UsageTotals, event: UsageEventData): UsageTotals {
  const next: UsageTotals = { ...totals, tokens: { ...totals.tokens } };
  const contextUsed = finite(event.contextUsed);
  const contextSize = finite(event.contextSize);
  if (contextUsed !== undefined) next.contextUsed = contextUsed;
  if (contextSize !== undefined) next.contextSize = contextSize;
  const counts: TokenCounts = {};
  const input = finite(event.inputTokens);
  const output = finite(event.outputTokens);
  const cacheRead = finite(event.cacheReadTokens);
  const cacheWrite = finite(event.cacheWriteTokens);
  if (input !== undefined) counts.input = input;
  if (output !== undefined) counts.output = output;
  if (cacheRead !== undefined) counts.cacheRead = cacheRead;
  if (cacheWrite !== undefined) counts.cacheWrite = cacheWrite;
  const cost = finite(event.costUsd);
  const hasTokens = Object.keys(counts).length > 0;

  if (event.scope === "session") {
    // A total of the harness: it replaces the last one. A context-only event (no tokens) keeps it.
    if (hasTokens || cost !== undefined) {
      next.session = { ...counts, ...(cost !== undefined ? { costUsd: cost } : {}), ...(event.model ? { model: event.model } : {}) };
    }
    return next;
  }
  if (event.scope !== "call" && event.scope !== "turn") return next;
  if (!hasTokens && cost === undefined) return next;
  next.requests += 1;
  next.tokens = {
    ...next.tokens,
    ...defined("input", add(next.tokens.input, counts.input)),
    ...defined("output", add(next.tokens.output, counts.output)),
    ...defined("cacheRead", add(next.tokens.cacheRead, counts.cacheRead)),
    ...defined("cacheWrite", add(next.tokens.cacheWrite, counts.cacheWrite)),
  };
  if (isSubscriptionModel(event.model)) {
    // Same rule as the gateway rows of `sand usage`: a subscription request has no list price.
    next.subscriptionRequests += 1;
    next.costUsd = next.costUsd ?? 0;
  } else if (cost !== undefined) {
    next.costUsd = (next.costUsd ?? 0) + cost;
  } else {
    next.unpricedRequests += 1;
  }
  return next;
}

function defined<K extends keyof TokenCounts>(key: K, value: number | undefined): Partial<TokenCounts> {
  return value === undefined ? {} : { [key]: value };
}

/** Fold a list of `usage` events, the oldest first. */
export function sumUsageEvents(events: Iterable<UsageEventData>, from: UsageTotals = emptyUsageTotals()): UsageTotals {
  let totals = from;
  for (const event of events) totals = addUsageEvent(totals, event);
  return totals;
}

/** What the UI shows. Each token field with no value: the harness did not report it ("not reported"). */
export interface Usage {
  /** "requests": the sum of the model requests of the session. "harness": the session total of the harness. "none": no numbers. */
  source: "requests" | "harness" | "none";
  /** The model requests (omp) or turns (Claude) in the sum. 0 with the source "harness" or "none". */
  requests: number;
  /** All input tokens of the session: the uncached input, the cache reads, and the cache writes. */
  inputTokens?: number;
  /** The part of `inputTokens` that came from the prompt cache (cache read). */
  cachedInputTokens?: number;
  /** The part of `inputTokens` that was written to the prompt cache. */
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** The cost at the list price, in USD. Subscription requests count 0, as in `sand usage`. No value: not reported. */
  costUsd?: number;
  /** The requests of a subscription (GitHub Copilot). They have no list price. */
  subscriptionRequests: number;
  /** The requests with no cost reported (not of a subscription). The cost does not include them. */
  unpricedRequests: number;
  contextUsed?: number;
  contextSize?: number;
}

export const EMPTY_USAGE: Usage = { source: "none", requests: 0, subscriptionRequests: 0, unpricedRequests: 0 };

function inputOf(tokens: TokenCounts): number | undefined {
  if (tokens.input === undefined && tokens.cacheRead === undefined && tokens.cacheWrite === undefined) return undefined;
  return (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
}

/** The UI view of the totals. */
export function usageView(totals: UsageTotals): Usage {
  const context = {
    ...(totals.contextUsed !== undefined ? { contextUsed: totals.contextUsed } : {}),
    ...(totals.contextSize !== undefined ? { contextSize: totals.contextSize } : {}),
  };
  const fromRequests = totals.requests > 0;
  const session = totals.session;
  if (!fromRequests && !session) return { ...EMPTY_USAGE, ...context };
  const tokens: TokenCounts = fromRequests ? totals.tokens : session!;
  const view: Usage = {
    source: fromRequests ? "requests" : "harness",
    requests: totals.requests,
    subscriptionRequests: totals.subscriptionRequests,
    unpricedRequests: totals.unpricedRequests,
    ...context,
  };
  const input = inputOf(tokens);
  if (input !== undefined) view.inputTokens = input;
  if (tokens.cacheRead !== undefined) view.cachedInputTokens = tokens.cacheRead;
  if (tokens.cacheWrite !== undefined) view.cacheWriteTokens = tokens.cacheWrite;
  if (tokens.output !== undefined) view.outputTokens = tokens.output;
  if (fromRequests) {
    if (totals.costUsd !== undefined) view.costUsd = totals.costUsd;
  } else if (isSubscriptionModel(session!.model)) {
    view.costUsd = 0;
  } else if (session!.costUsd !== undefined) {
    view.costUsd = session!.costUsd;
  }
  return view;
}

/** A token count in short form: 950, 12.3k, 450k, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0) + "k";
  return (n / 1_000_000).toFixed(1) + "M";
}

const NOT_REPORTED = "not reported";

/** The cost text of the usage: the list price, as `sand usage` ("LIST USD"). */
export function formatUsageCost(u: Usage): string {
  if (u.costUsd === undefined) return NOT_REPORTED;
  const dollars = `$${u.costUsd.toFixed(2)}`;
  if (u.source === "requests" && u.requests > 0 && u.subscriptionRequests === u.requests) {
    return `${dollars} (GitHub Copilot subscription: no list price)`;
  }
  const notes: string[] = [];
  if (u.subscriptionRequests > 0) notes.push(`${u.subscriptionRequests} Copilot subscription requests at $0`);
  if (u.unpricedRequests > 0) notes.push(`${u.unpricedRequests} requests with no cost reported`);
  return `${dollars} at list price${notes.length ? ` (${notes.join("; ")})` : ""}`;
}

/** The rows of the Usage block: label and text. A number that the harness did not report shows "not reported". */
export function usageRows(u: Usage): [string, string][] {
  const tokens = (n: number | undefined) => (n === undefined ? NOT_REPORTED : `${formatTokens(n)} tokens`);
  const covers =
    u.source === "requests" ? `whole session, ${u.requests} model ${u.requests === 1 ? "request" : "requests"}`
    : u.source === "harness" ? "whole session (total of the harness)"
    : "no model request yet";
  return [
    ["Covers", covers],
    ["Input", u.inputTokens === undefined ? NOT_REPORTED : `${formatTokens(u.inputTokens)} tokens (cached included)`],
    ["Cached input", tokens(u.cachedInputTokens)],
    ["Output", tokens(u.outputTokens)],
    ["Cost", formatUsageCost(u)],
  ];
}

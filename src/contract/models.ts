/**
 * The models that a person can select for a chat session (0.9.3): `GET /v1/models?harness=<name>`, and the one
 * default rule of the control plane for new and existing chats.
 */
import { z } from "zod";

export const ModelChoiceEntry = z.object({
  /** "<provider>/<model>": the value of `model` in `CreateSessionBody` and `ConfigureBody`. */
  id: z.string(),
  provider: z.string(),
  label: z.string(),
});
export type ModelChoiceEntry = z.infer<typeof ModelChoiceEntry>;

export const ModelList = z.object({
  harness: z.string(),
  /** The models that the logins of the person can use, grouped by provider in this sequence. */
  models: z.array(ModelChoiceEntry),
  /** For each provider with a login: "account" (the provider gave the list of the account) or "bundled" (the catalog). */
  providers: z.array(z.object({ id: z.string(), source: z.enum(["account", "bundled"]), error: z.string().optional() })),
  /** The model that a new chat uses when the person selects none. Null: no model is available. */
  default: z.string().nullable(),
  /** Why no model is available, and what to do. Only when `models` is empty. */
  error: z.string().optional(),
});
export type ModelList = z.infer<typeof ModelList>;

/**
 * The model part of an id: the part after the last "/", in lower case. Many providers (Anthropic, GitHub Copilot,
 * OpenRouter, LiteLLM, ...) offer the same model, and OMP can report an id with two prefixes, for example
 * "anthropic/anthropic/claude-haiku-4-5" or "anthropic/github-copilot/claude-haiku-4.5".
 */
export function modelName(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1).toLowerCase();
}

/**
 * True for a Claude model before the 5 family, for example "anthropic/claude-sonnet-4-5",
 * "github-copilot/claude-haiku-4.5" or "claude-3-5-sonnet", from any provider. Owner decision 2026-12-01: this is a
 * nudge, not a block. Sand never selects these models as the default (`defaultModel`), but the model lists show
 * them and a person can select them.
 */
export function isOldClaudeModel(id: string): boolean {
  const match = /^claude-(?:(?:opus|sonnet|haiku)-(\d+)|(\d+)(?:[.-]\d+)?-(?:opus|sonnet|haiku))(?![\d])/.exec(modelName(id));
  return match !== null && Number(match[1] ?? match[2]) < 5;
}

/**
 * The models that the control plane prefers as the default, in sequence, when the operator sets no default
 * (`SAND_DEFAULT_MODEL`). A pattern matches the model part (`modelName`). Owner decision 2026-11-30: the
 * order is GPT Luna, Haiku 5.5, Sonnet 5.5, GPT Sol, Opus 5.5; then the other current models.
 */
const PREFERRED = [
  /^gpt-6-luna/, /^claude-haiku-5[.-]5/, /^claude-sonnet-5[.-]5/, /^gpt-6-sol/, /^claude-opus-5[.-]5/,
  /^gpt-6/, /^claude-haiku/, /^claude-sonnet/, /^gpt-5/, /^claude-opus/, /^gemini/,
];

/**
 * The largest context window (tokens) that a model gets in a sandbox (owner decision 2026-12-03). omp keeps the
 * window of a model with a larger window (for example 1M) to this value: its compaction and the context meter of
 * the web app then use it. The control plane can change it with SAND_MAX_CONTEXT_WINDOW ("0": no limit).
 */
export const DEFAULT_MAX_CONTEXT_WINDOW = 400_000;

/** The value of SAND_MAX_CONTEXT_WINDOW: not there or empty is the default; "0" or "off" is no limit (null). */
export function parseMaxContextWindow(value: string | undefined): number | null {
  const text = (value ?? "").trim().toLowerCase();
  if (text === "") return DEFAULT_MAX_CONTEXT_WINDOW;
  if (text === "0" || text === "off") return null;
  const tokens = Number(text.replace(/_/g, "").replace(/k$/, "000"));
  if (!Number.isInteger(tokens) || tokens < 1000) {
    throw new Error(`SAND_MAX_CONTEXT_WINDOW must be a number of tokens (for example 400000 or 400k), or 0 for no limit; not "${value}"`);
  }
  return tokens;
}

/** The number of "/" in an id: an id with fewer prefixes comes first when two providers offer the same model. */
const prefixes = (id: string) => id.split("/").length - 1;

/**
 * The default model:
 * 1. the first of `preferred` (the operator list) that is available;
 * 2. else the first model that matches the built-in preference and is not an old Claude model;
 * 3. else the first available model that is not an old Claude model;
 * 4. else the first available model (only old Claude models: a chat with an old model is better than no chat).
 * In steps 2 and 3, of the ids with the same pattern, the id with the fewest prefixes wins. Null: no model.
 */
export function defaultModel(available: string[], preferred: string[] = []): string | null {
  for (const id of preferred) if (available.includes(id)) return id;
  const current = available.filter((id) => !isOldClaudeModel(id));
  const fewestPrefixes = (ids: string[]) => ids.reduce<string | null>((best, id) => (best === null || prefixes(id) < prefixes(best) ? id : best), null);
  for (const pattern of PREFERRED) {
    const found = fewestPrefixes(current.filter((id) => pattern.test(modelName(id))));
    if (found) return found;
  }
  return fewestPrefixes(current) ?? available[0] ?? null;
}

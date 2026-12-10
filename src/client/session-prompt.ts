import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandError } from "../contract/types.ts";
import { z } from "zod";

const PromptRefSchema = z.object({
  sandboxId: z.string().min(1),
  sessionId: z.string().min(1),
  promptId: z.string().min(1),
  maxTimeMs: z.number().finite().nonnegative().optional(),
  maxTimeExceeded: z.boolean().optional(),
});

/** The latest control-plane prompt sent from this CLI for one sandbox. */
export type SessionPromptRef = z.infer<typeof PromptRefSchema>;

const PromptStateSchema = z.record(z.string(), PromptRefSchema);

function promptStatePath(home: string, sandboxId: string): string {
  return join(home, "session-prompts", `${encodeURIComponent(sandboxId)}.json`);
}

function writePromptState(home: string, prompt: SessionPromptRef): void {
  const path = promptStatePath(home, prompt.sandboxId);
  const dir = join(home, "session-prompts");
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(prompt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function migrateLegacyState(home: string, sandboxId: string): void {
  const legacy = join(home, "session-prompts.json");
  if (!existsSync(legacy)) return;
  let state: Record<string, SessionPromptRef>;
  try {
    state = PromptStateSchema.parse(JSON.parse(readFileSync(legacy, "utf8")));
    for (const [key, prompt] of Object.entries(state)) {
      if (key !== prompt.sandboxId) throw new Error(`saved sandbox ID does not match key ${key}`);
    }
  } catch (error) {
    throw invalidState(sandboxId, legacy, error);
  }
  for (const prompt of Object.values(state)) {
    const path = promptStatePath(home, prompt.sandboxId);
    if (!existsSync(path)) writePromptState(home, prompt);
  }
  rmSync(legacy, { force: true });
}

function invalidState(sandboxId: string, path: string, cause: unknown): SandError {
  return new SandError("invalid", `the saved prompt state for sandbox "${sandboxId}" is corrupt at ${path}; remove that file to continue (${cause instanceof Error ? cause.message : String(cause)})`);
}


/** The latest control-plane prompt sent from this CLI for one sandbox. */
export function lastSessionPrompt(home: string, sandboxId: string): SessionPromptRef | null {
  let path = promptStatePath(home, sandboxId);
  if (!existsSync(path)) {
    migrateLegacyState(home, sandboxId);
    path = promptStatePath(home, sandboxId);
  }
  if (!existsSync(path)) return null;
  try {
    const ref = PromptRefSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (ref.sandboxId !== sandboxId) throw new Error("saved sandbox ID does not match the file name");
    return ref;
  } catch (error) {
    throw invalidState(sandboxId, path, error);
  }
}

/** The newest user prompt in a session snapshot; used when another client created the first prompt. */
export function latestUserPromptId(items: readonly { kind: string; promptId?: string }[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (item.kind === "user_message" && item.promptId) return item.promptId;
  }
  return null;
}

export function rememberSessionPrompt(home: string, prompt: SessionPromptRef): void {
  migrateLegacyState(home, prompt.sandboxId);
  writePromptState(home, prompt);
}

export function clearSessionPrompt(home: string, sandboxId: string): void {
  migrateLegacyState(home, sandboxId);
  rmSync(promptStatePath(home, sandboxId), { force: true });
}

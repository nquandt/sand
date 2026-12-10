/**
 * The extra instructions of a sandbox (`instructions` of `POST /v1/sessions`, docs/agent-host.md, section 11).
 *
 * The control plane writes them at each prepare (create, start, new compute) between two marks into the global
 * instruction file of each harness:
 * - omp reads `~/.omp/agent/AGENTS.md` (its user-scope context file, `getAgentDir()/AGENTS.md`) at each session start.
 * - claude reads `~/.claude/CLAUDE.md` (its user memory).
 * The rest of each file stays the same: the hint of sand (`<!-- sand:begin -->`) and the text of the person.
 */
import { SandError } from "../contract/types.ts";
import { HINT_PATHS } from "../client/handoff.ts";

export const INSTRUCTIONS_BEGIN = "<!-- sand:instructions:begin -->";
export const INSTRUCTIONS_END = "<!-- sand:instructions:end -->";

/** The files: `~/.claude/CLAUDE.md` and `~/.omp/agent/AGENTS.md`. */
export const INSTRUCTIONS_PATHS = HINT_PATHS;

/**
 * The text of an instruction file with the instructions between the marks: they replace an old block, or they go at
 * the end. Null instructions: the old block goes away.
 */
export function withInstructions(text: string, instructions: string | null): string {
  let rest = text;
  const start = rest.indexOf(INSTRUCTIONS_BEGIN);
  const end = rest.indexOf(INSTRUCTIONS_END);
  if (start !== -1 && end > start) {
    let after = end + INSTRUCTIONS_END.length;
    if (rest[after] === "\n") after++;
    rest = rest.slice(0, start) + rest.slice(after);
    // The blank line before a block at the end goes with it: a new block puts it back.
    if (after >= text.length) rest = rest.replace(/\n\n+$/, "\n");
  }
  if (instructions === null || instructions.trim() === "") return rest;
  // The marks cannot be in the text: the next write must find the end of this block.
  const clean = instructions.replaceAll(INSTRUCTIONS_BEGIN, "").replaceAll(INSTRUCTIONS_END, "");
  const body = clean.endsWith("\n") ? clean : `${clean}\n`;
  const block = `${INSTRUCTIONS_BEGIN}\n${body}${INSTRUCTIONS_END}\n`;
  if (!rest) return block;
  return `${rest.endsWith("\n") ? rest : `${rest}\n`}\n${block}`;
}

/** The part of a sandbox that this module uses. */
export interface InstructionFiles {
  putFile(path: string, data: Uint8Array, mode?: number): Promise<void>;
  getFile(path: string): Promise<Uint8Array>;
}

/** Write the instructions into the instruction file of each harness. The paths that changed. */
export async function writeInstructions(files: InstructionFiles, instructions: string | null): Promise<string[]> {
  const changed: string[] = [];
  for (const path of INSTRUCTIONS_PATHS) {
    let current = "";
    try {
      current = new TextDecoder().decode(await files.getFile(path));
    } catch (error) {
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    const next = withInstructions(current, instructions);
    if (next === current) continue;
    await files.putFile(path, new TextEncoder().encode(next), 0o644);
    changed.push(path);
  }
  return changed;
}

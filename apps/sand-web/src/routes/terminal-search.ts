// The search of the terminal pages. Its own module: the router reads it, and the terminal page loads as its own chunk.
import type { TerminalCommand } from "@sand/client-core/types.ts";

export interface TerminalSearch { command?: TerminalCommand }

export const validateTerminalSearch = (s: Record<string, unknown>): TerminalSearch =>
  s.command === "agent" || s.command === "shell" ? { command: s.command } : {};

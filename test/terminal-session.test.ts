import { expect, test } from "bun:test";
import { TerminalSession, type TerminalPeer } from "../src/control/terminal.ts";
import type { Link, LinkStream } from "../src/control/link.ts";
import type { SandboxEntry } from "../src/control/store.ts";
import { FrameReader } from "../src/link/frames.ts";

/** A fake link: it keeps the start frame that the session sends to the sandbox. */
function setup(command: string[] | null) {
  const starts: { argv: string[] }[] = [];
  const reader = new FrameReader();
  const link: Link = {
    endpoint: "control",
    open: async (): Promise<LinkStream> => ({
      write: (data) => {
        for (const f of reader.push(data)) if (f.kind === "s") starts.push(JSON.parse(new TextDecoder().decode(f.data)));
      },
      close: () => {},
    }),
  };
  const output: string[] = [];
  const errors: string[] = [];
  const peer: TerminalPeer = {
    binary: (data) => output.push(new TextDecoder().decode(data)),
    text: (message) => { if (message.type === "error") errors.push(message.message); },
    close: () => {},
  };
  const entry = { name: "box", endpoint: "sandbox", command } as unknown as SandboxEntry;
  return { session: new TerminalSession(link, entry, peer), starts, output, errors };
}

const start = (command: string) => JSON.stringify({ type: "start", command, cols: 80, rows: 24 });

test("the agent terminal opens the agent command", async () => {
  const t = setup(["omp"]);
  await t.session.message(start("agent"));
  expect(t.starts[0]?.argv).toEqual(["omp"]);
  expect(t.output).toEqual([]);
  expect(t.errors).toEqual([]);
});

test("the agent terminal of a sandbox with no agent session opens a shell with a note", async () => {
  const t = setup(null);
  await t.session.message(start("agent"));
  expect(t.starts[0]?.argv).toEqual(["bash", "-l"]);
  expect(t.output.join("")).toContain("has no agent session, so this is a shell");
  expect(t.errors).toEqual([]);
});

test("the shell terminal opens a shell with no note", async () => {
  const t = setup(["omp"]);
  await t.session.message(start("shell"));
  expect(t.starts[0]?.argv).toEqual(["bash", "-l"]);
  expect(t.output).toEqual([]);
});

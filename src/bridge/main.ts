#!/usr/bin/env bun
/**
 * sand-bridge: the program in a sandbox that runs one chat session (docs/ui-architecture.md, sections 7 and 8).
 * `bun build --compile` makes it one file. The base image has it in /usr/local/bin.
 *
 *   sand-bridge --session <id> [--harness omp] [--cwd <folder>] [--state <folder>] [--token-file <file>] [-- <harness arguments>]
 *
 * - The token file has two lines: the address of the control plane, and the sandbox token or "outside"
 *   (`sand` writes it, see src/client/gateway.ts). With "outside", the egress proxy adds the token.
 * - The spool and the state are in `<state>/<session id>`. Default state folder: /state/sand/bridge.
 * - SAND_BRIDGE_OMP: the omp command, as JSON (a list). sand-bridge-start sets it to the OMP of the release. Default: ["omp"].
 *
 * The exit code: 0 after shutdown or expiration of the reconnect window, 2 when the control plane refuses the bridge, 1 for other errors.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { WORKSPACE_DIR } from "../contract/types.ts";
import { homedir } from "node:os";
import { Bridge, BridgeRefused } from "./bridge.ts";
import { Checkpointer } from "./checkpoint.ts";
import { NativeMirror } from "./mirror.ts";
import { OmpChatAdapter } from "./omp.ts";
import { discoverRepos } from "./repos.ts";
import { restore } from "./restore.ts";
import { Spool } from "./spool.ts";

const DEFAULT_TOKEN_FILE = "/state/home/.sand/token";
const DEFAULT_STATE = "/state/sand/bridge";
/** The image recipe number (IMAGE_VERSION_PATH in src/version.ts; that file imports package.json, which the image build does not have). */
const IMAGE_VERSION_PATH = "/etc/sand-image";
/** The release build (scripts/build-release.ts) puts the version here. The bridge of the image has none. */
const BRIDGE_VERSION: string | null = process.env.SAND_BRIDGE_VERSION || null;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      session: { type: "string" },
      harness: { type: "string", default: "omp" },
      cwd: { type: "string" },
      state: { type: "string", default: DEFAULT_STATE },
      "token-file": { type: "string", default: DEFAULT_TOKEN_FILE },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help || !values.session) {
    console.error("usage: sand-bridge --session <id> [--harness omp] [--cwd <folder>] [--state <folder>] [--token-file <file>] [-- <harness arguments>]");
    return values.help ? 0 : 1;
  }
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(values.session)) {
    console.error("sand-bridge: the session ID has characters that are not permitted");
    return 1;
  }
  if (values.harness !== "omp") {
    console.error(`sand-bridge: no chat adapter for the harness "${values.harness}"; the adapters are: omp`);
    return 1;
  }
  const [baseUrl, token] = readFileSync(values["token-file"]!, "utf8").split("\n").map((line) => line.trim());
  if (!baseUrl || !token) {
    console.error(`sand-bridge: ${values["token-file"]} must have the address and the token`);
    return 1;
  }
  const spool = Spool.open(join(values.state!, values.session));
  const home = process.env.HOME || homedir();
  const image = existsSync(IMAGE_VERSION_PATH) ? readFileSync(IMAGE_VERSION_PATH, "utf8").trim() || null : null;
  // The native files go outside the sandbox (docs/session-state.md). The adapter is set below, before any sync.
  let adapterRef: OmpChatAdapter | undefined;
  let bridgeRef: Bridge | undefined;
  const mirror = new NativeMirror({
    home,
    prefix: () => spool.restore.from,
    roots: () => adapterRef?.nativeFiles() ?? [],
    put: (key, offset, data) => bridgeRef!.putFile(key, offset, data),
    statePath: join(spool.folder, "mirror.json"),
  });
  // The checkpoints of the workspace (docs/session-state.md, section 3).
  const tempDir = join(spool.folder, "tmp");
  mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const checkpointer = new Checkpointer({
    workspace: WORKSPACE_DIR,
    put: (key, offset, data, total) => bridgeRef!.putFile(key, offset, data, total),
    post: (manifest) => bridgeRef!.postCheckpoint(manifest),
    mirror,
    bridgeSeq: () => spool.bridgeSeq,
    statePath: join(spool.folder, "checkpoint.json"),
    tempDir,
    harnessVersion: () => adapterRef?.harnessVersion ?? null,
    image: () => image,
  });
  const bridge = new Bridge({
    baseUrl, token: token === "outside" ? null : token, sessionId: values.session, spool, mirror, checkpointer,
    repos: () => discoverRepos([WORKSPACE_DIR, ...(values.cwd ? [values.cwd] : [])]),
    bridgeVersion: BRIDGE_VERSION,
    image,
  });
  bridgeRef = bridge;
  // A new spool: the session can have a checkpoint from an earlier sandbox (docs/session-state.md, section 5).
  if (!spool.restore.checked && spool.bridgeSeq === 0 && !spool.native) {
    try {
      await restoreSession(bridge, spool, { workspace: WORKSPACE_DIR, home, tempDir, image });
    } catch (error) {
      console.error(`sand-bridge: ${error instanceof Error ? error.message : String(error)}`);
      return error instanceof BridgeRefused ? 2 : 1;
    }
  }
  // After the restore: the process number of a restored session counts after the process of the last bridge.
  const command = process.env.SAND_BRIDGE_OMP ? (JSON.parse(process.env.SAND_BRIDGE_OMP) as string[]) : ["omp"];
  // E6: the question route of the session, before each start of omp (the route `off` removes the `ask` tool).
  const adapter = new OmpChatAdapter(bridge, {
    command, args: positionals, cwd: values.cwd ?? process.cwd(), process: spool.process + 1,
    harnessSettings: () => bridge.getHarnessSettings(), stateDir: spool.folder,
  });
  bridge.adapter = adapter;
  adapterRef = adapter;
  // The harness starts before the first prompt, thus the control plane gets the native session and the models early.
  try {
    await adapter.start({ resume: spool.native });
    spool.process = adapter.processNumber;
  } catch (error) {
    console.error(`sand-bridge: the harness did not start: ${error instanceof Error ? error.message : String(error)}; the first prompt tries again`);
  }
  const stop = () => {
    bridge.stop();
    void adapter.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await bridge.run();
  } catch (error) {
    if (error instanceof BridgeRefused) {
      console.error(`sand-bridge: ${error.message}`);
      await adapter.stop(`the bridge stopped: ${error.message}`);
      return 2;
    }
    throw error;
  }
  await adapter.stop(bridge.stopReason ?? undefined);
  // The last checkpoint (it copies the native files first), at most 60 seconds.
  await Promise.race([bridge.checkpoint("stop").catch(() => null), Bun.sleep(60_000)]);
  return 0;
}

/** Ask for the restore plan (with retries for 5 minutes) and restore. The spool records the result. */
async function restoreSession(bridge: Bridge, spool: Spool, options: { workspace: string; home: string; tempDir: string; image: string | null }): Promise<void> {
  const until = Date.now() + 5 * 60_000;
  let wait = 1_000;
  for (;;) {
    try {
      const plan = await bridge.getRestorePlan();
      if (!plan) return spool.restored(null, null);
      const result = await restore({
        ...options, plan, download: (key, dest) => bridge.getFile(key, dest), log: (line) => console.error(`sand-bridge: ${line}`),
      });
      if (result.checkpointId && plan.native) spool.native = plan.native;
      if (plan.process !== null && plan.process > spool.process) spool.process = plan.process;
      spool.restored(result.checkpointId, result.note);
      if (result.checkpointId) {
        const message = result.problems.length
          ? `Sand restored the checkpoint with ${result.problems.length} problems: ${result.problems.slice(0, 3).join("; ")}`
          : "Sand restored the session from its last checkpoint.";
        bridge.events([{ promptId: null, event: { type: "notice", level: result.problems.length ? "warning" : "info", message } }]);
      }
      return;
    } catch (error) {
      if (error instanceof BridgeRefused) throw error;
      if (Date.now() > until) throw new Error(`the restore failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      console.error(`sand-bridge: the restore plan is not available (${error instanceof Error ? error.message : String(error)}); trying again`);
      await Bun.sleep(wait);
      wait = Math.min(wait * 2, 30_000);
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`sand-bridge: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      process.exit(1);
    },
  );
}

export { main };

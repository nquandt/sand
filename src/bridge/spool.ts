/**
 * The spool of the bridge (docs/ui-architecture.md, section 7): the durable events that the control plane did not
 * acknowledge, and the small state that the bridge keeps over its own restarts. The files are in one folder,
 * normally `/state/sand/bridge/<session ID>`, thus a stop and a start of the sandbox keep them.
 *
 * - `spool.jsonl`: one event for each line, in the sequence of `bridgeSeq`. The bridge appends a line before it sends
 *   the event. After an `ack`, it writes the file again with only the events after the ack.
 * - `state.json`: the last `bridgeSeq`, the last ack, the prompt IDs that the bridge started, the number of the last
 *   harness process, and the native session.
 * - At most 64 MiB of unacknowledged events are kept. Filling the spool stops the bridge and harness rather than
 *   dropping an event or growing storage without a bound.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdapterEvent, NativeHandle } from "../contract/session.ts";
import type { TaggedEvent } from "./adapter.ts";

export interface SpoolEntry {
  bridgeSeq: number;
  promptId?: string;
  event: AdapterEvent;
}

interface SpoolState {
  bridgeSeq: number;
  acked: number;
  known: string[];
  process: number;
  native?: NativeHandle;
  /** The bridge asked for the restore plan (docs/session-state.md, section 5). */
  restoreChecked?: boolean;
  /** The checkpoint of the restore: the mirror puts the `.jsonl` files under this key prefix. */
  restoredFrom?: string;
  /** The note of the restore, for the text of the next prompt. */
  restoreNote?: string;
}

/** The bridge keeps this number of prompt IDs. A `prompt.start` again comes only for the prompt in progress. */
const KNOWN_LIMIT = 500;
/** The bound for durable events not yet acknowledged by the control plane. */
const MAX_PENDING_BYTES = 64 * 1024 * 1024;

export class Spool {
  entries: SpoolEntry[] = [];
  private state: SpoolState = { bridgeSeq: 0, acked: 0, known: [], process: 0 };
  private known = new Set<string>();
  private pendingBytes = 0;
  private readonly spoolPath: string;
  private readonly statePath: string;

  private constructor(readonly folder: string) {
    this.spoolPath = join(folder, "spool.jsonl");
    this.statePath = join(folder, "state.json");
  }

  /** Open the spool in a folder. Make the folder if it does not exist. */
  static open(folder: string): Spool {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const spool = new Spool(folder);
    if (existsSync(spool.statePath)) {
      spool.state = { ...spool.state, ...(JSON.parse(readFileSync(spool.statePath, "utf8")) as Partial<SpoolState>) };
    }
    if (existsSync(spool.spoolPath)) {
      if (statSync(spool.spoolPath).size > MAX_PENDING_BYTES) throw new Error("the unacknowledged event spool exceeds 64 MiB");
      for (const line of readFileSync(spool.spoolPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let entry: SpoolEntry;
        try {
          entry = JSON.parse(line) as SpoolEntry;
        } catch {
          // A line that a crash cut. The event after it cannot exist, because the bridge appends in sequence.
          break;
        }
        if (entry.bridgeSeq <= spool.state.acked) continue;
        const bytes = Buffer.byteLength(line) + 1;
        if (spool.pendingBytes + bytes > MAX_PENDING_BYTES) throw new Error("the unacknowledged event spool exceeds 64 MiB");
        spool.pendingBytes += bytes;
        spool.entries.push(entry);
      }
    }
    // A crash can come after the append and before the state. The spool then has the last number.
    const last = spool.entries.at(-1)?.bridgeSeq ?? 0;
    spool.state.bridgeSeq = Math.max(spool.state.bridgeSeq, last);
    for (const id of spool.state.known) spool.known.add(id);
    return spool;
  }

  get bridgeSeq(): number {
    return this.state.bridgeSeq;
  }

  get acked(): number {
    return this.state.acked;
  }

  /** The number of the last harness process. */
  get process(): number {
    return this.state.process;
  }

  set process(value: number) {
    this.state.process = value;
    this.save();
  }

  get native(): NativeHandle | undefined {
    return this.state.native;
  }

  set native(value: NativeHandle | undefined) {
    this.state.native = value;
    this.save();
  }

  /** The restore state (docs/session-state.md, section 5). */
  get restore(): { checked: boolean; from: string | null; note: string | null } {
    return { checked: !!this.state.restoreChecked, from: this.state.restoredFrom ?? null, note: this.state.restoreNote ?? null };
  }

  /** Record the result of a restore. */
  restored(from: string | null, note: string | null): void {
    this.state.restoreChecked = true;
    if (from) this.state.restoredFrom = from;
    if (note) this.state.restoreNote = note;
    else delete this.state.restoreNote;
    this.save();
  }

  /** Take the restore note: the next prompt gets it, one time. */
  takeRestoreNote(): string | null {
    const note = this.state.restoreNote ?? null;
    if (note) {
      delete this.state.restoreNote;
      this.save();
    }
    return note;
  }

  /** Give the events their numbers and write them to the file. Returns the new entries. */
  add(events: TaggedEvent[]): SpoolEntry[] {
    const added: SpoolEntry[] = [];
    const lines: string[] = [];
    let bytes = 0;
    let bridgeSeq = this.state.bridgeSeq;
    for (const { promptId, event } of events) {
      const entry = { bridgeSeq: ++bridgeSeq, ...(promptId ? { promptId } : {}), event };
      const line = JSON.stringify(entry);
      bytes += Buffer.byteLength(line) + 1;
      if (this.pendingBytes + bytes > MAX_PENDING_BYTES) throw new Error("the pending event spool reached its 64 MiB limit");
      added.push(entry);
      lines.push(line);
    }
    if (!added.length) return added;
    appendFileSync(this.spoolPath, `${lines.join("\n")}\n`, { mode: 0o600 });
    this.pendingBytes += bytes;
    this.state.bridgeSeq = bridgeSeq;
    this.entries.push(...added);
    for (const entry of added) if (entry.event.type === "native.changed") this.state.native = entry.event.native;
    this.save();
    return added;
  }

  /**
   * The control plane has events until `acked`, but this spool never numbered so far. This is a new spool for a
   * session that already has events, for example after a restore into a new sandbox. The control plane skips an
   * event with a number that it already has. Thus the spool continues after `acked`, and gives the events that
   * it holds (the control plane never saw them) new numbers after `acked`.
   */
  adopt(acked: number): void {
    if (acked <= this.state.bridgeSeq) return;
    let next = acked;
    for (const entry of this.entries) entry.bridgeSeq = ++next;
    this.state.bridgeSeq = next;
    this.state.acked = acked;
    const lines = this.entries.map((entry) => JSON.stringify(entry));
    const temp = `${this.spoolPath}.new`;
    writeFileSync(temp, lines.map((line) => `${line}\n`).join(""), { mode: 0o600 });
    renameSync(temp, this.spoolPath);
    this.save();
  }

  /** The control plane stored all events until `seq`. Remove them. */
  ack(seq: number): void {
    if (seq <= this.state.acked) return;
    this.state.acked = Math.min(seq, this.state.bridgeSeq);
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.bridgeSeq > this.state.acked);
    if (this.entries.length !== before) {
      const lines = this.entries.map((entry) => JSON.stringify(entry));
      this.pendingBytes = lines.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0);
      const temp = `${this.spoolPath}.new`;
      writeFileSync(temp, lines.map((line) => `${line}\n`).join(""), { mode: 0o600 });
      renameSync(temp, this.spoolPath);
    }
    this.save();
  }

  knows(promptId: string): boolean {
    return this.known.has(promptId);
  }

  remember(promptId: string): void {
    if (this.known.has(promptId)) return;
    this.known.add(promptId);
    this.state.known.push(promptId);
    while (this.state.known.length > KNOWN_LIMIT) this.known.delete(this.state.known.shift()!);
    this.save();
  }

  private save(): void {
    const temp = `${this.statePath}.new`;
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(temp, this.statePath);
  }
}

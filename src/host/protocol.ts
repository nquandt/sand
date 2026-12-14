/**
 * The protocol `sand/host/1` between the control plane and the local agent on a computer (docs/host-agent.md, section 3).
 * One operation is one bidirectional stream: the request as JSON, then the end of the stream; the reply as JSON, then
 * the end. The list of operations is fixed here, and each schema is strict: there is no field for a Docker argument,
 * a mount, an environment variable or a command.
 */
import { createHmac } from "node:crypto";
import { z } from "zod";
import { NAME_PATTERN } from "../contract/types.ts";

export const HOST_ALPN = "sand/host/1";
/** The largest request or reply, in bytes. */
export const MAX_HOST_MESSAGE = 64 * 1024;
/** The most sandboxes that one agent keeps (not deleted). */
export const MAX_SANDBOXES = 10;
/** The prefix of the token of a computer. */
export const COMPUTER_TOKEN_PREFIX = "cpt_";
/** The label on the spec of each sandbox that an agent made: the ID of the computer. */
export const COMPUTER_LABEL = "sand.computer";

export const COMPUTER_ID = /^cmp_[0-9a-f]{20}$/;
export const SANDBOX_ID = /^sbx_[0-9a-f]{20}$/;
export const ENDPOINT_ID = /^[0-9a-f]{64}$/;
/** An image name: no space, no option text. The agent checks it against its own list too. */
const IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,199}$/;

const SandboxArgs = z.object({ sandboxId: z.string().regex(SANDBOX_ID) }).strict();
const NoArgs = z.object({}).strict();

/** The arguments of each operation. An operation that is not here is refused. */
export const OPERATIONS = {
  ping: NoArgs,
  create: z.object({
    sandboxId: z.string().regex(SANDBOX_ID),
    name: z.string().regex(NAME_PATTERN),
    harness: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    image: z.string().regex(IMAGE).optional(),
  }).strict(),
  start: SandboxArgs,
  stop: SandboxArgs,
  delete: SandboxArgs,
  agent: SandboxArgs,
  revoked: NoArgs,
} as const;

export type HostOp = keyof typeof OPERATIONS;
export type HostArgs<O extends HostOp> = z.infer<(typeof OPERATIONS)[O]>;

export interface PingResult {
  version: string;
  platform: string;
  docker: "ok" | "unavailable";
  sandboxes: number;
}
export interface SandboxResult {
  sandboxId: string;
  state: string;
  endpoint?: string | null;
}
export type HostResult<O extends HostOp> = O extends "ping" ? PingResult : O extends "revoked" ? Record<string, never> : SandboxResult;

export type HostErrorCode = "refused" | "not_found" | "conflict" | "bad_state" | "unavailable" | "backend";
export const HOST_ERROR_CODES: readonly HostErrorCode[] = ["refused", "not_found", "conflict", "bad_state", "unavailable", "backend"];

export type HostReply = { v: 1; ok: true; result: unknown } | { v: 1; ok: false; error: { code: HostErrorCode; message: string } };

/** A refusal or a failure of an operation, with its code. */
export class HostError extends Error {
  constructor(readonly code: HostErrorCode, message: string) {
    super(message);
  }
}

export interface HostRequest<O extends HostOp = HostOp> {
  op: O;
  args: HostArgs<O>;
}

/** The text of a request. */
export function encodeRequest<O extends HostOp>(op: O, args: HostArgs<O>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ v: 1, op, args }));
}

/**
 * Read a request. Each problem is a `refused` HostError: not JSON, a different `v`, an unknown operation, or arguments
 * that are not in the schema (an unknown field too).
 */
export function decodeRequest(bytes: Uint8Array): HostRequest {
  if (bytes.length > MAX_HOST_MESSAGE) throw new HostError("refused", "the request is too large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HostError("refused", "the request is not JSON");
  }
  const shape = z.object({ v: z.literal(1), op: z.string(), args: z.unknown() }).strict().safeParse(value);
  if (!shape.success) throw new HostError("refused", "the request is not a request of sand/host/1");
  const { op, args } = shape.data;
  if (!Object.hasOwn(OPERATIONS, op)) throw new HostError("refused", `the operation "${op.slice(0, 40)}" is not in the list`);
  const parsed = OPERATIONS[op as HostOp].safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "args";
    throw new HostError("refused", `the arguments of "${op}" are not valid: ${where}: ${issue?.message ?? "invalid"}`);
  }
  return { op: op as HostOp, args: parsed.data as HostArgs<HostOp> };
}

export function encodeReply(reply: HostReply): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(reply));
  if (bytes.length > MAX_HOST_MESSAGE) {
    return new TextEncoder().encode(JSON.stringify({ v: 1, ok: false, error: { code: "backend", message: "the reply is too large" } }));
  }
  return bytes;
}

/** Read a reply. A reply that is not valid is a `backend` HostError. */
export function decodeReply(bytes: Uint8Array): HostReply {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HostError("backend", "the reply of the computer is not JSON");
  }
  const reply = value as HostReply;
  if (reply?.v !== 1 || typeof reply.ok !== "boolean") throw new HostError("backend", "the reply of the computer is not a reply of sand/host/1");
  if (!reply.ok) {
    const code = HOST_ERROR_CODES.includes(reply.error?.code) ? reply.error.code : "backend";
    return { v: 1, ok: false, error: { code, message: String(reply.error?.message ?? "the operation failed").slice(0, 2000) } };
  }
  return reply;
}

/**
 * The secret key (hex) of the host endpoint of the control plane: HMAC-SHA256 of the link key with the text of the
 * ALPN (docs/host-agent.md, section 4.2). Not the link key itself: two endpoints with one key would fight for the relay.
 */
export function hostKey(linkKeyHex: string): string {
  const key = linkKeyHex.trim().toLowerCase();
  if (!ENDPOINT_ID.test(key)) throw new Error("the link key must be 64 hexadecimal characters");
  return createHmac("sha256", Buffer.from(key, "hex")).update(HOST_ALPN).digest("hex");
}

export function bytesOf(text: string): number[] {
  return [...Buffer.from(text, "utf8")];
}

// ---------------------------------------------------------------------------------- the iroh shape we use

/** The part of `@number0/iroh` (1.x) that sand/host/1 uses. */
export interface HostIroh {
  Endpoint: {
    bind(options?: { secretKey?: number[]; alpns?: number[][] }): Promise<HostEndpoint>;
  };
  EndpointAddr: new (id: unknown, relayUrl?: string | null, addresses?: string[] | null) => unknown;
  EndpointId: { fromString(value: string): unknown };
}
export interface HostEndpoint {
  id(): { toString(): string };
  acceptNext(): Promise<HostIncoming | null>;
  /** Resolves when the endpoint has a home relay (and thus publishes its address for the dial). */
  online(): Promise<void>;
  connect(address: unknown, alpn: number[]): Promise<HostConnection>;
  close(): Promise<void>;
}
export interface HostIncoming {
  accept(): Promise<{ connect(): Promise<HostConnection> }>;
}
export interface HostConnection {
  remoteId(): { toString(): string };
  openBi(): Promise<HostStream>;
  acceptBi(): Promise<HostStream>;
  closed(): Promise<string>;
  close(code: bigint, reason: number[]): void;
}
export interface HostStream {
  send: { writeAll(data: number[]): Promise<void>; finish(): Promise<void> };
  recv: { readToEnd(limit: number): Promise<number[]> };
}

/** Load the iroh library. A literal import, thus `bun build --compile` puts the native part into the program. */
export async function loadHostIroh(): Promise<HostIroh> {
  const iroh = (await import("@number0/iroh")) as unknown as HostIroh;
  if (typeof iroh?.Endpoint?.bind !== "function") throw new Error("the iroh library has no Endpoint.bind");
  return iroh;
}

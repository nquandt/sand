/**
 * The address record of the `sand-link` endpoint of a new sandbox (docs/host-agent.md, section 7).
 *
 * `sand-link` in a sandbox publishes its record (its home relay) to the pkarr relay of n0 some hundred milliseconds
 * after its start, and the DNS server `dns.iroh.link` answers from that relay. `sand-link-start` gives the endpoint ID
 * before that. A dial of the control plane before the record exists fails with "No addressing information available",
 * and its resolver keeps the negative answer, thus the next dials fail too. Thus the agent waits until the pkarr relay
 * has the record, and only then gives the endpoint to the control plane. The check is an HTTPS request, not a DNS
 * query: it puts no negative answer into a DNS cache.
 */

/** The pkarr relay of n0: the default of iroh (`presets::N0`) that `sand-link` uses. */
export const PKARR_RELAY = "https://dns.iroh.link/pkarr";
/** The longest wait for the record. After it the agent gives the endpoint anyway, and logs why. */
export const RECORD_WAIT_MS = 20_000;
/** The time between two checks. */
export const RECORD_STEP_MS = 250;
/** The longest time of one check. */
const CHECK_MS = 5_000;

const Z_BASE_32 = "ybndrfg8ejkmcpqxot1uwisza345h769";

/** z-base-32, the encoding of a public key in a pkarr name. */
export function zBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let text = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      text += Z_BASE_32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) text += Z_BASE_32[(value << (5 - bits)) & 31];
  return text;
}

/** The URL of the record of an endpoint (64 hexadecimal characters) at the pkarr relay. */
export function recordUrl(endpoint: string): string {
  return `${PKARR_RELAY}/${zBase32(Buffer.from(endpoint, "hex"))}`;
}

export interface RecordWait {
  /** One check: the status of a GET of the URL. */
  check(url: string): Promise<number>;
  /** Call `done` after `ms`. */
  timer(ms: number, done: () => void): { cancel(): void };
  now(): number;
  limitMs?: number;
  stepMs?: number;
}

/** The real checks: `fetch`, each at most 5 s. */
export const realRecordWait: RecordWait = {
  check: async (url) => (await fetch(url, { signal: AbortSignal.timeout(CHECK_MS) })).status,
  timer: (ms, done) => {
    const handle = setTimeout(done, ms);
    return { cancel: () => clearTimeout(handle) };
  },
  now: () => Date.now(),
};

/** True when the pkarr relay has the record of the endpoint; false after the limit. A failed check counts as "not yet". */
export async function waitForRecord(endpoint: string, wait: RecordWait = realRecordWait): Promise<boolean> {
  const url = recordUrl(endpoint);
  const deadline = wait.now() + (wait.limitMs ?? RECORD_WAIT_MS);
  for (;;) {
    const status = await wait.check(url).catch(() => 0);
    if (status === 200) return true;
    if (wait.now() >= deadline) return false;
    await new Promise<void>((resolve) => wait.timer(wait.stepMs ?? RECORD_STEP_MS, resolve));
  }
}

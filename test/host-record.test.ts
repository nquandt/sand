import { describe, expect, test } from "bun:test";
import { PKARR_RELAY, recordUrl, RECORD_STEP_MS, RECORD_WAIT_MS, waitForRecord, zBase32, type RecordWait } from "../src/host/record.ts";

/** The wait of the agent for the address record of a new sand-link endpoint (docs/host-agent.md, section 7). */

/** A fake clock: each timer fires at once and moves the clock by its time. */
function clock(statuses: (number | Error)[]) {
  let now = 0;
  const urls: string[] = [];
  const waits: number[] = [];
  const wait: RecordWait = {
    check: async (url) => {
      urls.push(url);
      const next = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    timer: (ms, done) => {
      waits.push(ms);
      now += ms;
      queueMicrotask(done);
      return { cancel: () => {} };
    },
    now: () => now,
  };
  return { wait, urls, waits, at: () => now };
}

describe("the address record of a sand-link endpoint", () => {
  test("z-base-32 as pkarr writes a public key", () => {
    // The test vectors of the z-base-32 specification.
    expect(zBase32(new Uint8Array([0xf0, 0xbf, 0xc7]))).toBe("6n9hq");
    expect(zBase32(new Uint8Array([0xd4, 0x7a, 0x04]))).toBe("4t7ye");
    expect(zBase32(new Uint8Array([0x00]))).toBe("yy");
    const url = recordUrl("ab".repeat(32));
    expect(url.startsWith(`${PKARR_RELAY}/`)).toBe(true);
    expect(url.slice(PKARR_RELAY.length + 1)).toHaveLength(52);
  });

  test("the wait ends at the first check that finds the record; a failed check is 'not yet'", async () => {
    const { wait, urls, waits } = clock([404, new Error("offline"), 404, 200]);
    expect(await waitForRecord("ab".repeat(32), wait)).toBe(true);
    expect(urls).toHaveLength(4);
    expect(new Set(urls)).toEqual(new Set([recordUrl("ab".repeat(32))]));
    expect(waits).toEqual([RECORD_STEP_MS, RECORD_STEP_MS, RECORD_STEP_MS]);
  });

  test("a record that exists: no wait", async () => {
    const { wait, waits } = clock([200]);
    expect(await waitForRecord("ab".repeat(32), wait)).toBe(true);
    expect(waits).toEqual([]);
  });

  test("no record: false after the limit", async () => {
    const { wait, urls, at } = clock([404]);
    expect(await waitForRecord("ab".repeat(32), wait)).toBe(false);
    expect(at()).toBe(RECORD_WAIT_MS);
    expect(urls).toHaveLength(RECORD_WAIT_MS / RECORD_STEP_MS + 1);
  });
});

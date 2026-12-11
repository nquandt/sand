import { expect, test } from "bun:test";
import { checkRelayToken, relayGrantToken } from "../src/control/relay-token.ts";

/**
 * The relay grant token (src/control/relay-token.ts). tools/sand-relay/src/token.rs checks the same vector
 * (`cargo test` in tools/sand-relay): the control plane and the relay must agree on each byte.
 */

const MASTER = "sand-relay-test-master-secret";
const GRANT = "grt_0123456789abcdef01234567";
const END_MS = 1_800_000_000_000;
const VECTOR = "sr1.grt_0123456789abcdef01234567.1800000000.NmpZmcOa4ZrWuH5m2wUUmCk6oNwi4V91WW6D1Gl6Wns";

test("the vector: the control plane makes the token that the relay checks", async () => {
  expect(await relayGrantToken(MASTER, GRANT, END_MS)).toBe(VECTOR);
  // The end is in seconds: the milliseconds are dropped.
  expect(await relayGrantToken(MASTER, GRANT, END_MS + 999)).toBe(VECTOR);
});

test("a grant token is admitted before its end, and refused at it", async () => {
  expect(await checkRelayToken(MASTER, VECTOR, END_MS - 1, false)).toBe("grant");
  expect(await checkRelayToken(MASTER, VECTOR, END_MS, false)).toBeNull();
  expect(await checkRelayToken(MASTER, VECTOR, END_MS + 86_400_000, true)).toBeNull();
});

test("a change of the grant, the end or the MAC, or another master, is refused", async () => {
  const [, , end, mac] = VECTOR.split(".");
  for (const token of [
    `sr1.grt_0123456789abcdef01234568.${end}.${mac}`,
    `sr1.${GRANT}.${Number(end) + 1}.${mac}`,
    `sr1.${GRANT}.${end}.${mac!.slice(0, -1)}A`,
    `sr1.${GRANT}.${end}.${mac!.slice(0, -1)}`,
    `sr2.${GRANT}.${end}.${mac}`,
    `sr1.${GRANT}.${end}`,
    `sr1.grt_x.${end}.${mac}`,
    `sr1.${GRANT}.-1.${mac}`,
    `sr1.${GRANT}.1e10.${mac}`,
    "",
  ]) {
    expect([token, await checkRelayToken(MASTER, token, 0, true)]).toEqual([token, null]);
  }
  expect(await checkRelayToken("another-master-secret", VECTOR, 0, true)).toBeNull();
});

test("the master secret itself (the rules of 0.31) is admitted only while legacy is on", async () => {
  expect(await checkRelayToken(MASTER, MASTER, 0, true)).toBe("master");
  expect(await checkRelayToken(MASTER, MASTER, 0)).toBe("master");
  expect(await checkRelayToken(MASTER, MASTER, 0, false)).toBeNull();
  expect(await checkRelayToken(MASTER, `${MASTER}x`, 0, true)).toBeNull();
});

test("a grant token gives away neither the master nor the token of another grant", async () => {
  const token = await relayGrantToken(MASTER, GRANT, END_MS);
  expect(token).not.toContain(MASTER);
  const other = await relayGrantToken(MASTER, "grt_ffffffffffffffffffffffff", END_MS);
  expect(other.split(".")[3]).not.toBe(token.split(".")[3]);
  await expect(relayGrantToken(MASTER, "not-a-grant", END_MS)).rejects.toThrow("grant ID");
});

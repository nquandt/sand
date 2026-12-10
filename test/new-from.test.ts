import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileApiFallback, type FileCopy } from "../src/client/file-copy.ts";
import { copyFailure, LinkUnreachableError, linkUnreachable, type LinkCopy } from "../src/client/link.ts";
import { download, removeOnFailure, upload } from "../src/client/workspace.ts";
import { SandError } from "../src/contract/types.ts";
import type { Engine } from "../src/engine/engine.ts";

// The text of the local sand-link in the Sand 0.26.0 Azure E2E (sand new --from right after the create).
const DNS_REASON =
  "cannot connect to the sandbox: Service 'dns' failed: Failed to resolve TXT record _iroh.abc.dns.iroh.link: no record found";

test("a sand-link that did not reach the sandbox is LinkUnreachableError", () => {
  expect(linkUnreachable(DNS_REASON)).toBe(true);
  expect(linkUnreachable("Service 'dns' failed")).toBe(true);
  expect(linkUnreachable("the target exists and is a folder")).toBe(false);
  expect(linkUnreachable("the sandbox gave no reply: reset")).toBe(false);
  const error = copyFailure(DNS_REASON, "sand-link");
  expect(error).toBeInstanceOf(LinkUnreachableError);
  expect(error.code).toBe("backend");
  expect(error.message).toContain("did not reach the sandbox");
  expect(copyFailure("no route", "x")).not.toBeInstanceOf(LinkUnreachableError);
  expect(copyFailure("the image is too old", "x").code).toBe("unsupported");
});

/** An engine with only the file API: the files it got. */
function fileEngine() {
  const files = new Map<string, Uint8Array>();
  const engine = {
    putFile: async (_name: string, path: string, data: Uint8Array) => void files.set(path, data),
    getFile: async (_name: string, path: string) => files.get(path) ?? new Uint8Array(),
  } as unknown as Engine;
  return { engine, files };
}

const failing = (error: Error) => ({
  put: async () => { throw error; },
  get: async () => { throw error; },
});

test("a workspace bundle goes through the file API when sand-link did not reach the sandbox", async () => {
  const temp = mkdtempSync(join(tmpdir(), "sand-new-from-"));
  try {
    const local = join(temp, "workspace.bundle");
    writeFileSync(local, "bundle");
    const { engine, files } = fileEngine();
    await upload(engine, "s", local, "/state/sand/in.bundle", failing(copyFailure(DNS_REASON, "sand-link")));
    expect(new TextDecoder().decode(files.get("/state/sand/in.bundle"))).toBe("bundle");

    files.set("/state/sand/out.bundle", new TextEncoder().encode("out"));
    const path = await download(engine, "s", "/state/sand/out.bundle", temp, failing(copyFailure(DNS_REASON, "sand-link")));
    expect(readFileSync(path, "utf8")).toBe("out");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("another failure of the stream copy stays an error", async () => {
  const { engine, files } = fileEngine();
  const error = copyFailure("the sandbox gave no reply: reset", "sand-link");
  await expect(upload(engine, "s", "unused", "/state/sand/in.bundle", failing(error))).rejects.toBe(error);
  expect(files.size).toBe(0);
});

const result = (path: string): LinkCopy => ({ kind: "file", path, bytes: 1, entries: 1, skipped: 0 });

test("sand cp: the file API copies when sand-link did not reach the sandbox", async () => {
  const calls: string[] = [];
  const api: FileCopy = {
    put: async (_local, remote) => (calls.push(`api put ${remote}`), result(remote)),
    get: async (remote, local) => (calls.push(`api get ${remote}`), result(local)),
  };
  const notes: string[] = [];
  const unreachable = withFileApiFallback(failing(copyFailure(DNS_REASON, "sand-link")), () => api, (error) => notes.push(error.message));
  expect((await unreachable.put("a", "/tmp/a")).path).toBe("/tmp/a");
  expect((await unreachable.get("/tmp/b", "b")).path).toBe("b");
  expect(calls).toEqual(["api put /tmp/a", "api get /tmp/b"]);
  expect(notes).toHaveLength(2);

  // A stream copy that works does not use the file API; another error is not hidden.
  calls.length = 0;
  const stream: FileCopy = { put: async (_l, remote) => result(remote), get: async (_r, local) => result(local) };
  await withFileApiFallback(stream, () => api).put("a", "/tmp/a");
  expect(calls).toEqual([]);
  const other = new SandError("backend", "the copy failed: the target exists");
  await expect(withFileApiFallback(failing(other), () => api).put("a", "/tmp/a")).rejects.toBe(other);
  expect(calls).toEqual([]);
});

test("sand new --from: a failed copy removes the new sandbox", async () => {
  let removed = 0;
  const failure = new SandError("backend", "the copy failed: x");
  const error = await removeOnFailure("demo", async () => { throw failure; }, async () => { removed += 1; }).catch((e) => e);
  expect(removed).toBe(1);
  expect(error).toBeInstanceOf(SandError);
  expect(error.code).toBe("backend");
  expect(error.message).toBe('the copy failed: x. sand removed the new sandbox "demo"; run the same "sand new" again');
  expect(error.cause).toBe(failure);
});

test("sand new --from: a copy that works keeps the sandbox", async () => {
  let removed = 0;
  let copied = 0;
  await removeOnFailure("demo", async () => { copied += 1; }, async () => { removed += 1; });
  expect(copied).toBe(1);
  expect(removed).toBe(0);
});

test("sand new --from: a failed removal says how to remove the sandbox", async () => {
  const error = await removeOnFailure(
    "demo",
    async () => { throw new SandError("invalid", "the copy failed: y"); },
    async () => { throw new Error("the control plane does not answer"); },
  ).catch((e) => e);
  expect(error.code).toBe("invalid");
  expect(error.message).toContain('could not remove it (the control plane does not answer): run "sand delete demo", then "sand new" again');
});

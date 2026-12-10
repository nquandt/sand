import { afterEach, beforeAll, describe, expect, test as bunTest } from "bun:test";
import type { Backend } from "../src/contract/backend.ts";
import { SandError, type Placement, type SandboxSpec } from "../src/contract/types.ts";

export interface ConformanceOptions {
  make: () => Promise<Backend> | Backend;
  image: string;
  /** Per-test timeout in ms for a backend that is slow (real containers). Bun default (5 s) when absent. */
  timeoutMs?: number;
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const bytes = (value: string) => new TextEncoder().encode(value);

/**
 * The behavior that each backend must have. Run this suite on the fake,
 * Docker and Azure backends. The commands are POSIX commands, because the
 * suite also runs on real containers.
 */
export function backendConformance(label: string, options: ConformanceOptions): void {
  describe(`backend conformance: ${label}`, () => {
    const test = (name: string, fn: () => Promise<void> | void, timeout?: number) => bunTest(name, fn, timeout ?? options.timeoutMs);
    let backend: Backend;
    let counter = 0;
    const created: Placement[] = [];

    beforeAll(async () => {
      backend = await options.make();
    });

    afterEach(async () => {
      for (const placement of created.splice(0)) {
        await backend.remove(placement, { keepState: false }).catch(() => {});
      }
    }, options.timeoutMs);

    async function create(overrides: Partial<SandboxSpec> = {}) {
      const id = `sbx_conf${Date.now().toString(36)}${counter++}`;
      const spec: SandboxSpec = {
        name: `conf-${Date.now().toString(36)}-${counter}`,
        backend: backend.kind,
        image: options.image,
        ...overrides,
      };
      const placement = await backend.create({ sandboxId: id, generation: 1, spec });
      created.push(placement);
      return { id, spec, placement };
    }

    test("create gives a running placement", async () => {
      const { id, spec, placement } = await create();
      expect(placement.backend).toBe(backend.kind);
      expect(placement.generation).toBe(1);
      const info = await backend.inspect(placement);
      expect(info?.state).toBe("running");
      expect(info?.sandboxId).toBe(id);
      expect(info?.name).toBe(spec.name);
    });

    test("exec returns stdout and exit code 0", async () => {
      const { placement } = await create();
      const result = await backend.exec(placement, { argv: ["echo", "hello", "sand"] });
      expect(result.exitCode).toBe(0);
      expect(text(result.stdout)).toBe("hello sand\n");
    });

    test("exec returns the exit code of the command", async () => {
      const { placement } = await create();
      const result = await backend.exec(placement, { argv: ["sh", "-c", "exit 3"] });
      expect(result.exitCode).toBe(3);
    });

    test("exec sends stdin to the command", async () => {
      const { placement } = await create();
      const result = await backend.exec(placement, { argv: ["cat"], stdin: bytes("from stdin") });
      expect(text(result.stdout)).toBe("from stdin");
    });

    test("exec uses the environment of the spec and of the request", async () => {
      const { placement } = await create({ env: { FROM_SPEC: "one" } });
      const fromSpec = await backend.exec(placement, { argv: ["printenv", "FROM_SPEC"] });
      expect(text(fromSpec.stdout)).toBe("one\n");
      const fromRequest = await backend.exec(placement, {
        argv: ["printenv", "FROM_REQUEST"],
        env: { FROM_REQUEST: "two" },
      });
      expect(text(fromRequest.stdout)).toBe("two\n");
    });

    test("the default work directory is /workspace", async () => {
      const { placement } = await create();
      const result = await backend.exec(placement, { argv: ["pwd"] });
      expect(text(result.stdout)).toBe("/workspace\n");
    });

    test("putFile and getFile keep the bytes", async () => {
      const { placement } = await create();
      const data = new Uint8Array([0, 1, 2, 255, 10, 13, 0]);
      await backend.putFile(placement, "/workspace/data.bin", data);
      expect(await backend.getFile(placement, "/workspace/data.bin")).toEqual(data);
      await backend.putFile(placement, "/workspace/note.txt", bytes("a note"));
      const result = await backend.exec(placement, { argv: ["cat", "note.txt"] });
      expect(text(result.stdout)).toBe("a note");
    });

    test("getFile rejects for a file that does not exist", async () => {
      const { placement } = await create();
      await expect(backend.getFile(placement, "/workspace/no-such-file")).rejects.toThrow();
    });

    test("stop and start keep /workspace and /state", async () => {
      const { placement } = await create();
      await backend.putFile(placement, "/workspace/keep.txt", bytes("workspace"));
      await backend.putFile(placement, "/state/keep.txt", bytes("state"));
      await backend.stop(placement);
      expect((await backend.inspect(placement))?.state).toBe("stopped");
      await expect(backend.exec(placement, { argv: ["true"] })).rejects.toThrow();
      await backend.start(placement);
      expect((await backend.inspect(placement))?.state).toBe("running");
      expect(text(await backend.getFile(placement, "/workspace/keep.txt"))).toBe("workspace");
      expect(text(await backend.getFile(placement, "/state/keep.txt"))).toBe("state");
    });

    test("suspend and resume obey the capability", async () => {
      const { placement } = await create();
      if (!backend.capabilities.suspend) {
        await expect(backend.suspend(placement)).rejects.toBeInstanceOf(SandError);
        return;
      }
      await backend.putFile(placement, "/workspace/keep.txt", bytes("kept"));
      await backend.suspend(placement);
      expect((await backend.inspect(placement))?.state).toBe("suspended");
      await backend.resume(placement);
      expect((await backend.inspect(placement))?.state).toBe("running");
      expect(text(await backend.getFile(placement, "/workspace/keep.txt"))).toBe("kept");
    });

    test("interactive obeys the capability", async () => {
      const { placement } = await create();
      if (!backend.capabilities.interactive) {
        await expect(backend.interactive(placement, {})).rejects.toBeInstanceOf(SandError);
        return;
      }
      const command = await backend.interactive(placement, { argv: ["top"] });
      expect(command.argv.length).toBeGreaterThan(1);
      // A backend can give the command as one argument or as the path of a start script.
      expect(command.argv.at(-1)).toContain("top");
    });

    test("list contains the placement", async () => {
      const { id, placement } = await create();
      const found = (await backend.list()).find((info) => info.placement.ref === placement.ref);
      expect(found?.sandboxId).toBe(id);
    });

    test("remove deletes the placement", async () => {
      const { placement } = await create();
      await backend.remove(placement, { keepState: false });
      // A second remove of a placement that is gone must not fail.
      await backend.remove(placement, { keepState: false, sandboxId: "sbx_none" });
      expect(await backend.inspect(placement)).toBeNull();
      const found = (await backend.list()).find((info) => info.placement.ref === placement.ref);
      expect(found).toBeUndefined();
    });
  });
}

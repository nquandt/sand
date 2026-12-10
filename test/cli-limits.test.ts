import { expect, test } from "bun:test";
import { parseEgressOptions, parseLimits } from "../src/cli/main.ts";

test("sand new --cpus, --memory, --disk give spec.limits; only the given ones", () => {
  expect(parseLimits({})).toEqual({});
  expect(parseLimits({ cpus: "2" })).toEqual({ cpus: 2 });
  expect(parseLimits({ cpus: "1.5", memory: "3072", disk: "20" })).toEqual({ cpus: 1.5, memoryMb: 3072, diskGb: 20 });
  expect(parseLimits({ memory: "2048" })).toEqual({ memoryMb: 2048 });
});

test("a value that is not a positive number is an error with the option", () => {
  expect(() => parseLimits({ cpus: "0" })).toThrow("--cpus needs a number more than 0");
  expect(() => parseLimits({ cpus: "two" })).toThrow("--cpus");
  expect(() => parseLimits({ cpus: "" })).toThrow("--cpus");
  expect(() => parseLimits({ memory: "2g" })).toThrow("--memory (MiB) needs a whole number");
  expect(() => parseLimits({ memory: "1024.5" })).toThrow("--memory (MiB)");
  expect(() => parseLimits({ disk: "-1" })).toThrow("--disk (GiB)");
});

test("sand new --egress and --allow-host give spec.egress (the shape of the API); no --egress gives none", () => {
  expect(parseEgressOptions(undefined, undefined)).toBeUndefined();
  expect(parseEgressOptions("deny", undefined)).toEqual({ mode: "deny", allowHosts: [] });
  expect(parseEgressOptions("open", [])).toEqual({ mode: "open", allowHosts: [] });
  expect(parseEgressOptions("allow-list", ["API.Example.com.", "*.github.com", "api.example.com"])).toEqual({
    mode: "allow-list",
    allowHosts: ["api.example.com", "*.github.com"],
  });
  // An allow list with no host: the hosts of the MCP "url" entries join it at the control plane.
  expect(parseEgressOptions("allow-list", [])).toEqual({ mode: "allow-list", allowHosts: [] });
});

test("a wrong --egress or --allow-host is an error with the option", () => {
  expect(() => parseEgressOptions("closed", undefined)).toThrow('--egress must be "open", "deny" or "allow-list"');
  expect(() => parseEgressOptions(undefined, ["example.com"])).toThrow("--allow-host needs --egress allow-list");
  expect(() => parseEgressOptions("deny", ["example.com"])).toThrow("--allow-host needs --egress allow-list");
  for (const host of ["https://example.com", "example.com:443", "example.com/x", "*", "*.", "a b", ""]) {
    expect(() => parseEgressOptions("allow-list", [host])).toThrow("--allow-host needs a host name");
  }
});

import { describe, expect, test } from "bun:test";
import { azureResources } from "../src/backends/azure.ts";

describe("azureResources", () => {
  test("the defaults stay 2 cores, 4 GiB, 20 GiB", () => {
    expect(azureResources(undefined)).toEqual({ cpu: "2000m", memory: "4096Mi", disk: "20480Mi" });
    expect(azureResources({ cpus: 4 })).toEqual({ cpu: "4000m", memory: "4096Mi", disk: "20480Mi" });
  });

  test("below 2 cores the memory and disk defaults follow the CPU", () => {
    expect(azureResources({ cpus: 1 })).toEqual({ cpu: "1000m", memory: "2048Mi", disk: "20480Mi" });
    expect(azureResources({ cpus: 0.5 })).toEqual({ cpu: "500m", memory: "1024Mi", disk: "10240Mi" });
    expect(azureResources({ cpus: 0.25 })).toEqual({ cpu: "250m", memory: "512Mi", disk: "5120Mi" });
  });

  test("explicit values within the rules are kept", () => {
    expect(azureResources({ cpus: 1, memoryMb: 1024, diskGb: 8 })).toEqual({ cpu: "1000m", memory: "1024Mi", disk: "8192Mi" });
    expect(azureResources({ cpus: 8, memoryMb: 16384 })).toEqual({ cpu: "8000m", memory: "16384Mi", disk: "20480Mi" });
  });

  test("values the service refuses are an error with the rule", () => {
    expect(() => azureResources({ cpus: 0.1 })).toThrow("0.25 to 16 cores in steps of 0.25");
    expect(() => azureResources({ cpus: 1.3 })).toThrow("steps of 0.25");
    expect(() => azureResources({ cpus: 17 })).toThrow("0.25 to 16 cores");
    expect(() => azureResources({ cpus: 0.5, memoryMb: 4096 })).toThrow("at most 1024 MiB of memory for 0.5 cores");
    expect(() => azureResources({ cpus: 0.5, diskGb: 20 })).toThrow("at most 10 GiB of disk for 0.5 cores");
  });
});

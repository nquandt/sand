import { describe, setDefaultTimeout, test } from "bun:test";
import { AzureBackend, DEFAULT_AZURE_IMAGE } from "../src/backends/azure.ts";
import { backendConformance } from "./conformance.ts";

// The suite makes real sandboxes in Azure, thus it runs only on request.
// Set SAND_TEST_AZURE=1 and the four SAND_AZURE_* variables.
// Set SAND_TEST_AZURE_IMAGE to use a disk image other than the public "ubuntu".
if (process.env.SAND_TEST_AZURE === "1") {
  setDefaultTimeout(180_000);
  backendConformance("azure", {
    make: () => new AzureBackend(),
    image: process.env.SAND_TEST_AZURE_IMAGE ?? DEFAULT_AZURE_IMAGE,
  });
} else {
  describe("backend conformance: azure", () => {
    test.skip("SAND_TEST_AZURE is not 1", () => {});
  });
}

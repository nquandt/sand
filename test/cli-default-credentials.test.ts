import { expect, test } from "bun:test";
import { defaultLocalCredentials } from "../src/cli/usage.ts";

test("a docker sandbox has the credentials outside by default with an https control plane", () => {
  expect(defaultLocalCredentials("https://sand.example.com")).toBe("outside");
  expect(defaultLocalCredentials("https://sand.example.com/")).toBe("outside");
});

test("with no control plane or an http control plane the default is inside", () => {
  expect(defaultLocalCredentials(undefined)).toBe("inside");
  expect(defaultLocalCredentials("")).toBe("inside");
  expect(defaultLocalCredentials("http://localhost:8080")).toBe("inside");
  expect(defaultLocalCredentials("not a url")).toBe("inside");
});

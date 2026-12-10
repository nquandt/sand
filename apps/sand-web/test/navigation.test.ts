import { expect, test } from "bun:test";
import { sandNavigationItems } from "../src/navigation.ts";

test("sand navigation keeps Sessions, New chat and Docs in its shared frame", () => {
  expect(sandNavigationItems("/").map(({ label }) => label)).toEqual(["Sessions", "New chat", "Docs"]);
  expect(sandNavigationItems("/s/s1").map(({ label, active }) => [label, active])).toEqual([
    ["Sessions", true], ["New chat", false], ["Docs", false],
  ]);
});

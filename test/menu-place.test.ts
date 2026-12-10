import { describe, expect, test } from "bun:test";
import { menuPlace } from "@sand/ui-session/lib/menu-place.ts";

const viewport = { width: 1200, height: 800 };
const menu = { width: 192, height: 300 };

describe("menuPlace", () => {
  test("a button at the top right opens below, aligned to the right", () => {
    expect(menuPlace({ top: 10, bottom: 54, left: 1140, right: 1184 }, menu, viewport, "end")).toEqual({ side: "bottom", align: "end" });
  });

  test("the account button at the bottom of the side rail opens upward, aligned to the left", () => {
    expect(menuPlace({ top: 740, bottom: 784, left: 6, right: 50 }, menu, viewport, "end")).toEqual({ side: "top", align: "start" });
  });

  test("a start alignment that does not fit at the right edge changes to end", () => {
    expect(menuPlace({ top: 10, bottom: 54, left: 1100, right: 1144 }, menu, viewport, "start")).toEqual({ side: "bottom", align: "end" });
  });

  test("with little space on both sides, the larger side wins", () => {
    expect(menuPlace({ top: 100, bottom: 144, left: 500, right: 544 }, { width: 192, height: 700 }, viewport, "end")).toEqual({ side: "bottom", align: "end" });
  });
});

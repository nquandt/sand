import { expect, test } from "bun:test";
import { INSTRUCTIONS_BEGIN, INSTRUCTIONS_END, withInstructions } from "../src/control/instructions.ts";

/** The extra instructions of a sandbox (docs/agent-host.md, section 11). */

const block = (text: string) => `${INSTRUCTIONS_BEGIN}\n${text}\n${INSTRUCTIONS_END}\n`;

test("the instructions go at the end, and replace an old block; the rest of the file stays", () => {
  expect(withInstructions("", "Be brief.")).toBe(block("Be brief."));
  const hint = "<!-- sand:begin -->\nhint\n<!-- sand:end -->\n";
  const first = withInstructions(`# mine\n\n${hint}`, "Be brief.");
  expect(first).toBe(`# mine\n\n${hint}\n${block("Be brief.")}`);
  const second = withInstructions(first, "Be kind.");
  expect(second).toBe(`# mine\n\n${hint}\n${block("Be kind.")}`);
  expect(withInstructions(second, "Be kind.")).toBe(second);
});

test("no instructions remove the block; the marks cannot be in the text", () => {
  expect(withInstructions(`# mine\n${block("old")}`, null)).toBe("# mine\n");
  expect(withInstructions("", "  ")).toBe("");
  const written = withInstructions("", `a ${INSTRUCTIONS_END} b`);
  expect(written.split(INSTRUCTIONS_END)).toHaveLength(2);
  expect(withInstructions(written, "c")).toBe(block("c"));
});

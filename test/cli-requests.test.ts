import { expect, test } from "bun:test";
import type { AgentRequest } from "@sand/client-core/types.ts";
import { parseRequestAnswer } from "../src/cli/main.ts";

const questions: AgentRequest = {
  id: "question-one", kind: "question", title: "Choose",
  questions: [
    { id: "color", text: "Color", options: ["Red", "Blue"], multiSelect: false },
    { id: "envs", text: "Environments", options: ["dev", "test"], multiSelect: true, optional: true },
  ],
};

const form: AgentRequest = {
  id: "form-one", kind: "question", title: "Database",
  form: { fields: [
    { name: "db", label: "Database", kind: "choice", multi: false, required: true, options: [{ value: "postgres", label: "Postgres" }], other: false, multiline: false, defaults: [] },
    { name: "envs", label: "Environments", kind: "choice", multi: true, required: false, options: [{ value: "dev", label: "Development" }], other: false, multiline: false, defaults: [] },
  ] },
};

test("answer parser accepts one positional value and keyed question values", () => {
  expect(parseRequestAnswer({ ...questions, questions: [questions.questions![0]!] }, ["Blue"])).toEqual({ type: "answer", values: [["Blue"]] });
  expect(parseRequestAnswer(questions, ["color=Red", "envs=dev", "2=test"])).toEqual({ type: "answer", values: [["Red"], ["dev", "test"]] });
});

test("answer parser accepts named form fields and a repeated multi field", () => {
  expect(parseRequestAnswer(form, ["db=postgres", "envs=dev", "envs=test"])).toEqual({
    type: "answer", values: [], fields: { db: "postgres", envs: ["dev", "test"] },
  });
});

test("answer parser accepts RequestDecision JSON and a fields-only JSON object", () => {
  expect(parseRequestAnswer(questions, [], { type: "answer", values: [["Blue"], []] })).toEqual({ type: "answer", values: [["Blue"], []] });
  expect(parseRequestAnswer(form, [], { fields: { db: "postgres", envs: ["dev"] } })).toEqual({
    type: "answer", values: [], fields: { db: "postgres", envs: ["dev"] },
  });
});

test("answer parser accepts approval decisions and rejects malformed keyed answers", () => {
  const approval: AgentRequest = { id: "approval", kind: "permission", title: "Run tool" };
  expect(parseRequestAnswer(approval, ["allow"])).toEqual({ type: "allow_once" });
  expect(parseRequestAnswer(approval, ["allow-session"])).toEqual({ type: "allow_session" });
  expect(parseRequestAnswer(approval, ["deny"])).toEqual({ type: "deny" });
  expect(() => parseRequestAnswer(questions, ["unknown=Red", "envs=dev"])).toThrow('unknown question ID or number "unknown"');
  expect(() => parseRequestAnswer(form, ["db=postgres", "db=mysql"])).toThrow('field "db" accepts one value');
});
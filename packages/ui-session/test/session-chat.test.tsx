import { expect, test } from "bun:test";
import { Children, isValidElement } from "react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { Composer } from "../src/components/composer.tsx";
import { ApprovalModeSelect } from "../src/components/approval-mode-select.tsx";
import { SessionStore } from "@sand/client-core/store.ts";
import type { SessionSnapshot } from "@sand/client-core/types.ts";
import type { SessionChatApi } from "../src/components/session-chat.tsx";

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => media } });
Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { classList: { toggle: () => {}, contains: () => false } } } });
// Theme initialization reads browser globals, so load the moved chat module only after these test shims exist.
const { SessionConversation } = await import("../src/components/session-chat.tsx");
if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
else Reflect.deleteProperty(globalThis, "window");
if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
else Reflect.deleteProperty(globalThis, "document");

const snapshot: SessionSnapshot = {
  session: {
    id: "session-1",
    title: "Shared conversation",
    project: { id: "project-1", name: "Project", kind: "shared" },
    repos: [],
    harness: "omp",
    harnessLabel: "OMP",
    backend: { id: "azure", kind: "azure", label: "Azure", state: "online" },
    mode: "chat",
    status: "idle",
    attention: "none",
    unread: false,
    createdAt: 1,
    updatedAt: 1,
    capabilities: ["session.configure"],
    config: { model: "openai/gpt-5.1", models: [{ id: "openai/gpt-5.1", label: "GPT-5.1" }] },
  },
  items: [{ kind: "user_message", id: "item-1", text: "Show the shared chat." }],
  requests: [],
  queue: [],
  usage: { source: "none", requests: 0, subscriptionRequests: 0, unpricedRequests: 0 },
  failure: null,
  lastSeq: 1,
};

const sent: { id: string; text: string; intent: "queue" | "steer" }[] = [];
const api: SessionChatApi = {
  subscribe: () => () => {},
  markRead: async () => {},
  sendPrompt: async (id, text, intent) => { sent.push({ id, text, intent }); },
  cancelPrompt: async () => {},
  configure: async () => {},
  setApprovalMode: async () => {},
  retryPrompt: async () => {},
  answerRequest: async () => {},
};

test("the moved shared conversation sends composer prompts to its session", () => {
  const view = SessionConversation({ store: new SessionStore(snapshot), api, models: [] });
  const children = Children.toArray((view as ReactElement<{ children?: ReactNode }>).props.children);
  const composer = children.find((child) => isValidElement(child) && child.type === Composer) as ReactElement<ComponentProps<typeof Composer>> | undefined;

  expect(composer).toBeDefined();
  composer!.props.onSend("A shared prompt", "queue");
  expect(sent).toEqual([{ id: "session-1", text: "A shared prompt", intent: "queue" }]);
});
test("the approval selector exposes only Auto and Ask", () => {
  let selected = "";
  const control = ApprovalModeSelect({ value: "ask", onChange: (mode) => { selected = mode; } });
  const options = Children.toArray(control.props.children)
    .filter(isValidElement)
    .map((option) => (option as ReactElement<{ children: ReactNode }>).props.children);

  expect(control.props["aria-label"]).toBe("Approval mode");
  expect(control.props.value).toBe("ask");
  expect(options).toEqual(["Auto", "Ask"]);
  (control.props.onChange as (event: unknown) => void)({ currentTarget: { value: "auto" } });
  expect(selected).toBe("auto");
});


test("the queue panel lists only the queued prompts, each with a cancel button", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const html = renderToStaticMarkup(createElement(Composer, {
    session: { ...snapshot.session, status: "running" }, usage: snapshot.usage, models: [],
    queue: [
      { id: "p1", text: "the running turn", intent: "queue", status: "processing" },
      { id: "p2", text: "a delivered steer", intent: "steer", status: "processing" },
      { id: "p3", text: "a waiting prompt", intent: "queue", status: "queued" },
    ],
    onSend: () => {}, onCancelQueued: () => {}, onModel: () => {}, onApprovalMode: () => {},
  }));
  expect(html).toContain("a waiting prompt");
  expect(html).not.toContain("the running turn");
  expect(html).not.toContain("a delivered steer");
  expect(html.match(/>Queued</g)?.length).toBe(1);
  expect(html.match(/Cancel queued prompt/g)?.length).toBe(1);
});

test("the queue panel is gone when only the running turn is in the queue", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const html = renderToStaticMarkup(createElement(Composer, {
    session: { ...snapshot.session, status: "running" }, usage: snapshot.usage, models: [],
    queue: [{ id: "p1", text: "the running turn", intent: "queue", status: "processing" }],
    onSend: () => {}, onCancelQueued: () => {}, onModel: () => {}, onApprovalMode: () => {},
  }));
  expect(html).not.toContain('<div class="mb-1.5 space-y-1" aria-label="Queue">');
  expect(html).not.toContain("the running turn");
  expect(html).not.toContain("Queued");
});

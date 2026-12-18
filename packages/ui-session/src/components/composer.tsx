// The composer: a prompt goes to the queue, or (when a turn runs and the harness can) steers the running turn.
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ImagePlus, ListPlus, Navigation, Plus, X } from "lucide-react";
import type { ApprovalMode, ModelChoice, QueuedPrompt, SessionSummary, Usage } from "@sand/client-core/types.ts";
import { waitingPrompts } from "@sand/client-core/queue.ts";
import { cn, fmtTokens } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { ModelSelect } from "./model-select.tsx";
import { ApprovalModeSelect } from "./approval-mode-select.tsx";
import { Menu, MenuLabel } from "./ui/menu.tsx";

export function Composer({ session, queue, usage, models, above, onSend, onCancelQueued, onModel, onApprovalMode }: {
  session: SessionSummary; queue: QueuedPrompt[]; usage: Usage;
  /** The models that the account can use. Empty: the select shows the models that the harness reported. */
  models: ModelChoice[];
  /** A panel above the queue (the failure panel). */
  above?: React.ReactNode;
  onSend: (text: string, intent: "queue" | "steer") => void;
  onCancelQueued: (id: string) => void;
  /** Select a model: the answer is "pending", and the config of the session tells the result. */
  onModel: (model: string) => Promise<void>;
  /** Select the session's tool-approval policy. */
  onApprovalMode: (mode: ApprovalMode) => Promise<void>;
}) {
  const caps = new Set(session.capabilities);
  const running = session.status === "running" || session.status === "starting";
  const canSteer = running && caps.has("prompt.steer");
  const [intent, setIntent] = useState<"queue" | "steer">("steer");
  const [text, setText] = useState("");
  const [modelError, setModelError] = useState<string | null>(null);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const config = session.config;
  // What the person selected, else what the harness reported. Never "applied" before the harness says so.
  const model = config.desiredModel ?? config.model;
  const pending = config.configStatus === "pending";
  const rejected = config.configStatus === "rejected" ? config.configError ?? "the agent refused the model" : null;
  const approvalMode = config.approvalMode ?? "auto";
  const approvalPending = config.approvalStatus === "pending";
  const approvalRejected = config.approvalStatus === "rejected" ? config.approvalError ?? "the agent refused the approval mode" : null;
  const chooseApprovalMode = (next: ApprovalMode) => {
    if (next === approvalMode) return;
    setApprovalError(null);
    onApprovalMode(next).catch((error: unknown) => setApprovalError(error instanceof Error ? error.message : String(error)));
  };
  const choices: ModelChoice[] = models.length > 0 ? models
    : config.models.map((m) => ({ id: m.id, provider: "harness", label: m.label }));
  const choose = (next: string) => {
    if (!next || next === model) return;
    setModelError(null);
    onModel(next).catch((e: unknown) => setModelError(e instanceof Error ? e.message : String(e)));
  };
  const [thinking, setThinking] = useState(session.config.thinking);
  const ref = useRef<HTMLTextAreaElement>(null);
  const effective = canSteer ? intent : "queue";

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, [text]);

  const send = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t, effective);
    setText("");
  };
  // Only the prompts that wait: a "processing" prompt is the running turn or a delivered steer, and the transcript shows it.
  const waiting = waitingPrompts(queue);
  const ctx = caps.has("usage.context") && usage.contextSize ? Math.round(((usage.contextUsed ?? 0) / usage.contextSize) * 100) : undefined;
  const placeholder = session.status === "paused" ? "A prompt starts a new sandbox" : running ? (effective === "steer" ? "Steer the running turn" : "Add to the queue") : "Prompt";

  return (
    <div className="shrink-0 border-t border-border bg-background">
      <div className="mx-auto max-w-[820px] px-2 pt-2 sm:px-4">
        {above}
        {waiting.length > 0 && (
          <div className="mb-1.5 space-y-1" aria-label="Queue">
            {waiting.map((p) => (
              <div key={p.id} className="flex items-center gap-2 rounded-md border border-dashed border-border px-2 py-1 text-xs">
                <ListPlus className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="text-muted-foreground">Queued</span>
                <span className="min-w-0 flex-1 truncate">{p.text}</span>
                <button aria-label="Cancel queued prompt" onClick={() => onCancelQueued(p.id)} className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"><X className="size-3.5" /></button>
              </div>
            ))}
          </div>
        )}
        <form className="flex items-end gap-1 rounded-2xl border border-input bg-card p-1 focus-within:border-ring" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <Menu align="start" className="w-72 max-w-[calc(100vw-1rem)] p-2" trigger={({ open, toggle }) => (
            <Button type="button" variant="ghost" size="iconSm" onClick={toggle} aria-label="Prompt options" aria-expanded={open} title="Model, approvals, and delivery"
              className={cn("relative min-h-10 min-w-10 shrink-0 rounded-xl text-muted-foreground", open && "bg-accent text-foreground")}>
              <Plus className={cn("transition-transform", open && "rotate-45")} />
              {(pending || approvalPending) && <span className="absolute top-2 right-2 size-1.5 rounded-full bg-warn" aria-hidden />}
            </Button>
          )}>
            {() => (
              <div className="space-y-2.5">
                {canSteer && (
                  <div>
                    <MenuLabel>Delivery</MenuLabel>
                    <div role="radiogroup" aria-label="Delivery" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-0.5 text-xs">
                      {(["steer", "queue"] as const).map((k) => (
                        <button key={k} type="button" role="radio" aria-checked={intent === k} onClick={() => setIntent(k)}
                          className={cn("flex min-h-10 items-center justify-center gap-1.5 rounded-md px-2", intent === k ? "bg-card font-medium shadow-sm" : "text-muted-foreground")}>
                          {k === "steer" ? <Navigation className="size-3.5" /> : <ListPlus className="size-3.5" />}{k === "steer" ? "Steer the turn" : "Queue"}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {caps.has("session.configure") && choices.length > 0 && (
                  <label className="block">
                    <MenuLabel>Model</MenuLabel>
                    <ModelSelect label="Model" value={model} models={choices} onChange={choose}
                      className="min-h-10 w-full rounded-md border border-input bg-background px-2 text-base sm:text-[13px]" />
                    {pending && <span role="status" className="block px-1 pt-1 text-[11px] text-muted-foreground">Waiting for the agent…</span>}
                  </label>
                )}
                <label className="block">
                  <MenuLabel>Tool approvals</MenuLabel>
                  <ApprovalModeSelect value={approvalMode} onChange={chooseApprovalMode}
                    className="w-full border border-input bg-background px-2 text-base text-foreground sm:text-[13px]" />
                  {approvalPending && <span role="status" className="block px-1 pt-1 text-[11px] text-muted-foreground">Updating approval…</span>}
                </label>
                {caps.has("config.thinking") && session.config.thinkingLevels && (
                  <label className="block">
                    <MenuLabel>Thinking</MenuLabel>
                    <select aria-label="Thinking" value={thinking} onChange={(e) => setThinking(e.target.value)} className="min-h-10 w-full rounded-md border border-input bg-background px-2 text-base sm:text-[13px]">
                      {session.config.thinkingLevels.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </label>
                )}
                {caps.has("prompt.image") && (
                  <button type="button" title="Add an image (mock)" className="flex min-h-10 w-full items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent">
                    <ImagePlus className="size-4 text-muted-foreground" />Add an image
                  </button>
                )}
                {ctx !== undefined && (
                  <div className="flex items-center gap-2 px-1 text-[11px] text-muted-foreground tabular-nums">
                    <span>Context {ctx}%</span>
                    <div className="h-1 flex-1 overflow-hidden rounded bg-muted"><div className="h-full bg-info" style={{ width: `${Math.min(100, ctx)}%` }} /></div>
                    <span>{fmtTokens(usage.contextUsed ?? 0)} / {fmtTokens(usage.contextSize ?? 0)}</span>
                  </div>
                )}
              </div>
            )}
          </Menu>
          <textarea ref={ref} value={text} rows={1} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label="Prompt"
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) { e.preventDefault(); send(); } }}
            className="block max-h-[200px] min-h-10 min-w-0 flex-1 resize-none bg-transparent px-1 py-2.5 text-base leading-5 placeholder:text-muted-foreground focus:outline-none sm:text-[14px]" />
          {ctx !== undefined && ctx >= 80 && <span className="hidden self-center px-1 text-[11px] text-warn tabular-nums sm:inline">ctx {ctx}%</span>}
          <Button type="submit" variant="default" size="iconSm" disabled={!text.trim()} aria-label={effective === "steer" ? "Steer" : running ? "Queue" : "Send"} className="min-h-10 min-w-10 shrink-0 rounded-xl">
            {effective === "steer" && text.trim() ? <Navigation /> : <ArrowUp />}
          </Button>
        </form>
        {(rejected || modelError || approvalRejected || approvalError) && (
          <p role="alert" className="px-1 pt-1 text-[11px] text-destructive">
            {rejected ? `The agent did not accept the model ${config.desiredModel ?? ""}: ${rejected}` : modelError ?? (approvalRejected ? `The agent did not accept the approval mode: ${approvalRejected}` : approvalError)}
          </p>
        )}
        <div className="h-2" />
      </div>
    </div>
  );
}

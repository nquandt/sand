// The composer: a prompt goes to the queue, or (when a turn runs and the harness can) steers the running turn.
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ImagePlus, ListPlus, Navigation, X } from "lucide-react";
import type { ApprovalMode, ModelChoice, QueuedPrompt, SessionSummary, Usage } from "@sand/client-core/types.ts";
import { waitingPrompts } from "@sand/client-core/queue.ts";
import { cn, fmtTokens } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { ModelSelect } from "./model-select.tsx";
import { ApprovalModeSelect } from "./approval-mode-select.tsx";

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
        <form className="rounded-xl border border-input bg-card focus-within:border-ring" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <textarea ref={ref} value={text} rows={1} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label="Prompt"
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) { e.preventDefault(); send(); } }}
            className="block max-h-[200px] w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[14px] leading-5 placeholder:text-muted-foreground focus:outline-none" />
          <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1.5">
            {caps.has("prompt.image") && <Button variant="ghost" size="iconSm" className="min-h-10 min-w-10" aria-label="Add an image" title="Add an image (mock)"><ImagePlus /></Button>}
            {caps.has("session.configure") && choices.length > 0 && (
              <ModelSelect label="Model" value={model} models={choices} onChange={choose}
                className="min-h-10 max-w-[10rem] rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:bg-accent" />
            )}
            <ApprovalModeSelect value={approvalMode} onChange={chooseApprovalMode}
              className="w-[4.75rem] px-1 text-xs" />
            {pending && <span role="status" className="text-[11px] text-muted-foreground">Waiting for the agent…</span>}
            {approvalPending && <span role="status" className="text-[11px] text-muted-foreground">Updating approval…</span>}
            {caps.has("config.thinking") && session.config.thinkingLevels && (
              <select aria-label="Thinking" value={thinking} onChange={(e) => setThinking(e.target.value)} className="min-h-10 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:bg-accent">
                {session.config.thinkingLevels.map((t) => <option key={t} value={t}>think: {t}</option>)}
              </select>
            )}
            {ctx !== undefined && <span className="hidden px-1 text-[11px] text-muted-foreground tabular-nums sm:inline" title={`${fmtTokens(usage.contextUsed ?? 0)} of ${fmtTokens(usage.contextSize ?? 0)} tokens`}>ctx {ctx}%</span>}
            <div className="ml-auto flex items-center gap-1">
              {canSteer && (
                <div role="radiogroup" aria-label="Delivery" className="flex rounded-md bg-muted p-0.5 text-[11px]">
                  {(["steer", "queue"] as const).map((k) => (
                    <button key={k} type="button" role="radio" aria-checked={intent === k} onClick={() => setIntent(k)}
                      className={cn("flex min-h-10 items-center gap-1 rounded px-1.5 py-0.5", intent === k ? "bg-card font-medium shadow-sm" : "text-muted-foreground")}>
                      {k === "steer" ? <Navigation className="size-3" /> : <ListPlus className="size-3" />}{k === "steer" ? "Steer" : "Queue"}
                    </button>
                  ))}
                </div>
              )}
              <Button type="submit" variant="default" size="iconSm" disabled={!text.trim()} aria-label={effective === "steer" ? "Steer" : running ? "Queue" : "Send"} className="min-h-10 min-w-10 rounded-lg">
                <ArrowUp />
              </Button>
            </div>
          </div>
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

// The failure panel above the composer: the last prompt failed. It shows the error (the control plane removed
// the credentials), the model, and what to do; the person can select a different model and retry once.
// It does not depend on the unread state: it stays until the retried prompt runs.
import { useState } from "react";
import { CircleAlert, RotateCw } from "lucide-react";
import type { ModelChoice, PromptFailure } from "@sand/client-core/types.ts";
import { Button } from "./ui/button.tsx";
import { ModelSelect } from "./model-select.tsx";

export function FailurePanel({ failure, models, onRetry }: {
  failure: PromptFailure; models: ModelChoice[]; onRetry: (promptId: string, model: string | undefined) => Promise<void>;
}) {
  const [model, setModel] = useState(failure.model);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // A different model only when the person selected one.
      await onRetry(failure.promptId, model !== failure.model ? model : undefined);
      // The prompt is in the queue: the store clears the failure, and the panel goes away.
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div role="alert" aria-label="The prompt failed" className="mb-1.5 space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs">
      <div className="flex items-start gap-2">
        <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-foreground">The prompt failed{failure.model ? <> with the model <span className="font-mono">{failure.model}</span></> : null}.</p>
          <p className="max-h-24 overflow-y-auto font-mono text-[11px] break-words whitespace-pre-wrap text-destructive">{failure.error}</p>
          <p className="text-muted-foreground">{failure.recovery}</p>
          {failure.content && <p className="truncate text-muted-foreground" title={failure.content}>Prompt: {failure.content}</p>}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error && <span className="mr-auto text-destructive">{error}</span>}
        {models.length > 0 && (
          <ModelSelect label="Model for the retry" value={model} models={models} onChange={setModel} disabled={busy}
            className="h-7 max-w-[14rem] rounded-md border border-input bg-card px-1.5 text-xs" />
        )}
        <Button variant="default" size="sm" disabled={busy} onClick={() => void retry()}><RotateCw />{busy ? "Retrying…" : "Retry"}</Button>
      </div>
    </div>
  );
}

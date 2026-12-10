import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { SessionStore } from "@sand/client-core/store.ts";
import type { ApprovalMode, ModelChoice, RequestDecision, SessionSnapshot, StreamEvent } from "@sand/client-core/types.ts";
import { Composer } from "./composer.tsx";
import { FailurePanel } from "./failure-panel.tsx";
import { RequestCard } from "./requests.tsx";
import { Transcript } from "./transcript.tsx";

/** The live operations shared by Sand and apps that host Sand sessions. */
export interface SessionChatApi {
  subscribe(id: string, after: number, onEvent: (event: StreamEvent) => void): () => void;
  markRead(id: string): Promise<void>;
  sendPrompt(id: string, text: string, intent: "queue" | "steer"): Promise<void>;
  cancelPrompt(id: string, promptId: string): Promise<void>;
  configure(id: string, settings: { model: string }): Promise<void>;
  setApprovalMode(id: string, approvalMode: ApprovalMode): Promise<void>;
  retryPrompt(id: string, promptId: string, model?: string): Promise<void>;
  answerRequest(id: string, requestId: string, decision: RequestDecision): Promise<void>;
}

/** Keeps the snapshot and durable stream in the same store, reloading only after a resync frame. */
export function useSessionStore(snapshot: SessionSnapshot, api: SessionChatApi, onResync: () => void): SessionStore {
  const store = useMemo(() => new SessionStore(snapshot), [snapshot]);
  useSyncExternalStore(store.subscribeMeta, () => store.metaVersion);
  useEffect(() => api.subscribe(snapshot.session.id, store.lastSeq, (event) => {
    if (event.type === "resync") onResync();
    else store.apply(event);
  }), [api, snapshot.session.id, store, onResync]);
  useEffect(() => { void api.markRead(snapshot.session.id); }, [api, snapshot.session.id, store.session.status, store.session.attention]);
  return store;
}

/** Shared requests, transcript, failure recovery, queue, and composer used by both web apps. */
export function SessionConversation({
  store,
  api,
  models,
  focusId,
  onOpenPane,
  onShowItem,
  beforeTranscript,
}: {
  store: SessionStore;
  api: SessionChatApi;
  models: ModelChoice[];
  focusId?: string;
  onOpenPane?: (paneId: string) => void;
  onShowItem?: (itemId?: string) => void;
  beforeTranscript?: ReactNode;
}) {
  const id = store.session.id;
  const ended = store.session.status === "archived";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {store.requests.length > 0 && !ended && (
        <div className="scrollbar-thin max-h-[55%] shrink-0 space-y-2 overflow-y-auto border-b border-border bg-background p-2 sm:px-4" aria-label="Open requests">
          <div className="mx-auto max-w-[820px] space-y-2">
            {store.requests.map((request) => (
              <RequestCard key={request.id} req={request} onAnswer={(decision) => void api.answerRequest(id, request.id, decision)}
                onShow={request.toolCallItemId ? () => onShowItem?.(request.toolCallItemId) : undefined} />
            ))}
          </div>
        </div>
      )}
      <Transcript store={store} focusId={focusId} onOpenPane={onOpenPane} before={beforeTranscript} />
      {!ended && (
        <Composer session={store.session} queue={store.queue} usage={store.usage} models={models}
          above={store.failure && <FailurePanel key={store.failure.promptId} failure={store.failure} models={models}
            onRetry={(promptId, model) => api.retryPrompt(id, promptId, model)} />}
          onModel={(model) => api.configure(id, { model })}
          onApprovalMode={(mode) => api.setApprovalMode(id, mode)}
          onSend={(text, intent) => { void api.sendPrompt(id, text, intent); }}
          onCancelQueued={(promptId) => { void api.cancelPrompt(id, promptId); }} />
      )}
    </div>
  );
}

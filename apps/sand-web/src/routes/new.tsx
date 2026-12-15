// New chat (docs/ui-plan.md, phase 3d): a prompt box with selectors, not a form. The first prompt starts the work.
// - Where "New cloud sandbox": POST /v1/sessions with `sandbox.new`. The session opens at once; the transcript
//   shows the progress, and the prompt starts when the agent is ready.
// - A sandbox with a chat: the prompt goes to that chat. A prompt for a stopped cloud sandbox starts it.
// - A sandbox with a link and no chat: POST /v1/sessions with `sandboxId` and `startBridge`.
// - Where "New Docker sandbox on <computer>" (docs/host-agent.md, section 7): POST /v1/sessions with
//   `sandbox.new.computer` and the repositories; the local agent of the computer makes the sandbox and clones them.
//   Only online computers of the same release show.
// Preview.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowUp, Bot, Cpu, Cloud, Container, MessageSquare, RotateCw, ShieldCheck } from "lucide-react";
import { RepositoryPicker } from "@sand/ui-session/components/repository-picker.tsx";
import { api } from "@/api.ts";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { accountQuery, computersQuery, harnessesQuery, modelsQuery, repositoriesQuery, repositoryCheckQuery, sandboxesQuery, sessionQuery } from "@sand/ui-session/lib/queries.ts";
import { createSessionMutation, startBridgeMutation } from "@sand/ui-session/lib/mutations.ts";
import { chatApi } from "@/data/chat.ts";
import type { BridgeStart, SandboxInfo } from "@sand/client-core/types.ts";
import type { ApprovalMode } from "@sand/client-core/types.ts";
import { PageHeader } from "@/components/shell.tsx";
import { COMPUTER_NETWORK_NOTICE } from "@/components/computers.tsx";
import { ModelSelect } from "@sand/ui-session/components/model-select.tsx";
import { ApprovalModeSelect } from "@sand/ui-session/components/approval-mode-select.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";
import { checkState, needsCheck, OUTSIDE_LIST_LINE, outsideList, repoBindings, reposReady, type RepoCheckState } from "@/lib/new-repos.ts";

/** The value of the Where selector for a new cloud sandbox. A sandbox ID never has this value. */
const NEW = "new";
/** The start of the value of the Where selector for a new sandbox on a computer of the local agent. */
const ON = "computer:";

const modelKey = (harness: string) => `sand.model.${harness}`;
/** The model that the person chose for a harness the last time. Local storage can be blocked. */
function savedModel(harness: string): string | null {
  try { return localStorage.getItem(modelKey(harness)); } catch { return null; }
}
function saveModel(harness: string, model: string) {
  try { localStorage.setItem(modelKey(harness), model); } catch { /* a private window: no memory, no problem */ }
}

/** A query as the page reads it: `undefined` while it loads, `null` when it failed. */
function settled<T>(query: UseQueryResult<T>): T | null | undefined {
  return query.isPending ? undefined : query.isError ? (query.data ?? null) : query.data;
}

export function NewSessionPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  // The route loader started these queries; cached values show at once.
  const overview = useQuery(sandboxesQuery(api)).data;
  const repoList = settled(useQuery(repositoriesQuery(api)));
  const repos = repoList?.repositories ?? null;
  const harnesses = useQuery(harnessesQuery(api)).data;
  const computerList = settled(useQuery(computersQuery(api)));
  // An agent of another release cannot make a sandbox: Settings → Computers says "run sand update".
  const computers = (computerList?.computers ?? []).filter((c) => c.online && !c.outdated);
  const account = useQuery(accountQuery(api)).data;
  const create = useMutation(createSessionMutation(api));
  const restartBridge = useMutation(startBridgeMutation(api));
  const { sandbox: preset } = useSearch({ from: "/new" });
  const [where, setWhere] = useState<string | null>(preset ?? null);
  const [harness, setHarness] = useState("omp");
  const [selRepos, setSelRepos] = useState<string[]>([]);
  /** The ref (a branch, a tag or a commit ID) of each selected repository. Empty: the default branch. */
  const [refs, setRefs] = useState<Record<string, string>>({});
  /** The checks of the typed repositories (a key or a URL that is not in the list of the Git login). */
  const [checks, setChecks] = useState<Record<string, RepoCheckState>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("auto");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A session that the control plane made, but its bridge did not start. */
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const cloud = overview?.cloud && overview.terminals ? overview.cloud : null;
  const sandboxes = overview?.sandboxes ?? [];
  const usable = (s: SandboxInfo) => s.chatSessionId !== null || s.reachable;
  // The default: a new cloud sandbox. With no cloud: the first sandbox that can take the prompt.
  const chosen = where ?? (cloud ? NEW : sandboxes.find(usable)?.id ?? (computers[0] ? `${ON}${computers[0].id}` : null));
  const computer = chosen?.startsWith(ON) ? computers.find((c) => `${ON}${c.id}` === chosen) ?? null : null;
  const sandbox = chosen && chosen !== NEW && !computer ? sandboxes.find((s) => s.id === chosen) ?? null : null;
  const isNew = chosen === NEW && cloud !== null;
  /** A new sandbox (in the cloud or on a computer): it takes repositories. */
  const makes = isNew || computer !== null;
  const fixedAgent = sandbox !== null && sandbox.chatSessionId !== null;
  const activeChatId = sandbox?.chatSessionId ?? null;
  // The approval mode of the existing chat: the cached session, loaded again when it is older than 30 s.
  const chatQuery = useQuery({ ...sessionQuery(api, activeChatId ?? ""), enabled: activeChatId !== null, staleTime: 30_000 });
  const chatApproval = useMemo(() => {
    if (!activeChatId || chatQuery.isPending) return undefined;
    if (chatQuery.isError && !chatQuery.data) return { sessionId: activeChatId, mode: undefined, error: chatQuery.error.message };
    return chatQuery.data
      ? { sessionId: activeChatId, mode: chatQuery.data.snapshot.session.config.approvalMode ?? "auto", error: undefined }
      : { sessionId: activeChatId, mode: undefined, error: "The existing chat could not be loaded." };
  }, [activeChatId, chatQuery.isPending, chatQuery.isError, chatQuery.error, chatQuery.data]);
  const existingApproval = chatApproval;
  useEffect(() => {
    if (!activeChatId) setApprovalMode("auto");
    else if (existingApproval?.mode) setApprovalMode(existingApproval.mode);
  }, [activeChatId, existingApproval]);
  const signedIn = account?.harnesses.find((h) => h.id === harness)?.signedIn ?? true;
  // The models of the account for this harness. `undefined`: not loaded yet.
  const modelList = settled(useQuery(modelsQuery(api, harness)));
  const available = modelList?.models ?? [];
  const wanted = picked ?? savedModel(harness);
  // The choice of the person, else the saved one, else the default; only a model that the account can use.
  const model = (wanted && available.some((m) => m.id === wanted) ? wanted : modelList?.default) ?? undefined;
  const noModel = !fixedAgent && modelList !== undefined && modelList !== null && available.length === 0;
  const listed = useMemo(() => repos ?? [], [repos]);
  const reposOk = !makes || reposReady(selRepos, listed, checks);
  const ready = !busy && !noModel && reposOk && prompt.trim() !== "" && (isNew || computer !== null || (sandbox !== null && usable(sandbox))) && (!fixedAgent || existingApproval?.mode !== undefined);

  // A typed key or URL (also an Azure DevOps address) is accepted when the control plane says that it is reachable.
  useEffect(() => {
    if (!makes || repoList === undefined) return;
    for (const key of selRepos) {
      if (!needsCheck(key, listed) || checks[key]) continue;
      setChecks((current) => ({ ...current, [key]: { state: "checking" } }));
      client.fetchQuery(repositoryCheckQuery(api, key)).then(
        (answer) => setChecks((current) => ({ ...current, [key]: checkState(answer) })),
        (failure) => setChecks((current) => ({ ...current, [key]: { state: "bad", message: failure instanceof Error ? failure.message : String(failure) } })),
      );
    }
  }, [client, makes, repoList, selRepos, listed, checks]);

  useEffect(() => ref.current?.focus(), []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 280) + "px";
  }, [prompt]);

  const open = (id: string) => void navigate({ to: "/s/$id", params: { id } });
  const settle = (id: string, bridge: BridgeStart | undefined) => {
    if (bridge?.state === "failed") setFailed({ id, message: bridge.message });
    else open(id);
  };

  const submit = async () => {
    if (!ready) return;
    const text = prompt.trim();
    setBusy(true);
    setError(null);
    try {
      if (isNew) {
        const { id } = await create.mutateAsync({
          newSandbox: true, backendId: cloud!.backend, harness, repos: selRepos, repositoryBindings: repoBindings(selRepos, refs),
          environment: "", prompt: text, approvalMode, ...(model ? { model } : {}),
        });
        return open(id);
      }
      if (computer) {
        const { id } = await create.mutateAsync({
          newSandbox: true, computerId: computer.id, backendId: "docker", harness, repos: selRepos, repositoryBindings: repoBindings(selRepos, refs),
          environment: "", prompt: text, approvalMode, ...(model ? { model } : {}),
        });
        return open(id);
      }
      if (sandbox?.chatSessionId) {
        if (approvalMode !== existingApproval?.mode) await chatApi.setApprovalMode(sandbox.chatSessionId, approvalMode);
        await chatApi.sendPrompt(sandbox.chatSessionId, text, "queue");
        return open(sandbox.chatSessionId);
      }
      const { id, bridge } = await create.mutateAsync({ sandboxId: sandbox!.id, backendId: sandbox!.backend.id, harness, repos: [], environment: "", prompt: text, approvalMode, ...(model ? { model } : {}) });
      settle(id, bridge);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    if (!failed) return;
    setBusy(true);
    try {
      settle(failed.id, await restartBridge.mutateAsync(failed.id));
    } catch (e) {
      setFailed({ id: failed.id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  if (failed) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader back title="New chat" />
        <div className="mx-auto max-w-xl space-y-3 p-4" role="alert">
          <p className="text-[14px] font-medium">The chat exists, but its agent did not start.</p>
          <p className="rounded-md border border-border bg-muted p-2.5 font-mono text-xs break-words text-danger">{failed.message}</p>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={() => open(failed.id)}>Open the chat</Button>
            <Button variant="default" disabled={busy} onClick={() => void retry()}><RotateCw />Try again</Button>
          </div>
        </div>
      </div>
    );
  }

  const hint = isNew
    ? "A new cloud sandbox starts for this chat. This takes about one minute. The chat opens now and shows the progress."
    : computer
      ? `The local agent of ${computer.name} makes a Docker sandbox for this chat. The chat opens now and shows the progress. ${COMPUTER_NETWORK_NOTICE}`
    : sandbox?.chatSessionId
      ? `The prompt goes to the chat of ${sandbox.name}.${sandbox.state === "stopped" || sandbox.state === "idle" ? " The sandbox starts first." : ""}`
      : sandbox
        ? `A new chat starts in ${sandbox.name}.`
        : overview && !cloud && sandboxes.length === 0
          ? "You have no sandbox. Make one with \"sand new <name>\", then run \"sand agent <name>\". Or run \"sand host enable\" on your computer: the web app can then make sandboxes there."
          : "";
  const WhereIcon = isNew || sandbox?.backend.kind === "azure" ? Cloud : Container;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back title="New chat" />
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-3 py-6 sm:px-4">
        <div className="w-full max-w-[720px]">
          <h1 className="mb-4 text-center text-xl font-semibold tracking-tight">What must the agent do?</h1>
          <form className="rounded-xl border border-input bg-card shadow-sm focus-within:border-ring" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            {makes && (
              <RepositoryPicker
                className="mx-2.5 mt-2.5"
                label="Repositories"
                repositories={repos ?? []}
                selected={selRepos}
                onChange={setSelRepos}
                loading={repoList === undefined}
              />
            )}
            {makes && selRepos.length > 0 && (
              <ul aria-label="Refs of the repositories" className="mx-2.5 mt-1.5 flex flex-col gap-1">
                {selRepos.map((key) => {
                  const check = needsCheck(key, listed) ? checks[key] : undefined;
                  return (
                    <li key={key} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                      <span className="max-w-[min(60vw,20rem)] truncate font-mono">{key}</span>
                      <input
                        aria-label={`Ref of ${key}`}
                        value={refs[key] ?? ""}
                        onChange={(e) => setRefs((current) => ({ ...current, [key]: e.target.value }))}
                        placeholder={check?.state === "ok" && check.defaultBranch ? `branch, tag or commit (default: ${check.defaultBranch})` : "branch, tag or commit (default branch)"}
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 font-mono text-[13px] focus:outline-none"
                      />
                      {check?.state === "checking" && <span className="text-muted-foreground">Checking…</span>}
                      {check?.state === "bad" && <span role="alert" className="w-full text-danger">{check.message}</span>}
                      {outsideList(key, listed, repoList?.outsideList ?? [], checks) && <span className="w-full text-warn">{OUTSIDE_LIST_LINE}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
            <textarea ref={ref} value={prompt} rows={3} onChange={(e) => setPrompt(e.target.value)} aria-label="Prompt"
              placeholder="Describe the task. Enter sends it, Shift+Enter makes a new line."
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) { e.preventDefault(); void submit(); } }}
              className="block max-h-[280px] min-h-[76px] w-full resize-none bg-transparent px-3 pt-3 pb-1 text-[15px] leading-6 placeholder:text-muted-foreground focus:outline-none" />
            <div className="flex flex-wrap items-center gap-1 px-1.5 pb-1.5">
              <Chip icon={<WhereIcon className="size-3.5" />} label="Where">
                <select aria-label="Where" value={chosen ?? ""} onChange={(e) => setWhere(e.target.value)} className={chipSelect}>
                  {!chosen && <option value="">Choose a sandbox</option>}
                  {cloud && <option value={NEW}>New cloud sandbox</option>}
                  {computers.map((c) => <option key={c.id} value={`${ON}${c.id}`}>New Docker sandbox on {c.name}</option>)}
                  {sandboxes.length > 0 && (
                    <optgroup label="Your sandboxes">
                      {sandboxes.map((s) => (
                        <option key={s.id} value={s.id} disabled={!usable(s)}>
                          {s.name} · {s.backend.label}{s.chatSessionId ? " · chat" : ""}{s.state !== "running" ? ` · ${s.state}` : ""}{!usable(s) ? ` · run "sand agent ${s.name}"` : ""}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </Chip>
              {!fixedAgent && (
                <Chip icon={<Bot className="size-3.5" />} label="Harness">
                  <select aria-label="Harness" value={harness} onChange={(e) => setHarness(e.target.value)} className={chipSelect}>
                    {(harnesses ?? [{ id: "omp", label: "OMP" }]).map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
                  </select>
                </Chip>
              )}
              {!fixedAgent && available.length > 0 && (
                <Chip icon={<Cpu className="size-3.5" />} label="Model">
                  <ModelSelect label="Model" value={model} models={available} className={chipSelect}
                    onChange={(m) => { setPicked(m); saveModel(harness, m); }} />
                </Chip>
              )}
              <Chip icon={<ShieldCheck className="size-3.5" />} label="Approval mode">
                <ApprovalModeSelect compact value={approvalMode} onChange={setApprovalMode} disabled={fixedAgent && existingApproval?.mode === undefined} className={chipSelect} />
              </Chip>
              {fixedAgent && (
                <span className="flex h-7 items-center gap-1 px-1.5 text-xs text-muted-foreground"><MessageSquare className="size-3.5" />The chat of the sandbox</span>
              )}
              <Button type="submit" variant="default" size="iconSm" disabled={!ready} aria-label="Start" title="Start (Enter)" className="ml-auto rounded-lg">
                <ArrowUp />
              </Button>
            </div>
          </form>
          <div className="mt-2 min-h-[1.25rem] px-1 text-[12px] text-muted-foreground" aria-live="polite">
            {busy ? (isNew ? "Making the chat…" : "Starting…") : hint}
          </div>
          {makes && repoList?.login === "missing" && <p className="px-1 text-[12px] text-muted-foreground">Sign in to GitHub under Settings to clone a repository into the new sandbox.</p>}
          {!fixedAgent && !signedIn && <p className="px-1 text-[12px] text-warn">You are not signed in to this harness. Sign in under Settings.</p>}
          {existingApproval?.error && <p role="alert" className="px-1 text-[13px] text-danger">{existingApproval.error}</p>}
          {noModel && (
            <p role="alert" className="px-1 text-[13px] text-danger">
              {modelList?.error ?? "No model is available for your account."} Log in to GitHub Copilot with <code className="font-mono">sand login github-copilot</code>, then reload this page.
            </p>
          )}
          {error && <p role="alert" className="px-1 text-[13px] text-danger">{error}</p>}
        </div>
      </div>
    </div>
  );
}

const chipSelect = "h-7 max-w-[14rem] cursor-pointer [field-sizing:content] truncate rounded-md bg-transparent pr-1 text-xs text-foreground focus:outline-none";

/** A selector in the toolbar of the prompt box, as the model selector of the composer. */
function Chip({ icon, label, children }: { icon: React.ReactNode; label: string; children: React.ReactNode }) {
  return (
    <label title={label} className="flex h-7 items-center gap-1 rounded-md pl-1.5 text-muted-foreground hover:bg-accent">
      {icon}
      {children}
    </label>
  );
}

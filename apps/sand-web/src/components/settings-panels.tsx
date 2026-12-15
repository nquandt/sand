// The panels of the Settings page that came from the old page (src/web/index.html): the provider logins, the
// users of the control plane (administrators only), the install of the CLI, and the install of the app.
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Download, ExternalLink, KeyRound, RefreshCw, Smartphone } from "lucide-react";
import { api } from "@/api.ts";
import type { NotifyEvent } from "@sand/client-core/api.ts";
import type { LoginPrompt, ReleaseDownload } from "@sand/client-core/types.ts";
import { loginsQuery, notifyQuery, releaseQuery, servicesQuery, usersQuery } from "@sand/ui-session/lib/queries.ts";
import {
  deleteTeamsNotifyMutation, downloadMutation, grantServiceMutation, loginDone, pollLoginMutation, putTeamsNotifyMutation, putUserMutation,
  revokeServiceMutation, runMutation, startLoginMutation, testTeamsNotifyMutation,
} from "@sand/ui-session/lib/mutations.ts";
import { ServicesPanelContent } from "@/components/service-grants.tsx";
import { isAppleMobile, isInstalledApp, useInstallPrompt } from "@/lib/install.ts";
import { useNow } from "@sand/ui-session/lib/hooks.ts";
import { relTime } from "@sand/ui-session/lib/utils.ts";
import { Badge } from "@sand/ui-session/components/ui/badge.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";
import { Input, Label, Select } from "@sand/ui-session/components/ui/input.tsx";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- the logins

/**
 * The logins to the model providers and the Git hosts. A "service" login opens a device code page: the page
 * polls until the login completes. An "upload" login needs the CLI on the computer of the person.
 */
export function LoginsPanel({ onChange }: { onChange?: () => void }) {
  const client = useQueryClient();
  // Not persisted (data/persist-rules.ts): the logins load at each visit.
  const query = useQuery(loginsQuery(api));
  const logins = query.data;
  const error = query.error ? query.error.message : null;
  const [prompts, setPrompts] = useState<Record<string, LoginPrompt>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const live = useRef(true);
  const now = useNow();
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const start = async (provider: string) => {
    setFailures(({ [provider]: _, ...rest }) => rest);
    try {
      // The device code and the ticket stay in this view: a mutation, never in the cache.
      const started = await runMutation(client, startLoginMutation(api), provider);
      // A login with no step of the person (Azure DevOps, from the Entra sign-in) is complete at once.
      if (started.status !== "ok") {
        const { prompt, ticket } = started;
        setPrompts((p) => ({ ...p, [provider]: prompt }));
        const wait = Math.max(prompt.intervalSeconds || 5, 1) * 1000;
        // Stop when the page closes. The ticket expires on the service.
        while (live.current) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (!live.current || await runMutation(client, pollLoginMutation(api), { provider, ticket }) === "ok") break;
        }
      }
    } catch (e) {
      setFailures((f) => ({ ...f, [provider]: message(e) }));
    }
    if (!live.current) return;
    setPrompts(({ [provider]: _, ...rest }) => rest);
    await loginDone(client);
    onChange?.();
  };

  if (error) return <p role="alert" className="text-[13px] text-danger">The logins did not load: {error}</p>;
  if (!logins) return <p className="text-xs text-muted-foreground">Loading…</p>;
  if (logins.length === 0) return <p className="text-[13px] text-muted-foreground">This control plane has no providers.</p>;

  return (
    <ul className="divide-y divide-border rounded-md border border-border">
      {logins.map((l) => {
        const prompt = prompts[l.provider];
        const ok = l.status === "ok";
        const failure = failures[l.provider];
        return (
          <li key={l.provider} className="space-y-1.5 px-3 py-2" data-testid={`login-${l.provider}`}>
            <div className="flex items-center gap-2">
              <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="flex-1 truncate text-[13px] font-medium">
                {l.host || l.provider}
                <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">{l.kind === "git" ? "Git" : "Model"}</span>
              </span>
              <Badge tone={ok ? "ok" : l.status === "none" ? "outline" : "warn"}>{ok ? "Signed in" : l.status === "none" ? "Not signed in" : "Sign in again"}</Badge>
              {!ok && !prompt && l.flow === "service" && <Button size="sm" onClick={() => void start(l.provider)}>Sign in</Button>}
            </div>
            {prompt && (
              <p className="text-[12px]">
                Open <a href={prompt.url} target="_blank" rel="noopener" className="inline-flex items-center gap-0.5 underline">{prompt.url}<ExternalLink className="size-3" /></a>
                {prompt.code && <> and type the code <CopyCode text={prompt.code} /></>}. This page then continues.
              </p>
            )}
            {!ok && !prompt && l.flow === "upload" && (
              <p className="text-[11px] text-muted-foreground">Run on your computer: <code className="font-mono">sand login {l.provider}</code></p>
            )}
            {ok && l.updatedAt && <p className="text-[11px] text-muted-foreground">Changed {relTime(Date.parse(l.updatedAt), now)}</p>}
            {!ok && !prompt && l.lastError && <p className="text-[11px] text-warn">{l.lastError}</p>}
            {failure && <p role="alert" className="text-[11px] text-danger">{failure}</p>}
          </li>
        );
      })}
    </ul>
  );
}

function CopyCode({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className="inline-flex items-center gap-1 rounded bg-muted px-1.5 font-mono text-[12px] font-semibold"
      title="Copy" onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
      {text}{copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </button>
  );
}

// ---------------------------------------------------------------- the users

const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The users of the control plane. Only a configured administrator sees this panel. */
export function UsersPanel() {
  // Not persisted (data/persist-rules.ts): only an administrator sees the list.
  const query = useQuery(usersQuery(api));
  const users = query.data;
  const put = useMutation(putUserMutation(api));
  const busy = query.isFetching || put.isPending;
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [email, setEmail] = useState("");
  const [objectId, setObjectId] = useState("");
  const now = useNow();
  const loadError = query.error ? query.error.message : null;
  const load = async () => {
    const result = await query.refetch();
    setStatus(result.error ? { text: result.error.message, error: true } : null);
  };

  const save = async (id: string, label: string, enabled: boolean, membershipChange: boolean) => {
    if (membershipChange && !confirm(`${enabled ? "Enable" : "Disable"} access for ${label || id} (${id})? This changes the access to all of the service. Sessions that run can continue after you disable the access.`)) return;
    setStatus({ text: "Saving…" });
    try {
      // The answer goes into the cached list (sorted by object ID).
      await put.mutateAsync({ objectId: id, email: label, enabled });
      setStatus({ text: "Saved. The e-mail is a label only: nobody verifies it." });
      return true;
    } catch (e) {
      setStatus({ text: message(e), error: true });
      return false;
    }
  };

  const id = objectId.trim().toLowerCase();
  const existing = users?.find((u) => u.objectId === id);
  const submit = async () => {
    // A new user gets access. A known user keeps the access state: only the label changes.
    if (await save(id, email.trim(), existing ? existing.enabled : true, !existing)) { setEmail(""); setObjectId(""); }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[11px] text-muted-foreground">{users ? `${users.length} users` : "Loading…"}</span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load()}><RefreshCw />Reload</Button>
      </div>
      {users && (
        <ul className="divide-y divide-border rounded-md border border-border" aria-busy={busy}>
          {users.map((u) => (
            <li key={u.objectId} className="space-y-1 px-3 py-2" data-testid={`user-${u.objectId}`}>
              <div className="flex items-center gap-2">
                <span className="flex-1 truncate text-[13px] font-medium">{u.email || <span className="text-muted-foreground">No e-mail label</span>}</span>
                {u.admin && <Badge tone="violet">Administrator</Badge>}
                <Badge tone={u.enabled ? "ok" : "outline"}>{u.enabled ? "Enabled" : "Disabled"}</Badge>
              </div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">{u.objectId}</div>
              <div className="text-[11px] text-muted-foreground">
                {u.source === "configured" ? "Configured membership" : "Managed membership"}
                {u.updatedAt && <> · changed {relTime(Date.parse(u.updatedAt), now)}</>}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEmail(u.email); setObjectId(u.objectId); setStatus({ text: "Save changes the label. The access state stays. Use the access button to change it." }); }}>Edit label</Button>
                <Button size="sm" variant="ghost" className={u.enabled && !u.admin ? "text-danger" : undefined} disabled={busy || u.admin}
                  title={u.admin ? "An administrator is always enabled." : undefined}
                  onClick={() => void save(u.objectId, u.email, !u.enabled, true)}>
                  {u.admin ? "Always enabled" : u.enabled ? "Disable access" : "Enable access"}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <form className="space-y-2 rounded-md border border-border p-3" onSubmit={(e) => { e.preventDefault(); if (OBJECT_ID.test(id) && !busy) void submit(); }}>
        <div className="text-[13px] font-semibold">{existing ? "Change the label" : "Add a user"}</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="user-email">E-mail label</Label>
            <Input id="user-email" type="email" value={email} autoComplete="off" onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="user-oid">Entra object ID</Label>
            <Input id="user-oid" value={objectId} autoComplete="off" spellCheck={false} className="font-mono" placeholder="00000000-0000-0000-0000-000000000000" onChange={(e) => setObjectId(e.target.value)} />
          </div>
        </div>
        {objectId && !OBJECT_ID.test(id) && <p className="text-[11px] text-danger">The object ID must be a UUID.</p>}
        <div className="flex gap-2">
          <Button type="submit" size="sm" variant="default" disabled={busy || !users || !OBJECT_ID.test(id)}>{existing ? "Save the label" : "Add and enable"}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEmail(""); setObjectId(""); setStatus(null); }}>Clear</Button>
        </div>
      </form>
      {status && <p role={status.error ? "alert" : "status"} className={status.error ? "text-[12px] text-danger" : "text-[11px] text-muted-foreground"}>{status.text}</p>}
      {!status && loadError && <p role="alert" className="text-[12px] text-danger">{loadError}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- the CLI

const TARGET_NAMES: Record<string, string> = {
  "windows-x64": "Windows",
  "darwin-arm64": "macOS (Apple silicon)",
  "darwin-x64": "macOS (Intel)",
  "linux-x64": "Linux (x64)",
  "linux-arm64": "Linux (arm64)",
};

/** The release target of the computer of this browser. The person can select a different one. */
async function browserTarget(): Promise<string> {
  const data = (navigator as { userAgentData?: { platform?: string; getHighEntropyValues(h: string[]): Promise<{ architecture?: string }> } }).userAgentData;
  const system = (data?.platform || navigator.platform || "").toLowerCase();
  let arch = "";
  try { arch = (await data?.getHighEntropyValues(["architecture"]))?.architecture ?? ""; } catch { /* Not all browsers tell it. */ }
  if (system.startsWith("win")) return "windows-x64";
  if (system.startsWith("mac")) return arch === "x86" ? "darwin-x64" : "darwin-arm64";
  if (system.includes("linux")) return arch === "arm" || /aarch64|arm64/.test(navigator.userAgent) ? "linux-arm64" : "linux-x64";
  return "";
}

/** The terminal command that downloads, installs, and connects `sand`. The address has a download ticket. */
export function installCommand(target: string, d: ReleaseDownload): string {
  if (target === "windows-x64") {
    return `curl.exe -fL -o sand-new.exe "${d.address}"; if ($?) { .\\sand-new.exe install --control ${d.control} --path; Remove-Item sand-new.exe }`;
  }
  return `curl -fL -o sand-new "${d.address}" && chmod +x sand-new && ./sand-new install --control ${d.control} --path; rm -f sand-new`;
}

export function InstallCliPanel() {
  const query = useQuery(releaseQuery(api));
  const [mine, setMine] = useState<string>();
  const [chosen, setChosen] = useState<string>();
  // The download address has a ticket: a mutation, thus never in the cache and never persisted.
  const get = useMutation(downloadMutation(api));
  const [download, setDownload] = useState<{ target: string; value: ReleaseDownload } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    void browserTarget().then((t) => { if (live) setMine(t); });
    return () => { live = false; };
  }, []);

  if (query.isPending || mine === undefined) return <p className="text-xs text-muted-foreground">Loading…</p>;
  const release = query.data ?? null;
  if (release === null) return <p className="text-[13px] text-muted-foreground">{query.error ? `The release did not load: ${query.error.message}` : "This control plane has no release of the CLI."}</p>;
  const target = chosen ?? (release.targets.includes(mine) ? mine : (release.targets[0] ?? ""));
  const setTarget = setChosen;
  const busy = get.isPending;
  const error = get.error ? get.error.message : null;

  const make = () => {
    get.mutate(target, {
      onSuccess: (value) => setDownload({ target, value }),
      onError: () => setDownload(null),
    });
  };
  const command = download ? installCommand(download.target, download.value) : "";

  return (
    <div className="space-y-2">
      <p className="text-[11px] text-muted-foreground">This control plane has sand {release.version}. The command downloads the program, installs it, and connects it to this control plane.</p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (target && !busy) make(); }}>
        <div className="space-y-1">
          <Label htmlFor="cli-target">Computer</Label>
          <Select id="cli-target" value={target} onChange={(e) => { setTarget(e.target.value); setDownload(null); }}>
            {release.targets.filter((t) => TARGET_NAMES[t]).map((t) => <option key={t} value={t}>{TARGET_NAMES[t]}</option>)}
          </Select>
        </div>
        <Button type="submit" size="sm" variant="default" disabled={!target || busy}><Download />{busy ? "Getting…" : "Get the install command"}</Button>
      </form>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {download && (
        <div className="space-y-1.5">
          <div className="relative">
            <pre className="scrollbar-thin overflow-x-auto rounded-md bg-muted p-2.5 pr-10 font-mono text-[11px] whitespace-pre-wrap break-all" data-testid="install-command">{command}</pre>
            <Button size="sm" variant="ghost" className="absolute top-1 right-1" title="Copy"
              onClick={() => void navigator.clipboard.writeText(command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
              {copied ? <Check /> : <Copy />}
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {download.target === "windows-x64" ? "Paste the command in PowerShell. " : "Paste the command in a terminal. "}
            Then open a new terminal and run <code className="font-mono">sand signin</code>. The command works for 10 minutes.{" "}
            <a href={download.value.address} className="underline">Download the program only</a>.
          </p>
          <p className="truncate font-mono text-[10px] text-muted-foreground" title={download.value.sha256}>SHA-256: {download.value.sha256}</p>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the app

/** The install of this page as an app. Not shown when the page already runs as an app. */
export function InstallAppPanel() {
  const install = useInstallPrompt();
  if (isInstalledApp()) return <p className="text-[13px] text-muted-foreground">sand runs as an installed app.</p>;
  if (install) return <Button size="sm" onClick={() => void install()}><Smartphone />Install the app</Button>;
  if (isAppleMobile()) return <p className="text-[13px] text-muted-foreground">In Safari, tap Share, then "Add to Home Screen".</p>;
  return <p className="text-[13px] text-muted-foreground">Use the install item in the menu of your browser. On a phone: "Add to Home screen".</p>;
}

/** Lists services and keeps grant/revoke actions inside the Settings surface. */
export function ServicesPanel() {
  const query = useQuery(servicesQuery(api));
  const grantMutation = useMutation(grantServiceMutation(api));
  // A revoke shows at once (optimistic) and comes back on an error.
  const revokeMutation = useMutation(revokeServiceMutation(api));
  const [actionError, setActionError] = useState<string | null>(null);
  const now = useNow();
  const list = query.data;
  const error = actionError ?? (query.error ? query.error.message : null);
  const busyId = grantMutation.isPending ? grantMutation.variables ?? null : revokeMutation.isPending ? revokeMutation.variables ?? null : null;

  const grant = (appId: string) => {
    setActionError(null);
    grantMutation.mutate(appId, { onError: (e) => setActionError(`Could not grant access: ${message(e)}`) });
  };

  const revoke = (appId: string, label: string) => {
    if (!window.confirm(`Revoke access for ${label}? This service will stop acting for you at once, and its open service and bridge streams will end.`)) return;
    setActionError(null);
    revokeMutation.mutate(appId, { onError: (e) => setActionError(`Could not revoke access: ${message(e)}`) });
  };

  return <ServicesPanelContent list={list} error={error} loading={!list && !error} now={now} busyId={busyId} onGrant={grant} onRevoke={revoke} />;
}

const NOTIFY_EVENT_OPTIONS: { kind: NotifyEvent; label: string }[] = [
  { kind: "needs_input", label: "Questions and choices" },
  { kind: "permission", label: "Tool permission requests" },
  { kind: "escalated", label: "Escalated requests" },
  { kind: "turn_failed", label: "Failed turns" },
  { kind: "turn_done", label: "Completed turns (opt-in)" },
];

/** Personal Teams Workflows destination. The webhook value is write-only and cleared after saving. */
export function TeamsNotificationsPanel() {
  // Not persisted (data/persist-rules.ts). The webhook value never comes back: the answer tells only if it is set.
  const query = useQuery(notifyQuery(api));
  const settings = query.data;
  const put = useMutation(putTeamsNotifyMutation(api));
  const send = useMutation(testTeamsNotifyMutation(api));
  const del = useMutation(deleteTeamsNotifyMutation(api));
  const busy = put.isPending || send.isPending || del.isPending;
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<NotifyEvent[]>([]);
  const [text, setText] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const error = actionError ?? (query.error ? query.error.message : null);
  const [notice, setNotice] = useState<string | null>(null);

  // The form starts from the loaded settings.
  const loaded = query.dataUpdatedAt;
  useEffect(() => {
    if (!query.data) return;
    setEvents(query.data.events);
    setText(query.data.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);

  const begin = () => { setActionError(null); setNotice(null); };
  const fail = (e: Error) => setActionError(message(e));

  const save = () => {
    begin();
    put.mutate({ ...(url.trim() ? { url: url.trim() } : {}), events, text }, {
      onSuccess: () => { setUrl(""); setNotice("Teams notification settings saved."); },
      onError: fail,
    });
  };

  const test = () => {
    begin();
    send.mutate(undefined, { onSuccess: (result) => setNotice(`Test message sent (HTTP ${result.status}).`), onError: fail });
  };

  const remove = () => {
    begin();
    del.mutate(undefined, {
      onSuccess: (current) => { setEvents(current.events); setText(current.text); setUrl(""); setNotice("Personal Teams webhook removed."); },
      onError: fail,
    });
  };

  const toggleEvent = (kind: NotifyEvent, checked: boolean) => {
    setEvents((current) => checked ? [...new Set([...current, kind])] : current.filter((entry) => entry !== kind));
  };

  return (
    <div className="space-y-3">
      {!settings && !error && <p className="text-[12px] text-muted-foreground">Loading Teams settings…</p>}
      {settings && <p className="text-[12px] text-muted-foreground">
        {settings.configured ? `Personal webhook saved (${settings.host ?? "host hidden"}).` : "No personal webhook is set."}
        {settings.defaultChannel ? " The deployment channel is active and receives no question text; your personal webhook overrides it." : ""}
      </p>}
      <label className="block space-y-1 text-[12px]">
        <span className="font-medium">Teams Workflows webhook URL</span>
        <input type="password" autoComplete="new-password" value={url} onChange={(event) => setUrl(event.currentTarget.value)}
          placeholder={settings?.configured ? "Saved; leave blank to keep it" : "Paste a Workflows URL"}
          aria-label="Teams Workflows webhook URL" className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs" />
      </label>
      <fieldset className="space-y-1.5">
        <legend className="text-[12px] font-medium">Notify me about</legend>
        {NOTIFY_EVENT_OPTIONS.map(({ kind, label }) => (
          <label key={kind} className="flex items-center gap-2 text-[12px]">
            <input type="checkbox" checked={events.includes(kind)} onChange={(event) => toggleEvent(kind, event.currentTarget.checked)} />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="flex items-start gap-2 text-[12px]">
        <input type="checkbox" checked={text} onChange={(event) => setText(event.currentTarget.checked)} />
        <span>Include question text in my personal messages. Permission notices name the tool only, never its arguments.</span>
      </label>
      {settings?.lastError && <p className="text-[11px] text-warn">Last delivery status: {settings.lastError}</p>}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {notice && <p role="status" className="text-[12px] text-muted-foreground">{notice}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || (!url.trim() && !settings?.configured)} onClick={save}>Save</Button>
        <Button size="sm" disabled={busy || !settings?.configured} onClick={test}>Send test</Button>
        {settings?.configured && <Button size="sm" disabled={busy} onClick={remove}>Remove personal webhook</Button>}
      </div>
    </div>
  );
}

// Settings: the account, the logins, the users (administrators), the backends, the CLI and the app install, the
// theme, the sign-out. With the control plane, the sign-out goes to Entra.
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Boxes, ChevronRight, Cloud, Container } from "lucide-react";
import { api, apiMode } from "@/api.ts";
import { useQuery } from "@tanstack/react-query";
import { accountQuery, backendsQuery } from "@sand/ui-session/lib/queries.ts";
import { queryClient } from "@/data/query-client.ts";
import { clearPersistedCache } from "@/data/persist.ts";
import { SettingsPageFrame, SettingsSection, SettingsSignOutButton } from "@sand/ui-session/components/settings-page.tsx";
import { Badge } from "@sand/ui-session/components/ui/badge.tsx";
import { ComputersPanel } from "@/components/computers.tsx";
import { InstallCliPanel, InstallAppPanel, LoginsPanel, ServicesPanel, TeamsNotificationsPanel, UsersPanel } from "@/components/settings-panels.tsx";
/** The sign-out: first the cache of the person goes (in memory and in IndexedDB), then the sign-in. */
async function signOut(): Promise<void> {
  await clearPersistedCache(queryClient);
  await api.signOut();
}

export function SettingsPage() {
  const account = useQuery(accountQuery(api)).data;
  const backends = useQuery(backendsQuery(api)).data;
  const [signedOut, setSignedOut] = useState(false);

  return (
    <SettingsPageFrame
      appName="sand"
      version={__APP_VERSION__}
      baseUrl={import.meta.env.BASE_URL}
      back={<Link to="/" aria-label="Back to sessions" className="flex size-10 items-center justify-center rounded-md hover:bg-accent"><svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg></Link>}
      appContent={<><p className="text-[11px] text-muted-foreground">Install this page as an app on a phone or a computer.</p><InstallAppPanel /></>}
      accountContent={(
        <div className="space-y-3">
          {account && <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
            <dt className="text-muted-foreground">Name</dt><dd>{account.name}</dd>
            <dt className="text-muted-foreground">E-mail</dt><dd>{account.email}</dd>
            <dt className="text-muted-foreground">Tenant</dt><dd>{account.tenant}</dd>
            <dt className="text-muted-foreground">Agent identity</dt><dd className="font-mono text-xs">{account.agentIdentity}</dd>
          </dl>}
          {signedOut
            ? <p className="text-[13px] text-muted-foreground">Signed out (mock). Reload the page to sign in again.</p>
            : <SettingsSignOutButton onSignOut={() => void signOut().then(() => setSignedOut(true))} />}
        </div>
      )}
    >
      <SettingsSection title="Logins" hint="The model providers and the Git hosts. The control plane keeps the logins. No login goes into a sandbox."><LoginsPanel /></SettingsSection>
      <SettingsSection title="Services" hint="Review which services may act for you. Revoke access to stop a service acting for you at once."><ServicesPanel /></SettingsSection>
      <SettingsSection title="Notifications" hint="Teams notifications use a personal Workflows webhook sealed by the control plane. The deployment channel, if configured, never receives question text."><TeamsNotificationsPanel /></SettingsSection>
      {account?.admin && <SettingsSection title="Users" hint="The people that can use this control plane. Only an administrator sees this list."><UsersPanel /></SettingsSection>}
      <SettingsSection title="Backends" hint="The backends that you can use. A session shows its backend in the list.">
        <ul className="divide-y divide-border rounded-md border border-border">
          {backends?.map((b) => {
            const Icon = b.kind === "azure" ? Cloud : Container;
            return <li key={b.id} className="flex items-center gap-2.5 px-3 py-2">
              <Icon className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">{b.kind === "azure" ? "Azure" : "Docker"} · {b.label}</div>
                <div className="truncate text-[11px] text-muted-foreground">{b.detail}</div>
              </div>
              <Badge tone={b.state === "online" ? "ok" : "outline"}>{b.state === "online" ? "Online" : "Offline"}</Badge>
            </li>;
          })}
        </ul>
      </SettingsSection>
      <SettingsSection title="Computers" hint="Your computers with the local agent (sand host enable). The web app makes Docker sandboxes on a computer that is online. A revoke stops its agent at once.">
        <ComputersPanel />
      </SettingsSection>
      <SettingsSection title="Sandboxes" hint="See and clean up the sandboxes that run your sessions.">
        <Link to="/sandboxes" className="flex items-center gap-2.5 rounded-md border border-border px-3 py-2 hover:bg-accent">
          <Boxes className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 text-[13px] font-medium">Open sandboxes</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </Link>
      </SettingsSection>
      <SettingsSection title="The sand CLI" hint="Install sand on a computer. Then make sandboxes there with sand new."><InstallCliPanel /></SettingsSection>
      <p className="pb-6 text-[11px] text-muted-foreground">{apiMode === "mock" ? "sand web · mock data · no control plane" : "sand web · preview"}</p>
    </SettingsPageFrame>
  );
}


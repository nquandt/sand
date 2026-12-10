import { LogOut, Monitor, Moon, Sun } from "lucide-react";
import type { ReactNode } from "react";
import { AppSettingsFrame } from "./app-settings.tsx";
import { useAppWide } from "./app-frame.tsx";
import { Button } from "./ui/button.tsx";
import { setTheme, useTheme, type ThemeChoice } from "../lib/theme.ts";
import { cn } from "../lib/utils.ts";

const THEMES: [ThemeChoice, typeof Monitor, string][] = [
  ["system", Monitor, "System"],
  ["light", Sun, "Light"],
  ["dark", Moon, "Dark"],
];

export function PageHeader({ title, sub, back, actions, className }: {
  title: ReactNode;
  sub?: ReactNode;
  back?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const wide = useAppWide();
  return (
    <header className={cn("sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-2 sm:px-3", className)}>
      {back && !wide && back}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">{title}</div>
        {sub && <div className="truncate text-[11px] text-muted-foreground">{sub}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div>
        <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{title}</h2>
        {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function ThemeChoices() {
  const { choice } = useTheme();
  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex w-fit rounded-md border border-border p-0.5">
      {THEMES.map(([value, Icon, label]) => (
        <button key={value} role="radio" aria-checked={choice === value} onClick={() => setTheme(value)}
          className={`flex min-h-10 items-center gap-1.5 rounded px-3 py-1 text-[13px] ${choice === value ? "bg-accent font-medium" : "text-muted-foreground"}`}>
          <Icon className="size-3.5" />{label}
        </button>
      ))}
    </div>
  );
}

export function SettingsPageFrame({ appName, version, baseUrl, back, appContent, accountContent, children }: {
  appName: string;
  version: string;
  baseUrl: string;
  back?: ReactNode;
  appContent?: ReactNode;
  accountContent: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back={back} title="Settings" />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-xl space-y-6 p-4">
          <Section title="Theme"><ThemeChoices /></Section>
          <Section title="The app" hint="Build information and cache-clearing reload.">
            {appContent}
            <AppSettingsFrame appName={appName} version={version} baseUrl={baseUrl} />
          </Section>
          <Section title="Account">{accountContent}</Section>
          {children}
        </div>
      </div>
    </div>
  );
}

export function SettingsSection({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <Section title={title} hint={hint}>{children}</Section>;
}

export function SettingsSignOutButton({ onSignOut }: { onSignOut: () => void }) {
  return <Button variant="outline" className="text-danger" onClick={onSignOut}><LogOut />Sign out</Button>;
}

import type { ServiceEntry, ServiceGrant, ServiceList } from "@sand/client-core/api.ts";
import { EmptyState, ErrorState, LoadingState } from "@sand/ui-session/components/app-state.tsx";
import { Badge } from "@sand/ui-session/components/ui/badge.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";

type ServiceGrantState = "not granted" | "active" | "expired" | "revoked";

export function serviceGrantState(grant: ServiceGrant | null, now: number): ServiceGrantState {
  if (!grant) return "not granted";
  if (grant.revokedAt) return "revoked";
  return Date.parse(grant.expiresAt) > now ? "active" : "expired";
}

export interface ServicesPanelContentProps {
  list: ServiceList | undefined;
  error: string | null;
  loading: boolean;
  now: number;
  busyId: string | null;
  onGrant: (appId: string) => void;
  onRevoke: (appId: string, label: string) => void;
}

/** The rendered states of the Services section; separated so each state is directly testable. */
export function ServicesPanelContent({ list, error, loading, now, busyId, onGrant, onRevoke }: ServicesPanelContentProps) {
  if (!list) {
    if (error) return <ErrorState>Services could not be loaded: {error}</ErrorState>;
    return <LoadingState label={loading ? "Loading services…" : "Services are unavailable."} />;
  }

  if (list.services.length === 0 && list.unlisted.length === 0) {
    return <div className="space-y-2">{error && <ErrorState>Services could not be updated: {error}</ErrorState>}<EmptyState>No services are configured.</EmptyState></div>;
  }

  return (
    <div className="space-y-2">
      {error && <ErrorState>Services could not be updated: {error}</ErrorState>}
      <ul className="space-y-2">
        {list.services.map((service) => (
          <ServiceGrantRow key={service.appId} appId={service.appId} name={service.name} modes={service.modes}
            grant={service.grant} now={now} busy={busyId !== null} onGrant={onGrant} onRevoke={onRevoke} />
        ))}
        {list.unlisted.map(({ appId, grant }) => (
          <ServiceGrantRow key={appId} appId={appId} name={null} modes={[]} grant={grant} unlisted now={now}
            busy={busyId !== null} onGrant={onGrant} onRevoke={onRevoke} />
        ))}
      </ul>
    </div>
  );
}

function ServiceGrantRow({
  appId, name, modes, grant, unlisted = false, now, busy, onGrant, onRevoke,
}: {
  appId: string;
  name: string | null;
  modes: ServiceEntry["modes"];
  grant: ServiceGrant | null;
  unlisted?: boolean;
  now: number;
  busy: boolean;
  onGrant: (appId: string) => void;
  onRevoke: (appId: string, label: string) => void;
}) {
  const state = serviceGrantState(grant, now);
  const label = name ?? appId;
  const grantText = state === "active" && grant
    ? `active until ${new Date(grant.expiresAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`
    : state;
  const canGrant = !unlisted && modes.includes("app") && state !== "active";
  const canRevoke = unlisted || (grant !== null && state !== "revoked");
  const tone = state === "active" ? "ok" : state === "expired" ? "warn" : state === "revoked" ? "danger" : "outline";

  return (
    <li className="rounded-md border border-border p-3" data-testid={unlisted ? `service-unlisted-${appId}` : `service-${name}`} aria-busy={busy}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] font-semibold">{label}</span>
            {unlisted && <Badge tone="warn">Unlisted</Badge>}
          </div>
          {!unlisted && <div className="flex flex-wrap items-center gap-1.5"><span className="text-[11px] text-muted-foreground">Modes:</span>{modes.map((mode) => <Badge key={mode} tone="outline">{mode}</Badge>)}</div>}
          <p className="text-[12px]">Grant: <Badge tone={tone}>{grantText}</Badge></p>
          <p className="break-all font-mono text-[11px] text-muted-foreground">App ID: {appId}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canGrant && <Button size="lg" disabled={busy} onClick={() => onGrant(appId)}>{state === "not granted" ? "Grant" : "Renew"}</Button>}
          {canRevoke && <Button size="lg" variant="danger" disabled={busy} onClick={() => onRevoke(appId, label)}>Revoke</Button>}
        </div>
      </div>
    </li>
  );
}

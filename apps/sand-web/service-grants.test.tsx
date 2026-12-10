import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ServiceList } from "@sand/client-core/api.ts";
import { serviceGrantState, ServicesPanelContent } from "./src/components/service-grants.tsx";

const now = Date.parse("2026-01-01T00:00:00.000Z");
const id = (last: string) => `11111111-2222-4333-8444-55555555555${last}`;
const grant = (appId: string, expiresAt: string, revokedAt: string | null = null) => ({
  appId,
  createdAt: "2025-12-01T00:00:00.000Z",
  expiresAt,
  revokedAt,
});
const props = (list: ServiceList | undefined, error: string | null = null) => ({
  list,
  error,
  loading: false,
  now,
  busyId: null,
  onGrant: () => {},
  onRevoke: () => {},
});
const render = (list: ServiceList | undefined, error: string | null = null) =>
  renderToStaticMarkup(createElement(ServicesPanelContent, props(list, error)));

describe("Settings services", () => {
  test("shows not-granted, active, expired, revoked, and unlisted grants with the allowed actions", () => {
    const activeId = id("1");
    const expiredId = id("2");
    const revokedId = id("3");
    const noneId = id("4");
    const list: ServiceList = {
      services: [
        { appId: activeId, name: "active", modes: ["app"], grant: grant(activeId, "2026-02-01T00:00:00.000Z") },
        { appId: expiredId, name: "expired", modes: ["app"], grant: grant(expiredId, "2025-12-31T00:00:00.000Z") },
        { appId: revokedId, name: "revoked", modes: ["app"], grant: grant(revokedId, "2026-02-01T00:00:00.000Z", "2025-12-15T00:00:00.000Z") },
        { appId: noneId, name: "not-granted", modes: ["app"], grant: null },
        { appId: id("7"), name: "delegated-only", modes: ["delegated"], grant: null },
      ],
      unlisted: [{ appId: id("5"), grant: grant(id("5"), "2026-02-01T00:00:00.000Z") }],
    };
    const html = render(list);

    expect(html).toContain("active until");
    expect(html).toContain("expired</span>");
    expect(html).toContain("revoked</span>");
    expect(html).toContain("not granted</span>");
    expect(html).toContain("Unlisted");
    expect(html.match(/>Grant<\/button>/g)).toHaveLength(1);
    expect(html.match(/>Renew<\/button>/g)).toHaveLength(2);
    expect(html.match(/>Revoke<\/button>/g)).toHaveLength(3);
  });

  test("unlisted apps offer revoke without grant or renew", () => {
    const appId = id("8");
    const html = render({ services: [], unlisted: [{ appId, grant: grant(appId, "2026-02-01T00:00:00.000Z") }] });
    expect(html).toContain("Unlisted");
    expect(html.match(/>Revoke<\/button>/g)).toHaveLength(1);
    expect(html).not.toContain(">Grant</button>");
    expect(html).not.toContain(">Renew</button>");
  });

  test("shows an empty state and the shared error state", () => {
    expect(render({ services: [], unlisted: [] })).toContain("No services are configured.");
    const failed = render(undefined, "control plane unavailable");
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Services could not be loaded: control plane unavailable");
  });

  test("treats revoked grants as revoked even when their expiry is in the future", () => {
    expect(serviceGrantState(grant(id("6"), "2026-02-01T00:00:00.000Z", "2025-12-15T00:00:00.000Z"), now)).toBe("revoked");
    expect(serviceGrantState(null, now)).toBe("not granted");
  });
});

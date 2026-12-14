import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Computer } from "@sand/client-core/types.ts";
import { COMPUTER_NETWORK_NOTICE, ComputersContent } from "./src/components/computers.tsx";

const now = Date.parse("2026-01-01T12:00:00.000Z");
const computer = (id: string, name: string, online: boolean, lastSeenAt: string | null): Computer => ({
  id, name, platform: "windows", version: "0.34.0", online, checkedAt: "2026-01-01T12:00:00.000Z", lastSeenAt, createdAt: "2025-12-01T00:00:00.000Z",
});
const render = (list: { available: boolean; computers: Computer[] } | undefined, error: string | null = null) =>
  renderToStaticMarkup(createElement(ComputersContent, { list, error, now, busyId: null, onRevoke: () => {} }));

describe("Settings computers", () => {
  test("shows each computer with its online state and a revoke button", () => {
    const html = render({
      available: true,
      computers: [
        computer("cmp_00000000000000000001", "desk", true, "2026-01-01T11:59:30.000Z"),
        computer("cmp_00000000000000000002", "laptop", false, "2026-01-01T09:00:00.000Z"),
      ],
    });
    expect(html).toContain("desk");
    expect(html).toContain("Online");
    expect(html).toContain("Docker online");
    expect(html).toContain("laptop");
    expect(html).toContain("Offline");
    expect(html).toContain("last seen 3h ago");
    expect(html).toContain('aria-label="Revoke desk"');
    expect(html).toContain('aria-label="Revoke laptop"');
  });

  test("an agent of another release: the list says to run sand update", () => {
    const html = render({ available: true, computers: [{ ...computer("cmp_00000000000000000003", "old", true, "2026-01-01T11:59:30.000Z"), version: "0.33.0", outdated: true }] });
    expect(html).toContain("Run sand update");
    expect(html).toContain("sand host enable&quot;, on old");
    expect(html).not.toContain(">Online<");
  });

  test("the notice of the network reach of a sandbox on a computer", () => {
    expect(COMPUTER_NETWORK_NOTICE).toContain("local network");
    expect(COMPUTER_NETWORK_NOTICE).toContain("host.docker.internal");
    expect(render({ available: true, computers: [] })).toContain("open network access");
    expect(render({ available: true, computers: [computer("cmp_00000000000000000001", "desk", true, null)] })).toContain("open network access");
  });

  test("with no computer, it tells the CLI command", () => {
    expect(render({ available: true, computers: [] })).toContain("sand host enable");
  });

  test("a control plane with no local agent, and an error", () => {
    expect(render({ available: false, computers: [] })).toContain("no local agent");
    expect(render(undefined, "boom")).toContain("boom");
  });
});

import type { Link } from "./link.ts";
import type { ControlPlane } from "./service.ts";
import type { SandboxEntry } from "./store.ts";
import { TerminalSession } from "./terminal.ts";
import { KEEP_ALIVE_MS } from "./keep-alive.ts";
import { DockerTunnel, type DockerTunnelOptions } from "./docker-tunnel.ts";

/**
 * The HTTP server of the control plane: the `fetch` function of the service,
 * and the WebSocket of a terminal of the web app
 * ("GET /v1/sandboxes/<id>/terminal?ticket=<ticket>"), and the WebSocket of the Docker tunnel of a cloud sandbox
 * ("GET /docker/v1/<port>", src/control/docker-tunnel.ts).
 */

interface SocketData {
  entry: SandboxEntry;
  /** The Docker tunnel: the port in the Docker host. Not there: a terminal. */
  dockerPort?: number;
  dockerOptions?: DockerTunnelOptions;
  tunnel?: DockerTunnel;
  session?: TerminalSession;
  alive?: ReturnType<typeof setInterval>;
  beat?: ReturnType<typeof setInterval>;
}

/** The time between two pings of an open terminal. The ingress closes a connection that has no data for 4 minutes. */
const PING_MS = 30 * 1000;

const TERMINAL_PATH = /^\/v1\/sandboxes\/([^/]+)\/terminal$/;
const DOCKER_PATH = /^\/docker\/v1\/([^/]+)$/;

export function listen(service: ControlPlane, link: Link | undefined, port: number, hostname?: string) {
  return Bun.serve<SocketData>({
    port,
    hostname,
    // A session stream sends a heartbeat each 15 s. The default of Bun (10 s) would close it.
    // A prompt wait is at most SESSION_PROMPT_WAIT_MAX_SECONDS (25 s), so Bun does not close it while it waits.
    idleTimeout: 60,
    async fetch(request, server) {
      const url = new URL(request.url);
      const match = TERMINAL_PATH.exec(url.pathname);
      if (match && link && request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        let entry: SandboxEntry;
        try {
          entry = await service.openTerminal(match[1]!, url.searchParams.get("ticket") ?? "");
        } catch (error) {
          return service.errorResponse(error);
        }
        if (server.upgrade(request, { data: { entry } })) return undefined as never;
        return new Response("the upgrade to a WebSocket failed\n", { status: 400 });
      }
      const docker = DOCKER_PATH.exec(url.pathname);
      if (docker && request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        let opened: { entry: SandboxEntry; port: number; options: DockerTunnelOptions };
        try {
          opened = await service.openDockerTunnel(request, docker[1]!);
        } catch (error) {
          return service.errorResponse(error);
        }
        if (server.upgrade(request, { data: { entry: opened.entry, dockerPort: opened.port, dockerOptions: opened.options } })) return undefined as never;
        return new Response("the upgrade to a WebSocket failed\n", { status: 400 });
      }
      return service.fetch(request);
    },
    websocket: {
      // The ingress closes a connection that has no data for some minutes.
      idleTimeout: 0,
      sendPings: true,
      open(socket) {
        if (socket.data.dockerPort !== undefined) {
          const tunnel = new DockerTunnel(service.dockerHosts!, socket.data.entry, socket.data.dockerPort, {
            binary: (data) => void socket.sendBinary(data),
            text: (message) => void socket.sendText(message),
            close: (code, reason) => socket.close(code, reason),
          }, socket.data.dockerOptions);
          socket.data.tunnel = tunnel;
          socket.data.beat = setInterval(() => void socket.ping(), PING_MS);
          void tunnel.open();
          return;
        }
        socket.data.session = new TerminalSession(link!, socket.data.entry, {
          binary: (data) => void socket.sendBinary(data),
          text: (message) => void socket.sendText(JSON.stringify(message)),
          close: () => socket.close(1000),
        });
        socket.data.beat = setInterval(() => void socket.ping(), PING_MS);
        // The first request is immediate: the sandbox can be near its idle limit.
        void service.keepAlive(socket.data.entry);
        socket.data.alive = setInterval(() => void service.keepAlive(socket.data.entry), KEEP_ALIVE_MS);
      },
      message(socket, message) {
        if (socket.data.tunnel) return socket.data.tunnel.message(typeof message === "string" ? message : new Uint8Array(message));
        void socket.data.session?.message(typeof message === "string" ? message : new Uint8Array(message));
      },
      close(socket) {
        clearInterval(socket.data.alive);
        clearInterval(socket.data.beat);
        socket.data.tunnel?.closedBySandbox();
        socket.data.session?.closed();
      },
    },
  });
}

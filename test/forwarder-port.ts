import type { Server } from "node:net";
import type { Forwarder, Route } from "../src/docker-broker/forwarder.ts";

/**
 * The port that a route of the forwarder listens on now: its own port, or the port that the system gave for port 0.
 * The tests give the routes port 0, so that no other process can take the port between a pick and the listen. The
 * forwarder is in the base image (its file is in the digest of the recipe), thus this reads its listeners here and
 * not with a method of the forwarder. Null: the route does not listen.
 */
export function listenPort(forwarder: Forwarder, route: Route): number | null {
  const listeners = (forwarder as unknown as { listeners: Map<string, { server: Server | null }> }).listeners;
  const address = listeners.get(`${route.listen.host}|${route.listen.port}`)?.server?.address();
  return address && typeof address === "object" ? address.port : null;
}

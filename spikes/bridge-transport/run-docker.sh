#!/usr/bin/env bash
# Spike 0.5, Docker part: the transports of the bridge through the local egress proxy (src/proxy/proxy.ts).
# The layout is the same as a Docker sandbox with --credentials outside: the client reaches the proxy as
# "sand-proxy:3128" on a private network, and the proxy sends the control path to the "control plane".
# Here the control plane is server.ts (plain HTTP, which controlOf() accepts).
#
#   bash spikes/bridge-transport/run-docker.sh [seconds]
#
# Needs Docker and the image sand-base:latest. It removes its containers and its network at the end.
set -euo pipefail
export MSYS_NO_PATHCONV=1
seconds="${1:-60}"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
# Docker Desktop on Windows needs a Windows path for a bind mount.
if command -v cygpath >/dev/null; then here_m="$(cygpath -m "$here")"; repo_m="$(cygpath -m "$repo")"; else here_m="$here"; repo_m="$repo"; fi
net=s05-net
proxydir="$(mktemp -d)"
proxydir_m="$proxydir"; command -v cygpath >/dev/null && proxydir_m="$(cygpath -m "$proxydir")"

remove_containers() {
  docker rm -f s05-server s05-proxy >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
}
trap 'remove_containers; rm -rf "$proxydir"' EXIT
remove_containers

cat >"$proxydir/rules.json" <<'JSON'
{
  "forwardHeaders": { "host": "X-Sand-Original-Host", "target": "X-Sand-Original-Target" },
  "control": "http://s05-server:8080",
  "rules": [
    { "host": "s05-server", "scheme": "http", "port": 8080, "path": "/bridge/*", "headers": { "Authorization": "Bearer spike-test-token" } }
  ]
}
JSON
chmod 0777 "$proxydir"

docker network create "$net" >/dev/null
docker run -d --name s05-server --network "$net" -v "$here_m:/spike:ro" --user 1000 sand-base:latest bun /spike/server.ts >/dev/null
docker run -d --name s05-proxy --network "$net" --network-alias sand-proxy \
  -v "$repo_m/src/proxy/proxy.ts:/app/proxy.ts:ro" -v "$proxydir_m:/proxy" -e SAND_PROXY_DIR=/proxy \
  sand-base:latest bun /app/proxy.ts >/dev/null
sleep 3

client() {
  docker run --rm --network "$net" -v "$here_m:/spike:ro" sand-base:latest bun /spike/client.ts "$@" | tail -1
}

echo "== direct to the server (reference)"
client --url http://s05-server:8080 --mode sse --seconds 20 --label direct-sse
client --url http://s05-server:8080 --mode ws --seconds 20 --label direct-ws
echo "== through the control path of the proxy"
client --url http://sand-proxy:3128 --mode sse --seconds "$seconds" --label proxy-sse
client --url http://sand-proxy:3128 --mode ws --seconds 20 --label proxy-ws
client --url http://sand-proxy:3128 --mode post --seconds 10 --every-ms 200 --label proxy-post
client --url http://sand-proxy:3128 --path /v1/sessions/x/stream --mode sse --seconds 5 --label proxy-other-path
echo "== the proxy log"
docker logs s05-proxy 2>&1 | tail -20
echo "== the server log (auth is true only where the proxy set the header)"
docker logs s05-server 2>&1 | tail -12

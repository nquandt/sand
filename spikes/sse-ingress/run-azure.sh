#!/usr/bin/env bash
# Spike 0.4: does an SSE stream go through the ingress of Azure Container Apps with no buffer,
# for more than 240 seconds? It also tests a WebSocket and an idle stream.
#
# CAUTION: this script deploys a temporary Container App. Get the approval of the owner first.
#
#   SPIKE_RG=<resource group> SPIKE_ENV=<Container Apps environment> bash spikes/sse-ingress/run-azure.sh
#
# Optional: SPIKE_APP (default sand-spike-sse), SPIKE_KEEP=1 (do not delete the app, for spike 0.5).
# Needs: az (signed in, with the containerapp extension) and bun on the workstation.
# The app uses the public image oven/bun. The test server goes in as base64 in an environment
# variable, so no registry gets a new image. The script deletes the app at the end.
# The script prints the host of the app only to the terminal. Do not copy it into the repository.
set -euo pipefail
: "${SPIKE_RG:?set SPIKE_RG}" "${SPIKE_ENV:?set SPIKE_ENV}"
app="${SPIKE_APP:-sand-spike-sse}"
here="$(cd "$(dirname "$0")" && pwd)"
transport="$here/../bridge-transport"
out="$here/out"
mkdir -p "$out"

cleanup() {
  if [ "${SPIKE_KEEP:-0}" != "1" ]; then
    echo "== delete the app $app"
    az containerapp delete -g "$SPIKE_RG" -n "$app" --yes >/dev/null || true
  fi
}
trap cleanup EXIT

server_b64="$(base64 -w0 "$transport/server.ts")"
echo "== create the app $app (one replica, external ingress on port 8080)"
az containerapp create -g "$SPIKE_RG" -n "$app" --environment "$SPIKE_ENV" \
  --image docker.io/oven/bun:1.3.14 \
  --ingress external --target-port 8080 --transport auto \
  --min-replicas 1 --max-replicas 1 --cpu 0.25 --memory 0.5Gi \
  --env-vars "SERVER_B64=$server_b64" \
  --command sh --args -c 'echo "$SERVER_B64" | base64 -d > /tmp/server.ts && exec bun /tmp/server.ts' \
  >/dev/null
fqdn="$(az containerapp show -g "$SPIKE_RG" -n "$app" --query properties.configuration.ingress.fqdn -o tsv)"
base="https://$fqdn"
echo "app is ready (host not recorded)"
for _ in $(seq 1 30); do curl -fsS "$base/healthz" >/dev/null 2>&1 && break; sleep 5; done

client() { bun "$transport/client.ts" --url "$base" "$@" | tail -1 | sed "s/$fqdn/<app-host>/g" | tee -a "$out/results.jsonl"; }
: >"$out/results.jsonl"

echo "== 1. SSE, 300 s, a tick each second, a heartbeat each 15 s"
client --mode sse --seconds 300 --label sse-300 &
echo "== 2. SSE, 600 s, a tick each 10 s, a heartbeat each 15 s (in parallel)"
client --mode sse --seconds 600 --every-ms 10000 --label sse-600 &
echo "== 3. SSE, 600 s, no data and no heartbeat: when does the ingress close an idle stream? (in parallel)"
client --mode sse --seconds 600 --every-ms 3600000 --heartbeat-ms 3600000 --label sse-idle &
echo "== 4. WebSocket, 300 s, a tick and an echo each second (in parallel)"
client --mode ws --seconds 300 --label ws-300 &
wait
echo "== 5. POST, 20 KB bodies, 30 s"
client --mode post --seconds 30 --every-ms 200 --label post-30

echo "== the log of the app (the last lines)"
az containerapp logs show -g "$SPIKE_RG" -n "$app" --tail 40 --format text 2>/dev/null | sed -E 's/[a-z0-9-]+\.[a-z0-9-]+\.azurecontainerapps\.io/<app-host>/g' || true
echo "results: $out/results.jsonl"

---
version: unreleased
from: 0.32.0
deploy: same-flags
image-recipe: 39
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing.

R-7 (an agent host that acts for a person, docs/agent-host.md section 15) needs no step before the deploy and changes
no existing caller: a host entry with only `"modes": ["agent-host"]` works as before and still refuses
`x-sand-on-behalf-of`. The new column `sessions.via_chain` is added at the start (nullable, additive). To turn R-7 on,
after the deploy, add `"app"` to the modes of the host (profile `"mode": ["agent-host", "app"]`) and deploy again; the
host then needs no other app role than `Sand.AgentHost`. Each person grants the origin service (for example Footing)
in Sand (`sand services grant <name>`), and that service must be in `SAND_SERVICES` with the mode `app`.

The window of S7 (docs/upgrades/0.32.0.md) does not end in this release: `APP_RUN_POLICY_REQUIRED`
(`src/control/sessions/api.ts`) stays `false`, as Orchestra does not send `policy.repositories` yet. An app-only
service without `policy.git` and `policy.repositories` still gets its session, with the header
`x-sand-deprecation: policy-required-next-minor` and the audit record `session.policy_missing`. A host that acts for a
person (R-7) has no window: `400 policy_required`.

A session with `policy.repositories` (S7) gets no approval request for a repository outside the repository list of the
deployment (`outside: "ask"`): `403 not_allowed` for a `repos` clone at the create, and a Git refusal (audit
`git.refused`, `reason: "not_in_deployment_list"`) in the sandbox (platform ADR 0015, decision 4). In 0.32.0 such a
key went to the approvals of the person. No known caller sends `policy.repositories` yet (Orchestra does not; an
agent owner was already refused), thus none changes; an operator adds such a repository to `gitRepositories` before a
run needs it. A person's own sessions and a service session with no run policy keep the approvals.

Elicitation E6 (docs/elicitation.md, section 3.4) changes no existing caller: a service or an agent host keeps the
answers and approvals of its own sessions (a session from before the deploy counts as `parent` when it has a `via`,
else as `human`), and a person's session is `human` as before. New: a person's CLI (`sand new --prompt`, and `sand
send` when it makes the session) sends `questions.route: "parent"`, which escalates an open request to the owner after
30 minutes (the event `request.escalated`; the Teams notice comes with E7). A service may answer, approve, escalate
and change the approval mode only while the route is `parent`: once the person sets `human`, the service gets
`403 not_parent_route`. The feed rows of E4 (`request.*`) come only with `GET /v1/events?include=requests`; without
it a page is as before.

## The deploy

The usual command. The changed bridge inputs (the E2 request contract, the E6 harness settings with the route `off`,
and the E8a `park` and `prompt.resume` commands) produce base image recipe 39 (recipes 36 to 38 were not released).
A sandbox on an older image keeps the `ask` tool of omp with the route `off` (its bridge does not ask for the harness
settings) and cannot be parked (its bridge has no feature `park`: `409 park_unsupported`) until it gets the new image
(`sand roll`). A new bridge with an older control plane works as before: the older `hello` schema drops `features`.

The fix of the egress ticket swap (CHANGELOG "Fix (egress tickets, Azure)") needs no step. Its control plane part
applies at the deploy to every running cloud sandbox: after a change of its egress rules (a relay grant that starts
or ends, the renewal, new feeds) the old ticket holds for 10 minutes, so a bridge of 0.32.0 no longer stops in that
window. The retry of the bridge on `401 egress_ticket_replaced` comes with base image recipe 39 (the deploy builds
it) and with the bridge of the release that `sand-bridge-start` downloads at its next start.

## After the deploy

The control plane adds, at startup, the nullable columns `requests.delivered_at`, `requests.escalate_at`,
`requests.escalated_at`, `service_events.request_id` and `service_events.request_kind`, and the tables
`session_questions` and `session_parks` (E8a). No operator action is needed. The escalate timer starts with the
control plane (the due times are in the database). Nothing parks by itself: E8a parks only on
`POST /v1/sessions/<id>/park` of the owner.

The main control-plane store adds the `notifications` outbox table (including its unique dedupe key and retry state); it
is additive. Personal webhook URLs use the existing sealed `credentials` table with provider `notify:teams`; no URL is
stored in the clear. No operator action is needed for either change. To enable the deployment-wide channel, create the
Key Vault secret `notify-teams-url`, then set the profile key `notifyTeams: true` or pass `--notify-teams` on deploy.
Sand injects it as the `SAND_NOTIFY_TEAMS_URL` secret reference. Its host must pass `SAND_NOTIFY_HOSTS` (default
`logic.azure.com` and `powerplatform.com`). `SAND_NOTIFY_DELAY_SECONDS` defaults to 120.

## Checks

- `GET /v1/version` gives the new version.
- Egress tickets: in a cloud sandbox with a chat session, run one Docker command (a relay grant starts), wait more
  than 30 minutes with no Docker use (the Docker host stops, the grant ends, the rules change) and send a prompt
  around that time: the prompt completes, and the chat bridge does not restart.
- E6: `PATCH /v1/sessions/<id>` with `{"questions": {"route": "off"}}` on a test session gives `questions.route: "off"`
  in the answer; a new omp start in its sandbox has no `ask` tool.
- E8a (a cloud sandbox on recipe 39): `sand new --prompt "ask me which database to use, with the ask tool"`, then
  `POST /v1/sessions/<id>/park` gives `parked: true`; the sandbox stops; `sand answer` starts it, and `sand wait`
  returns the result of the prompt.
- R-7 (when the host has the mode `app`): `POST /v1/sessions` of the host with `x-sand-on-behalf-of`, `x-via:
  service:<origin>` and a `policy` with `git` and `repositories` gets `201` with `viaChain` when the person granted the
  origin and has a model login; `403 grant_required` without the grant.

- E7: `GET /v1/notify` reports URL presence only (`set`/`not set`) and never the webhook. A real-channel setup and
  delivery check are in `docs/elicitation.md`, section 3.6. A personal workflow can be configured later with
  `sand notify teams set` (URL on standard input), then checked with `sand notify teams test`.

## Rollback

A deploy of 0.32.0 is possible.

Egress tickets: 0.32.0 ignores the field `replaced` of a rules record; it again revokes the old ticket at each rule
change, so a bridge can again stop in the swap window.

E6 and E4: the new table and columns stay; 0.32.0 does not read them. After a rollback a service may again answer
the requests of its sessions in every route, the escalate timer stops, and the route `off` is ignored at the next
start of omp (an older bridge asks for no settings; a newer bridge gets 404 and starts omp with its `ask` tool).

E7: the additive `notifications` table and the sealed `credentials` row remain; 0.32.0 does not read or send them.
The deployment environment variable has no effect after rollback. Remove the personal webhook through a newer Sand
control plane before rollback if the secret should also be deleted.

E8a: the table `session_parks` stays; 0.32.0 does not read it. A session that is parked at the rollback has a
processing prompt and no bridge: 0.32.0 interrupts it after 5 minutes (`bridge_lost`), and its sandbox stays stopped.
Answer or interrupt parked sessions before a rollback.

R-7: the column `sessions.via_chain` (added at the start) stays; 0.32.0 does not read it and refuses
`x-sand-on-behalf-of` from a host: the person-owned sessions of a host stop (their bridges are refused). Stop such
runs before a rollback.

---
version: unreleased
from: 0.32.0
deploy: same-flags
image-recipe: 36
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

## The deploy

The usual command. The changed bridge inputs produce base image recipe 36.

## After the deploy

The control plane adds the nullable `requests.delivered_at` column at startup. No operator action is needed.

## Checks

- `GET /v1/version` gives the new version.
- R-7 (when the host has the mode `app`): `POST /v1/sessions` of the host with `x-sand-on-behalf-of`, `x-via:
  service:<origin>` and a `policy` with `git` and `repositories` gets `201` with `viaChain` when the person granted the
  origin and has a model login; `403 grant_required` without the grant.

## Rollback

A deploy of 0.32.0 is possible.

R-7: the column `sessions.via_chain` (added at the start) stays; 0.32.0 does not read it and refuses
`x-sand-on-behalf-of` from a host: the person-owned sessions of a host stop (their bridges are refused). Stop such
runs before a rollback.

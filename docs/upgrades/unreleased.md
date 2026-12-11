---
version: unreleased
from: 0.31.0
deploy: same-flags
image-recipe: 33
database: additive
rollback: yes
cli: any
---

# Upgrade to the next version

## Before the deploy

Nothing. S7 (a repository list on the session policy, docs/git.md, "The policy of a session") breaks no caller in
this release. An app-only service (`SAND_SERVICES` mode `app`, with `x-sand-on-behalf-of`) that makes a session with
a sandbox (`sandbox: { new: {} }` or `sandboxId`) and no `policy.git` and `policy.repositories` still gets its
session, with the header `x-sand-deprecation: policy-required-next-minor` and the audit record
`session.policy_missing` (window of platform ADR 0015: the old form and the new one for one minor release). Today
that caller is Orchestra (platform `docs/contracts.md`, "Orchestra → Sand"; it sends `sandbox: { new: {...} }` and
`repos`, no policy).

**The release after this one (0.33.0) removes the window: such a create gets `400 policy_required`
(`APP_RUN_POLICY_REQUIRED` in `src/control/sessions/api.ts`).** Before that deploy, Orchestra (and each other entry of
`SAND_SERVICES` with mode `app`) must send, on each such create,
`"policy": { "git": "read" | "push-branch", ("branchPrefix": "<prefix>/",) "repositories": ["<owner>/<name>", ...] }`
with the repositories that the run uses (at most 20), and each `repos` entry in that list; an existing service
sandbox with no policy then cannot take a new session: make a new sandbox. Send the field only to this version or
later: 0.31.0 answers it with `400 invalid` (`policy: Unrecognized key: "repositories"`). Find the callers that must
change: the audit rows `session.policy_missing` (field `caller`). Not changed: a person's own sessions (CLI, web), a
service with a delegated token (mode `delegated`), Agent Plane (`agent-host`, sessions owned by `agent:<identity>`).

## The deploy

The usual command.

## After the deploy

Nothing to do. Security: the egress policies of 0.31.0 and before hold the sandbox token (`sbt_...`), and with a Docker
grant the relay secret, in plain text. From this version they hold an egress ticket of 8 hours and relay grant tokens
(docs/agent-identity.md, "What the egress policy holds"). The control plane replaces the old rules by itself: in the first
minutes after the deploy for the running sandboxes (at most 10 a minute), and at the next start for a stopped one. The
replaced token is revoked 4 seconds after the change. The old token keeps working until then.

A token that could be known already (a policy in a log, `aca sandbox list -o json`) is valid until that change. To revoke
it at once: `sand agent <name> --new-token` (or a fresh sandbox). The relay secret (`relay-token`) of the old rules stays
the master of the relay: to make a known one useless, set a new secret in the Key Vault and deploy again (the relay and the
control plane get the new value; the grant tokens are made again at the next rule change).

The relay image is new (`sand-relay`, built from `tools/sand-relay`). It accepts the grant tokens and, during the upgrade,
also the secret itself (the rules of 0.31.0). The old form can be turned off (`SAND_RELAY_LEGACY_TOKEN=0` on the relay)
and removed in the release after this one, when this version has run for 8 hours or more: by then each running sandbox
has new rules, and a stopped one gets them at its start.

## Checks

- `GET /v1/version` gives the new version.
- `aca sandbox list --query "[].{name:name}" -o table` only (never `-o json`). After 10 minutes the audit log has
  `sandbox.token` rows with `rules: set` and `reason: upgrade`, and a cloud sandbox still reaches the gateway, Git and Docker.
- S7: `POST /v1/sessions` of an app-only service with `sandbox: { new: {} }` and no `policy` gets `201`, the header
  `x-sand-deprecation: policy-required-next-minor` and an audit row `session.policy_missing`.

## Rollback

A deploy of 0.31.0 is possible. 0.31.0 does not know the egress tickets: the requests of a cloud sandbox whose policy
holds a ticket get `401` until `sand agent <name> --new-token` sets the sandbox token into its policy again (the same for
the relay grant tokens after the relay of 0.31.0 runs again).

S7: the column `sandbox_policies.repositories` (added at the start) stays; 0.31.0 does not read it, thus the sandboxes
of a policy with `repositories` can again reach each repository that the deployment list and the login permit, and a
create with `policy.repositories` gets 400 (`policy` is strict in 0.31.0). Stop the app-only service runs that need the
list before a rollback.

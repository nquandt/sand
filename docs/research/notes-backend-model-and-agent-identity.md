# Notes: a backend model for more sandbox options, and agent identity

Status: a consideration for later, 2026-12-03. A design discussion with the owner. No code changed.
Section 2 has the decisions of the owner. Section 3 has proposals that the owner did not confirm.
Section 4 has the open questions. Read the current code before you act on a statement here.

## 1. The reason

Sand may add more sandbox backends: Docker Sandboxes (`sbx`), an AWS option, Firecracker in a Linux VM, or
other managed sandboxes. Each backend must keep the sandbox token outside the guest. Each action of a sandbox must
be linked to an identity.

Today:

- The Docker backend has a proxy container outside the guest (`src/backends/docker.ts`, `src/proxy/proxy.ts`).
  It applies the full `RequestRule` set: host, path, method and `forward`.
- The Azure backend gives the same rules to the Azure egress policy (`toAzureRule` in `src/backends/azure.ts`).
- The control plane makes the rules in `requestRules` (`src/control/service.ts`). The token goes only on the
  sandbox paths of the control-plane host.
- `sbx` cannot apply these rules. Its host proxy can add a secret to one header for a host
  (`sbx secret set-custom`, or a kit with a credential capability). It cannot match paths, and it cannot rewrite a
  request to a different host. Its network policy (`sbx policy`) can allow and deny hosts, methods and paths.

## 2. Decisions of the owner

### 2.1 Credentials

- A new backend does not support "credentials inside". The token is always added outside the guest.

### 2.2 One model for each backend

- **Outside the guest.** The backend has two duties only:
  1. Set `Authorization: Bearer <sandbox token>` on the requests to one host: the sandbox edge (2.3).
  2. Apply the egress mode (`deny` or `allow-list`).
- **Inside the guest.** `sand-proxy` runs with no token. It only routes: an Azure API request goes to the
  `/azure/forward` path of the edge. The sandbox uses `HTTP(S)_PROXY` to reach it, as in a Docker sandbox now.
  It enforces nothing. If the agent goes around it or stops it, the agent gets no access that it did not have.
- **On the server.** The edge and the API service enforce the paths, the kind of caller, and the persona (2.4).

With this model, a new backend must only "set one header for one host" and "apply the egress mode". Almost each
platform can do this.

The egress mode must stay outside the guest. A program with root in the guest can go around the guest proxy.

### 2.3 The sandbox edge

- A separate host serves only the sandbox paths: `/gateway/*`, `/git/*`, `/bridge/*`, `/identity/token`,
  `/github/v1/*`, `/relay/*` and `/azure/forward`. All other paths give 404.
- The edge is a thin proxy with no state in front of the current control plane. Example: Caddy, with a path allow
  list, `flush_interval -1` for streams, and a secret header that the API service requires before it accepts a
  sandbox token.
- The owner prefers the thin proxy to a bus between processes (for example PostgreSQL `LISTEN/NOTIFY`). The
  session hub (`src/control/sessions/hub.ts`) keeps its state in memory, and the control plane runs one replica.
  Two full apps would need a bus. The thin proxy does not.
- The edge is necessary when the first backend with host-only injection comes (for example `sbx`). Before that, a
  check in the API service gives most of the value (step 1 in section 5).

### 2.4 Identity and permissions

- Each sandbox has an identity.
- By default the agent acts **on behalf of the user**. The rights of the agent are the rights of the user, less
  the limits of a **persona** (for example "read-only"). A persona can only remove rights.
- The control plane applies the persona on each path. A token cannot do this: an on-behalf-of token for Azure
  Resource Manager has the one scope `user_impersonation`.
- A person in a shell or a session in a sandbox does agent work on behalf of the user. The shell and the agent use
  the same credentials.
- **Agent alone** (a service identity):
  - It never runs on the computer of an engineer. The engineer controls the local engine (`docker exec`,
    `sbx exec`), and a server cannot stop that.
  - No person gets a shell, an exec, a file write, a prompt into its sessions, or a move to a local backend.
  - The role of its own identity is the limit of its rights.
- **Break-glass** for a sandbox of an agent alone:
  1. Revoke the sandbox token, or remove its injection rule. The shell then has no rights of the service.
  2. Only an admin gets the shell, with a reason and an audit record.
  3. The credentials of the service do not come back while the shell is open.

## 3. Proposals that the owner did not confirm

- **Break-glass, step 4.** After a break-glass shell, the guest is not trusted: the person could change files that
  run as the service later. The sandbox gets a new token only after a rollback to a checkpoint from before the
  shell, or as a new sandbox. The control plane marks the sandbox when the shell opens.
- **Default egress mode.** With an identity, the default mode is `deny` or `allow-list`. In mode `open`, the agent
  can call hosts directly, and no record shows it.
- **Identity on each record.** `AuditEntry` (`src/control/store.ts`) has only `actor` (`user:<id>` or
  `sandbox:<id>`). The activity rows have `userId` and `sandboxId`. Add the identity, `onBehalfOf`, the persona and
  the kind of session (terminal or agent). Write them from the sandbox token, not in each route.
- **Persona definitions on the control plane.** The CLI profile (`profiles.<name>`) names a persona. The control
  plane defines what the persona allows, so that an organization can also set limits.
- **Backend capabilities.** Add `injection` (`"rules"` or `"host"`) and the supported egress modes to
  `BackendCapabilities` (`src/contract/backend.ts`). The engine refuses a combination that a backend cannot apply.

## 4. Open questions

| Area | Question |
|---|---|
| Caller checks | Which channels check the caller now: exec (`src/control/sandbox-exec.ts`), the terminal, the link, `sand code`, file writes, prompts, move? Which `/v1` paths accept a sandbox caller, and who uses them? |
| On behalf of a user | Where does the control plane keep the user token or refresh token while the agent runs (`src/control/seal.ts`)? Do consent and Conditional Access of the tenant permit the on-behalf-of flow for Azure Resource Manager? |
| Personas | Does each engineer define personas, or the organization, or both? For Azure Resource Manager, a "read-only" persona needs a list of permitted operations: a method is not sufficient, because `POST .../listKeys` is a read that gives secrets. |
| Agent alone | Does an agent alone always use the role of its own identity, or a persona that a person approves? |
| Identity endpoint | Can the control plane accept the bearer token on `GET /identity/token`, in place of `x-identity-header`? A host-only injector sets only one header. |
| Edge | The idle timeout of the ingress for the bridge SSE stream and for long Git pushes. The rotation of the edge secret on two apps. The cold start of the second app with `minReplicas: 0`. The origin that the control plane gives to sandboxes (it reads `host` and `x-forwarded-proto`). |
| `sbx` | A template with no mount through a kit; binary data through `sbx exec -i`; trust of the `sbx` CA by Bun, Git and `az`; access to the control plane; the need for `sbx login`; Windows paths; a change of a secret on a running sandbox; injection on requests that come through the guest proxy. |
| Other backends | Images (a Firecracker root file system and kernel, not OCI); persistence of `/workspace` and `/state`; AWS access in the control plane for a cloud option on AWS. |

## 5. Possible next steps, in sequence

Steps 1 to 4 are useful with no new backend.

1. **One list of sandbox paths, and a check on the server.** Move the paths of `requestRules` into one constant.
   The API service refuses a sandbox token on a path that is not in the list. First find the users of the `/v1`
   paths that accept a sandbox caller.
2. **Caller checks for an agent alone.** Close each channel of section 2.4. Refuse an identity of an agent alone on
   a local backend.
3. **Attribution.** The identity, `onBehalfOf`, the persona and the kind of session on the audit and activity
   records.
4. **Break-glass.** Revoke, an admin shell with an audit record, and (if confirmed) the mark of section 3.
5. **On behalf of a user, and personas.** Answer the open questions. Then the on-behalf-of flow in
   `/azure/forward` and the persona rules on each path.
6. **The backend contract.** The capabilities of section 3, and tests of credentials in `test/conformance.ts`:
   the guest cannot read the token, a sandbox path gets it, and the other paths do not.
7. **The edge.** A Caddy app, a test that its path list is the same as the constant of step 1, the edge header check
   in the API service, the deployment (`infra/control.bicep`, `scripts/deploy-control.ts`, the tenant documents),
   and the sandbox origin for the clients.
8. **The guest proxy.** `sand-proxy` in the guest with no token. Then Docker and Azure use host-only injection.
9. **`sbx`.** The spike, then the backend (`--backend sbx`, opt in; `docker` stays the default). Then other
   backends.

## 6. Options that were considered and not chosen

- **Credentials inside the guest for `sbx`.** Refused: no new backend holds the token.
- **`sand-proxy` with the token inside the guest.** No protection: the agent has root through `sudo`.
- **Chain the `sbx` proxy to a `sand-proxy` on the host** (`sbx settings set proxy`). The setting is global and
  experimental, the host proxy cannot tell sandboxes apart, and TLS is intercepted two times (a CA in the trust
  store of the host).
- **Two full control-plane apps.** They need a bus between processes for the session hub and the other state in
  memory.
- **YARP as the edge.** It is a library: Sand would build and release a .NET app. Caddy, Envoy or nginx need only
  configuration.

## Sources

- `sbx` CLI reference: https://docs.docker.com/reference/cli/sbx/
- Docker Sandboxes documents: https://docs.docker.com/ai/sandboxes/

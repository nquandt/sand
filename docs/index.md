# Sand documentation

`sand` gives you sandboxes: isolated computers for agent work and for your own development work.
A sandbox is on your computer (Docker) or in the cloud (Azure Container Apps Sandboxes). It keeps one stable name.

The control plane is one service for all engineers of a tenant. It keeps the model logins and the Git logins.
A sandbox never holds a login. The control plane gives each sandbox access to the models and to Git.

## Start here

| You want to | Read |
| --- | --- |
| Install the CLI, sign in, and make your first sandbox | [User guide](guide.md) |
| Let an agent learn and use sand from the CLI alone (`sand docs`) | [For agents](for-agents.md) |
| Find a command or an option | [CLI reference](cli.md) |
| Give a task to an agent, and follow or continue its session | [Agents and sessions](agents.md) |
| Use a sandbox as a subagent from a script | [Turns](turns.md) |
| Open a terminal or VS Code in a sandbox | [The connection program and the web app](web.md) |
| Make Docker sandboxes on your computer from the web app (`sand host`) | [The local agent](host-agent.md) |
| Give a sandbox access to Git repositories | [Git access for sandboxes](git.md) |
| Give a sandbox MCP servers | [MCP servers](mcp.md) |

## For the operators of a tenant

| You want to | Read |
| --- | --- |
| Deploy the control plane in a new tenant | [Deploy sand in a new tenant](deploy-new-tenant.md) |
| Deploy the POC from GitHub Actions | [Deploy from GitHub Actions](deploy-github-actions.md) |
| Upgrade a deployment | [Upgrade a deployment](upgrade.md) and the [upgrade notes](upgrades/unreleased.md) |
| Give agent identities to sandboxes | [Agent identities](agent-identity.md) |
| Let a different service call sand | [Service callers](service-callers.md) |
| Let Agent Plane own sandboxes and sessions of an agent | [Agent host](agent-host.md) |
| Give sandboxes the package feeds of the organization | [Package feeds and registries](package-feeds.md) |
| Know the settings and the fixed rules | [Configuration](configuration.md) and [The stable surface](stable-surface.md) |

## For the engineers of sand

| You want to | Read |
| --- | --- |
| Know the parts and how they connect | [Architecture](architecture.md) |
| Know the control plane | [The control plane](control-plane.md) |
| Know the sessions and the chat | [Session architecture](session-architecture.md) and [Session state outside the sandbox](session-state.md) |
| Know how the questions of an agent reach a person or a caller (design) | [Elicitation](elicitation.md) |
| Know the web app | [The architecture of the sand UI](ui-architecture.md) |
| Know Docker, Compose and BuildKit in a sandbox | [Docker in a sandbox](docker-design.md) |
| Know the design of MCP servers in a sandbox | [MCP servers in a sandbox (design)](mcp-design.md) |
| Know the design of Azure DevOps repositories | [Azure DevOps repositories (design)](azure-devops-design.md) |
| Know the design of package feeds | [Package feeds and registries](package-feeds.md) |
| Know the updates of running sandboxes, and names | [Updates of running sandboxes, and names](sandbox-updates-and-names.md) |
| Know the repositories of a sandbox, their limits and approvals | [Repositories in a sandbox](repositories-design.md) and [Limits on repositories and approvals](repository-approvals.md) |
| Know the inference gateway (design) | [Inference gateway](inference-gateway.md) |
| Know the requirements | [Sandbox primitive: requirements](requirements.md) |
| Build, test, and release | [Project README](../README.md), [Monorepo layout](monorepo.md), [CI](ci.md), [Releases and updates](release.md) |
| Know the build plan of the UI | [The build plan of the sand UI](ui-plan.md) |

## Decisions

| Decision | Read |
| --- | --- |
| 0001: One login for every app; the inference gateway keeps the credentials and the owner pays | [ADR 0001](adr/0001-one-login-inference-gateway.md) |

## About this site

The web app shows the Markdown files of the folder `docs/` of the sand repository. The file `docs/site.json` sets the sections.
The version of these pages is the version of the control plane that you use.
A link to a source file of the repository shows as code text, because the web app has no copy of the source code.

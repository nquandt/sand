#!/usr/bin/env bun
import { feedNamesProblem, feedSelectionDeprecation, type FeedSelection } from "../contract/feeds.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { AzureBackend, DEFAULT_AZURE_IMAGE } from "../backends/azure.ts";
import { ControlBackend, toInfo } from "../backends/control.ts";
import { AZURE_RESOURCE } from "../backends/azure-api.ts";
import { DockerBackend, PROXY_ADDRESS } from "../backends/docker.ts";
import { ensureBaseImage } from "./base-image.ts";
import { FakeBackend } from "../backends/fake.ts";
import { ApiError, type PromptWaitAnswer } from "@sand/client-core/api.ts";
import type { AgentRequest, OpenRequest, RequestDecision } from "@sand/client-core/types.ts";
import { type CloudSandbox, ControlClient, noUpdateNote, type ServiceVersion } from "../client/control.ts";
import { isCloudRecord, showView } from "./show.ts";
import { IMAGE_VERSION, RESTORE_IMAGE_VERSION, VERSION, compareVersions } from "../version.ts";
import { currentTarget } from "../contract/release.ts";
import {
  addToPath,
  installSelf,
  isBuilt,
  loaderTarget,
  pathHint,
  readPointer,
  rollbackProgram,
  runProgram,
  updateProgram,
  type InstallResult,
} from "../client/release.ts";
import { signedInAccount, signInUser, signOutUser, useSignIn } from "../client/entra.ts";
import { AZURE_LOGIN, CLAUDE_ENV_PREFIX, connectSandbox, connectsAtCreate, type LocalProxy, needHttpsControl, OMP_SETUP_DONE } from "../client/gateway.ts";
import { deviceEndpoint, deviceKeyPath, ensureLink, linkCopy, runLinkTerminal } from "../client/link.ts";
import { fastForward } from "../client/git-update.ts";
import { ensureClientKey, prepareSandboxSsh, rememberHostKey, sandCommand, sshHost, writeHostConfig } from "../client/code.ts";
import { egressOpen, fileApiCopy, withFileApiFallback } from "../client/file-copy.ts";
import { linkProgram } from "../link/frames.ts";
import { consoleTerminal, providerLogin } from "../client/login.ts";
import { localMcpServers } from "../client/mcp.ts";
import { describeServers, syncMcp, writeSelection, type SyncResult } from "../client/mcp-sync.ts";
import { mergeLayers, missingSecrets, type McpLayerEntry } from "../client/mcp-servers.ts";
import { parseMcpFlags, profileCommand, profileEntries } from "./profiles.ts";
import { gatewayCommand } from "./gateways.ts";
import { notifyCommand } from "./notify.ts";
import {
  chooseModel,
  configPath,
  connectControl,
  parseModel,
  readConfig,
  selectProfile,
  setDefaultModels,
  type SandConfig,
} from "../client/config.ts";
import {
  findLocalRepository,
  pullWorkspaces,
  pushWorkspace,
  removeOnFailure,
  workspaceFolder,
} from "../client/workspace.ts";
import { isSettled, type LocalCommand } from "../contract/backend.ts";
import { reposOfWorkspaces, type RepoRef } from "../contract/repo.ts";
import { CLONE_PRELUDE, cloneSteps, isCommitRef, repoFolder } from "../contract/repo-spec.ts";
import { waitForNetwork } from "../contract/sandbox-network.ts";
import { cloneTargets, repoOptions } from "./repo-options.ts";
import { QuestionRoute, RequestDecision as RequestDecisionSchema, type ApprovalMode, type QuestionsInput, type Session } from "../contract/session.ts";
import { callerLabels, matchesLabels, parseLabelFilter, patchLabels, RESERVED_LABEL_PREFIX } from "../contract/session.ts";
import { claudePermissionModeForApproval } from "../adapters/claude/convert.ts";
import {
  DEFAULT_IMAGE,
  SandError,
  WORKSPACE_DIR,
  type BackendKind,
  type EgressPolicy,
  type ResourceLimits,
  type SandboxRecord,
} from "../contract/types.ts";
import { Catalog } from "../engine/catalog.ts";
import { Engine, shortId } from "../engine/engine.ts";
import { getHarness, harnessNames, sessionCommand } from "../harness/registry.ts";
import { sendDelivery, type SendDelivery } from "./send-delivery.ts";
import { commandHelp, docsList, docsPage, docsSearch, docTopics } from "./docs.ts";
import { sendTurn, turnResult, waitTurn, workspaceChanges, type TurnChanges, type TurnResult } from "../client/turn.ts";
import { clearSessionPrompt, lastSessionPrompt, latestUserPromptId, rememberSessionPrompt, type SessionPromptRef } from "../client/session-prompt.ts";
import { waitSessionPrompt as waitSessionPromptLoop, type SessionWaitOutcome } from "../client/session-wait.ts";
import { sessionResultExitCode, sessionWaitExitCode } from "../client/session-result.ts";
import { hasSandboxCreationNotice, waitForSandboxAdoption } from "./adopt.ts";
import { sessionsCommand } from "./sessions.ts";
import { servicesCommand } from "./services.ts";
import { gitAccessCommand, isGitAccessCommand } from "./git-access.ts";
import { chatClient } from "./chat.ts";
import { LineEditor } from "./line-editor.ts";
import { CREDENTIALS_REMOVED, defaultLocalCredentials, usage } from "./usage.ts";
import { agentBroker, hostCommand } from "./host.ts";
import { readComputer } from "../host/agent.ts";
import { HOST_PIDS } from "../host/ops.ts";

const USAGE = usage({ version: VERSION, defaultImage: DEFAULT_IMAGE, harnesses: harnessNames() });

const BACKEND_KINDS: BackendKind[] = ["fake", "docker", "azure"];

/** The build context is the repository root: the image needs `images/base` and `link`. */
const IMAGE_CONTEXT = join(import.meta.dir, "..", "..");

interface ChatSession {
  session: Session;
  sessionId: string;
  created: boolean;
  bridge: string;
}


interface SessionTurnResult {
  sessionId: string;
  promptId: string;
  status: "done" | "failed" | "running" | "lost" | "needs_input";
  promptStatus: PromptWaitAnswer["prompt"]["status"];
  text: string | null;
  model: string | null;
  usage: { input: number; output: number; cost: number | null } | null;
  error: string | null;
  uncommitted: TurnChanges[];
  requests?: OpenRequest[];
  parked?: boolean;
}

export async function main(argv: string[]): Promise<number> {
  // All text after "--" is the command for the sandbox. Do not parse it.
  const split = argv.indexOf("--");
  const rawOwn = split === -1 ? argv : argv.slice(0, split);
  const own = rawOwn[0] === "answer" ? rawOwn.map((arg) => arg === "--json" ? "--json-file" : arg.startsWith("--json=") ? `--json-file=${arg.slice(7)}` : arg) : rawOwn;
  const rest = split === -1 ? [] : argv.slice(split + 1);

  let parsed;
  try {
    parsed = parseArgs({
      args: own,
      allowPositionals: true,
      options: {
        backend: { type: "string" },
        image: { type: "string" },
        harness: { type: "string" },
        // Removed in 0.12.0. Parsed only to give a clear error (CREDENTIALS_REMOVED).
        credentials: { type: "string" },
        model: { type: "string" },
        approval: { type: "string" },
        prompt: { type: "string" },
        "prompt-file": { type: "string" },
        "max-time": { type: "string" },
        timeout: { type: "string" },
        turn: { type: "string" },
        wait: { type: "boolean", default: false },
        "through-input": { type: "boolean", default: false },
        "message": { type: "string" },
        "json-file": { type: "string" },
        // E6: the question route of the chat session (docs/elicitation.md, section 3.4) and the note of sand escalate.
        questions: { type: "string" },
        "escalate-after": { type: "string" },
        note: { type: "string" },
        steer: { type: "boolean", default: false },
        from: { type: "string", multiple: true },
        repo: { type: "string", multiple: true },
        depth: { type: "string" },
        into: { type: "string" },
        days: { type: "string" },
        limit: { type: "string" },
        archived: { type: "boolean", default: false },
        all: { type: "boolean", default: false },
        to: { type: "string" },
        rollback: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        control: { type: "string" },
        path: { type: "boolean", default: false },
        discard: { type: "boolean", default: false },
        abort: { type: "boolean", default: false },
        interrupt: { type: "boolean", default: false },
        off: { type: "boolean", default: false },
        hold: { type: "boolean", default: false },
        allow: { type: "boolean", default: false },
        device: { type: "boolean", default: false },
        link: { type: "boolean", default: false },
        "new-token": { type: "boolean", default: false },
        new: { type: "boolean", default: false },
        start: { type: "boolean", default: false },
        "no-open": { type: "boolean", default: false },
        // Hidden: the ProxyCommand of "sand code" gives SAND_HOME with it.
        "sand-home": { type: "string" },
        env: { type: "string", multiple: true },
        profile: { type: "string" },
        "no-profile": { type: "boolean", default: false },
        mcp: { type: "string", multiple: true },
        json: { type: "boolean", default: false },
        // 0.20.0: "sand new <name> --fresh", the opaque sandbox labels and the list filters.
        fresh: { type: "boolean", default: false },
        label: { type: "string", multiple: true },
        // The size of a new sandbox (spec.limits).
        cpus: { type: "string" },
        memory: { type: "string" },
        disk: { type: "string" },
        // The egress of a new sandbox (spec.egress): "open", "deny" or "allow-list" with the --allow-host entries.
        egress: { type: "string" },
        "allow-host": { type: "string", multiple: true },
        // The package feeds of a new sandbox (docs/package-feeds.md, section 5.2).
        feed: { type: "string", multiple: true },
        "no-default-feeds": { type: "boolean", default: false },
        name: { type: "string" },
        // sand host enable (docs/host-agent.md): the acceptance of the network reach, and the Docker broker.
        "accept-network-reach": { type: "boolean", default: false },
        docker: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        search: { type: "string" },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    console.error(`sand: invalid: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.credentials !== undefined) {
    console.error(`sand: invalid: ${CREDENTIALS_REMOVED}`);
    return 2;
  }
  if (values.approval !== undefined && values.approval !== "auto" && values.approval !== "ask") {
    console.error('sand: invalid: --approval must be "auto" or "ask"');
    return 2;
  }
  const approvalMode: ApprovalMode = values.approval === "ask" ? "ask" : "auto";
  if (values.questions !== undefined && !QuestionRoute.options.includes(values.questions as QuestionRoute)) {
    console.error('sand: invalid: --questions must be "parent", "human" or "off"');
    return 2;
  }
  // --prompt-file: the prompt is the text of the file. It is the same as --prompt from that point.
  if (values["prompt-file"] !== undefined) {
    if (values.prompt !== undefined) {
      console.error("sand: invalid: use --prompt or --prompt-file, not both");
      return 2;
    }
    try {
      values.prompt = readFileSync(values["prompt-file"], "utf8");
    } catch (error) {
      console.error(`sand: invalid: --prompt-file: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  if (values.version) {
    console.log(`sand ${VERSION}${fromSource() ? " (from source)" : ""}`);
    return 0;
  }

  const command = positionals[0];
  let name = positionals[1];
  // "sand help <command>" and "sand <command> --help": the help of one command. "sand help": all of it.
  const helpFor = command === "help" ? name : values.help ? command : undefined;
  if (helpFor) {
    const text = commandHelp(USAGE, helpFor);
    if (text) {
      process.stdout.write(text);
      return 0;
    }
    if (command === "help") {
      console.error(`sand: unknown command "${helpFor}". Run: sand help`);
      return 2;
    }
  }
  if (values.help || !command || command === "help") {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }
  // An option error of "sand send" is known before any state is read: the catalog and the backends open below.
  let delivery: SendDelivery = "queue";
  if (command === "send") {
    try {
      delivery = sendDelivery(values);
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 2;
    }
  }

  if (command === "docs") {
    const topics = docTopics(USAGE);
    if (values.search !== undefined) {
      if (values.search.trim() === "") {
        console.error("sand: invalid: --search needs a text");
        return 2;
      }
      const hits = docsSearch(values.search, topics);
      if (hits.length === 0) {
        console.error(`sand: no topic has "${values.search}". Run: sand docs`);
        return 1;
      }
      console.log(hits.join("\n"));
      return 0;
    }
    if (!name) {
      process.stdout.write(docsList(topics));
      return 0;
    }
    const page = docsPage(name, topics);
    if (!page) {
      console.error(`sand: no topic "${name}". Run: sand docs`);
      return 2;
    }
    process.stdout.write(page);
    return 0;
  }

  if (command === "image") {
    if (name !== "build") {
      console.error(`sand: invalid: use "sand image build"`);
      return 2;
    }
    const docker = process.env.SAND_DOCKER ?? "docker";
    return runLocal({
      argv: [
        docker, "build",
        "--file", join(IMAGE_CONTEXT, "images", "base", "Dockerfile"),
        "--build-arg", `SAND_IMAGE_VERSION=${IMAGE_VERSION}`,
        "--tag", values.image ?? DEFAULT_IMAGE,
        IMAGE_CONTEXT,
      ],
    });
  }

  if (values["sand-home"]) process.env.SAND_HOME = values["sand-home"];
  const home = process.env.SAND_HOME ?? join(homedir(), ".sand");
  mkdirSync(home, { recursive: true });

  if (command === "install") {
    try {
      if (!isBuilt()) throw new SandError("unsupported", `"sand install" is for a built program. This sand runs from source.`);
      const result = installSelf(home, process.execPath, VERSION);
      const pathChange = values.path && !result.onPath ? addToPath(home) : null;
      const config = values.control ? await connectControl(home, values.control) : null;
      if (values.json) printJson({ ...result, pathChange, control: config?.control ?? null });
      else {
        showInstall(home, pathChange ? { ...result, onPath: true } : result, `sand ${VERSION} is installed.`);
        if (pathChange) console.log(`The folder of the command is now in ${pathChange}. Open a new terminal.`);
        if (config) console.log(`The control plane is ${config.control!.url}. Next: sand signin`);
      }
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return error.code === "invalid" ? 2 : 1;
    }
  }

  if (command === "version" || command === "update") {
    try {
      const settings = readConfig(home).control;
      const url = settings?.url;
      // An update can wait for a service that starts after a sleep.
      const service = url ? await ControlClient.version(url, command === "update" ? 45_000 : 10_000).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))) : null;
      if (command === "update") return await update(home, settings, service, values);
      const known = service && !(service instanceof Error) ? service : null;
      if (values.json) {
        printJson({ version: VERSION, image: IMAGE_VERSION, source: fromSource(), installed: readPointer(home), controlPlane: known });
        return 0;
      }
      console.log(`sand ${VERSION}${fromSource() ? " (from source)" : ""}`);
      console.log(`base image recipe: ${IMAGE_VERSION}`);
      if (!url) console.log("control plane: not in the configuration");
      else if (service instanceof Error) console.log(`control plane: no answer (${service.message})`);
      else if (known) {
        console.log(`control plane: sand ${known.version} (oldest CLI that it accepts: ${known.minClient}; base image recipe: ${known.image})`);
        if (compareVersions(known.version, VERSION) > 0) console.log('A newer sand is available. Run "sand update".');
      }
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 1;
    }
  }

  if (command === "config") {
    try {
      if (name === "models") {
        setDefaultModels(home, positionals.slice(2));
      } else if (name === "control" && positionals.length === 3) {
        await connectControl(home, positionals[2]!);
      } else if (name) {
        throw new SandError("invalid", 'use "sand config", "sand config models <provider/model>...", or "sand config control <address>"');
      }
      const config = readConfig(home);
      if (values.json) printJson(config);
      else {
        console.log(`Control plane: ${config.control?.url ?? "(none)"}`);
        const models = config.omp?.defaultModels ?? [];
        console.log(`File: ${configPath(home)}`);
        console.log("Default models for OMP, in the sequence of priority:");
        if (models.length === 0) console.log("  (none)");
        models.forEach((model, index) => console.log(`  ${index + 1}. ${model}`));
      }
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 2;
    }
  }
  let azureConfig: SandConfig["azure"];
  /** With a control plane, the control plane makes the cloud sandboxes. With none, this computer uses the Azure API. */
  let azure: AzureBackend | ControlBackend;
  /** Null: no control plane is in the configuration. Local sandboxes work without it. */
  let control: ControlClient | null = null;
  /** The audiences that the sign-in must give tokens for. */
  const audiences: string[] = [];
  const scopes: Record<string, string> = {};
  try {
    const config = readConfig(home);
    azureConfig = config.azure;
    const tenantId = config.entra?.tenantId ?? config.control?.tenantId;
    if (config.entra?.clientId) {
      if (!tenantId) throw new SandError("invalid", '"entra.clientId" in config.json also needs "entra.tenantId"');
      useSignIn({ clientId: config.entra.clientId, tenantId, home });
    }
    // The azure audience is first: its permission needs an approval, and that approval page shows all permissions.
    if (!config.control?.url && (azureConfig || process.env.SAND_AZURE_SUBSCRIPTION)) audiences.push(AZURE_RESOURCE);
    if (config.control?.clientId) {
      const resource = `api://${config.control.clientId}`;
      audiences.push(resource);
      scopes[resource] = `${resource}/${config.control.scope ?? "sand.use"}`;
    }
    azure = new AzureBackend({ settings: azureConfig });
    if (config.control?.url) {
      if (!config.control.clientId) {
        throw new SandError("invalid", '"control.url" in config.json also needs "control.clientId"');
      }
      control = new ControlClient({
        url: config.control.url,
        clientId: config.control.clientId,
        tenantId: config.control.tenantId,
        scope: config.control.scope,
      });
      azure = new ControlBackend(control, home);
    }
  } catch (error) {
    if (!(error instanceof SandError)) throw error;
    console.error(`sand: ${error.code}: ${error.message}`);
    return 2;
  }

  if (command === "profile") {
    try {
      return profileCommand(home, positionals.slice(1), { json: values.json, off: values.off });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 2;
    }
  }

  if (command === "signin" || command === "signout") {
    try {
      if (command === "signout") {
        await signOutUser();
        console.log("This computer does not have your Entra sign-in now.");
        return 0;
      }
      if (audiences.length === 0) {
        throw new SandError("invalid", 'nothing needs a sign-in: config.json has no "control" and no "azure" section');
      }
      const account = await signInUser({ resources: audiences, scopes, device: values.device, print: console.log });
      console.log(`Signed in as ${account}.`);
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 1;
    }
  }

  if (command === "services") {
    try {
      if (!control) throw new SandError("invalid", 'no control plane. Run: sand config control <address>');
      return await servicesCommand(control.sessionApi(), positionals.slice(1), { json: values.json });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return error.code === "invalid" ? 2 : 1;
    }
  }

  // The Git approvals (docs/repository-approvals.md, section 6.7).
  if (isGitAccessCommand(command)) {
    try {
      if (!control) throw new SandError("invalid", 'no control plane. Run: sand config control <address>');
      return await gitAccessCommand(control, command, positionals.slice(1), { json: values.json, all: values.all });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return error.code === "invalid" ? 2 : 1;
    }
  }

  if (command === "gateway") {
    try {
      if (!control) throw new SandError("invalid", 'no control plane. Run: sand config control <address>');
      return await gatewayCommand(control, positionals.slice(1), { json: values.json, readKey: readSecretLine });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return error.code === "invalid" ? 2 : 1;
    }
  }

  if (command === "notify") {
    try {
      if (!control) throw new SandError("invalid", 'no control plane. Run: sand config control <address>');
      return await notifyCommand(control.sessionApi(), positionals.slice(1), { json: values.json, readUrl: readSecretLine });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return error.code === "invalid" ? 2 : 1;
    }
  }

  if (command === "sessions") {
    try {
      if (!control) throw new SandError("invalid", 'no control plane. Run: sand config control <address>');
      const limit = values.limit === undefined ? undefined : Number(values.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new SandError("invalid", "--limit needs a number");
      return await sessionsCommand(control, positionals.slice(1), { archived: values.archived, json: values.json, limit });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 1;
    }
  }

  // "sand admin agent-login <identity> <provider>": an administrator signs in a provider login for an agent owner
  // (docs/agent-host.md, section 12.1). The device flow of "sand login"; the login is stored under agent:<identity>.
  if (command === "admin") {
    try {
      if (!control) throw new SandError("invalid", '"sand admin" needs a control plane. Run: sand config control <address>');
      const [, sub, identity, provider] = positionals;
      if (sub !== "agent-login" || !identity || !provider || positionals.length !== 4) {
        throw new SandError("invalid", 'the admin command is "sand admin agent-login <identity> <provider>"');
      }
      const known = (await control.logins(identity)).find((login) => login.provider === provider);
      if (!known) throw new SandError("invalid", `the control plane has no provider "${provider}"`);
      if (known.flow === "service") {
        const started = await control.startLogin(provider, identity);
        if (started.status !== "ok") {
          const { prompt, ticket } = started;
          console.log(`Sign in with the account of the agent (a service account, not your own account).`);
          console.log(`Open ${prompt.url}${prompt.code ? ` and type the code ${prompt.code}` : ""}`);
          for (;;) {
            await Bun.sleep(Math.max(prompt.intervalSeconds, 1) * 1000);
            if (await control.pollLogin(provider, ticket, identity)) break;
          }
        }
      } else {
        const result = await providerLogin(provider, consoleTerminal());
        await control.uploadLogin(result.provider, result.login, identity);
      }
      console.log(`The control plane now has the login "${provider}" for the agent owner agent:${identity}.`);
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 1;
    }
  }

  if (command === "control" || command === "login" || command === "logout" || command === "usage") {
    try {
      if (!control) {
        throw new SandError(
          "invalid",
          'no control plane. Run: sand config control <address>. ' +
            "With no control plane, log in in the agent session of each sandbox.",
        );
      }
      if (command === "control" && name !== undefined && name !== "status") {
        throw new SandError("invalid", 'the control command is "status"');
      }
      if (command === "usage") {
        const days = Number(values.days ?? 7);
        if (!Number.isInteger(days) || days < 1) throw new SandError("invalid", "--days needs a number of days");
        const { since, usage } = await control.usage(days);
        if (values.json) {
          printJson({ since, usage });
          return 0;
        }
        // The control plane knows only the ID of a sandbox. The name is in the local catalog.
        const names = new Map<string, string>();
        const local = new Catalog(join(home, "catalog.db"));
        for (const record of local.list()) names.set(record.id, record.name);
        local.close();
        if (usage.length === 0) {
          console.log(`No model requests from ${since} (UTC).`);
          return 0;
        }
        const count = (value: number) => value.toLocaleString("en-US");
        const row = (label: string[], rows: typeof usage) => [
          ...label,
          count(rows.reduce((sum, r) => sum + r.requests, 0)),
          count(rows.reduce((sum, r) => sum + r.input, 0)),
          count(rows.reduce((sum, r) => sum + r.output, 0)),
          count(rows.reduce((sum, r) => sum + r.cacheRead, 0)),
          count(rows.reduce((sum, r) => sum + r.cacheWrite, 0)),
          rows.reduce((sum, r) => sum + r.costUsd, 0).toFixed(2),
        ];
        printRows([
          ["DAY", "SANDBOX", "MODEL", "REQUESTS", "INPUT", "OUTPUT", "CACHE READ", "CACHE WRITE", "LIST USD"],
          ...usage.map((r) =>
            row([r.day, r.sandboxId ? (names.get(r.sandboxId) ?? r.sandboxId) : "(you)", `${r.provider}/${r.model}`], [r]),
          ),
          row(["TOTAL", "", ""], usage),
        ]);
        console.log('"LIST USD" is the price of the tokens at the list price. A subscription does not pay this amount.');
        return 0;
      }
      if (command === "logout") {
        if (!name) throw new SandError("invalid", '"sand logout" needs a provider name');
        await control.removeLogin(name);
        console.log(`The control plane does not have your login for "${name}" now.`);
      }
      if (command === "login" && name) {
        const known = (await control.logins()).find((login) => login.provider === name);
        if (known?.flow === "service") {
          // The control plane does the login flow. This computer gets no token.
          const started = await control.startLogin(name);
          // A login with no step of the engineer (Azure DevOps: from the Entra sign-in) is complete at once.
          if (started.status !== "ok") {
            const { prompt, ticket } = started;
            console.log(`Open ${prompt.url}${prompt.code ? ` and type the code ${prompt.code}` : ""}`);
            for (;;) {
              await Bun.sleep(Math.max(prompt.intervalSeconds, 1) * 1000);
              if (await control.pollLogin(name, ticket)) break;
            }
          }
          console.log(`The control plane now has your login for "${name}".`);
          if (known.kind === "git") {
            console.log(`Git in your sandboxes can use ${known.host} after the next "sand agent" or "sand new".`);
          }
        } else {
          const result = await providerLogin(name, consoleTerminal());
          await control.uploadLogin(result.provider, result.login);
          console.log(`The control plane now has your login for "${result.provider}".`);
          console.log("All your sandboxes use it. A session that runs gets it at its next start.");
        }
      }
      const me = await control.me();
      console.log(`Control plane: ${control.url}`);
      console.log(`Signed in as:  ${me.user.login}`);
      const account = await signedInAccount();
      console.log(`Entra token:   ${account ? `the sign-in of sand (${account})` : "the Azure CLI or a variable"}`);
      const logins = await control.logins();
      for (const login of logins) {
        console.log(`  ${login.provider}: ${login.status}${login.lastError ? ` (${login.lastError})` : ""}`);
      }
      if (!logins.some((login) => login.status === "ok" && login.kind !== "git")) console.log("No login is good. Run: sand login <provider>");
      return 0;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 1;
    }
  }
  const catalog = new Catalog(join(home, "catalog.db"));
  // The local agent (sand host run): the Docker broker only after `sand host enable --docker` (docs/host-agent.md).
  const docker = new DockerBackend(command === "host" && positionals[1] === "run" ? { broker: agentBroker(readComputer(home)?.computer), pidsLimit: HOST_PIDS } : {});
  const engine = new Engine({
    catalog,
    backends: [
      docker,
      azure,
      new FakeBackend({ persistPath: join(home, "fake-backend.json") }),
    ],
  });

  // The local agent (docs/host-agent.md). It needs the engine, and the sign-in only for "enable".
  if (command === "host") {
    try {
      const config = readConfig(home);
      const settings = config.control?.url && config.control.clientId
        ? { url: config.control.url, clientId: config.control.clientId, tenantId: config.control.tenantId, scope: config.control.scope }
        : null;
      return await hostCommand(positionals[1], { home, settings, control, engine, docker, values: { name: values.name, image: values.image, json: values.json, acceptNetworkReach: values["accept-network-reach"], docker: values.docker } });
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 2;
    }
  }

  /**
   * Put the cloud sandboxes of the control plane into the local catalog: a
   * sandbox from the web app, or from a different computer. Also get the
   * states of the cloud sandboxes that the catalog has.
   */
  const adopt = async (): Promise<void> => {
    if (!control || !(azure instanceof ControlBackend)) return;
    const local = catalog.list();
    for (const sandbox of await control.sandboxes()) {
      const info = sandbox.backend === "azure" ? toInfo(sandbox) : null;
      if (!info || !sandbox.cloud) continue;
      const known = local.find((record) => record.id === sandbox.sandboxId);
      if (known) {
        const same = known.placement?.backend === "azure" && known.placement.generation === info.placement.generation;
        if (same && isSettled(info.state) && known.state !== info.state && known.state !== "moving" && known.state !== "creating") {
          catalog.update({ ...known, state: info.state, updatedAt: sandbox.updatedAt });
        }
        continue;
      }
      // A name is not unique (0.20.0): a second sandbox with a name comes into the catalog too.
      catalog.insert({
        id: sandbox.sandboxId,
        name: sandbox.name,
        project: null,
        spec: { name: sandbox.name, backend: "azure", image: sandbox.cloud.image, harness: sandbox.cloud.harness ?? undefined },
        state: isSettled(info.state) ? info.state : info.state === "starting" ? "running" : "stopped",
        placement: info.placement,
        generation: info.placement.generation,
        previous: null,
        imageVersion: null,
        // The control plane connects a sandbox of the web app before each session.
        gateway: control?.url ?? null,
        workspaces: [],
        createdAt: sandbox.createdAt ?? sandbox.updatedAt,
        updatedAt: sandbox.updatedAt,
      });
    }
  };

  const pendingSandboxCreation = async (sandboxName: string): Promise<boolean> => {
    if (!control) return false;
    const sessions = await control.sessions({ limit: 20 });
    const api = control.sessionApi();
    for (const session of sessions) {
      if (session.mode !== "chat" || session.status !== "starting" || !session.currentSandboxId) continue;
      const snapshot = await api.getSession(session.id);
      if (snapshot && hasSandboxCreationNotice(sandboxName, snapshot.items)) return true;
    }
    return false;
  };
  /** True: a name, an ID or the unique start of an ID in the catalog. */
  const known = (text: string): boolean => {
    try {
      engine.resolve(text);
      return true;
    } catch (error) {
      if (error instanceof SandError && error.code === "not_found") return false;
      // The start of an ID that fits more than one sandbox: the catalog has them.
      if (error instanceof SandError) return true;
      throw error;
    }
  };
  // "sand cp": the sandbox name is in one of the two paths.
  let copy: CopyArguments | null = null;
  if (command === "cp") {
    try {
      copy = parseCopy(positionals.slice(1));
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: ${error.code}: ${error.message}`);
      return 2;
    }
  }
  const subject = copy ? copy.sandbox : command === "session" ? positionals[2] : name;
  // The catalog does not know the name: it can be a sandbox from the web app.
  if (command === "list" || (subject && command !== "new" && !known(subject))) {
    try {
      await adopt();
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      console.error(`sand: warning: no list of the cloud sandboxes from the control plane: ${error.message}`);
    }
  }

  if (
    control && subject && ["wait", "result", "send", "delete"].includes(command) &&
    !known(subject)
  ) {
    const isKnown = () => known(subject);
    await waitForSandboxAdoption({ isKnown, pending: () => pendingSandboxCreation(subject), adopt });
  }

  /**
   * The ID of the sandbox that a name, an ID or the start of an ID selects (0.20.0: a name is not unique). A name
   * selects the newest sandbox with the name; a note on stderr gives the short IDs of the others. "sand delete"
   * refuses a name that more than one sandbox has: a delete cannot be undone.
   */
  const pick = (text: string): string => {
    const { record, others } = engine.resolve(text);
    if (others.length > 0) {
      const ids = others.map((other) => shortId(other.id)).join(", ");
      if (command === "delete") {
        throw new SandError(
          "conflict",
          `${others.length + 1} sandboxes have the name "${text}"; give the ID of the one to delete: ${shortId(record.id)} (the newest), ${ids}. "sand list --name ${text}" shows them`,
        );
      }
      console.error(`sand: note: ${others.length + 1} sandboxes have the name "${text}"; this is the newest, ${shortId(record.id)}. The others: ${ids}. Give an ID to select one.`);
    }
    return record.id;
  };
  const need = (): string => {
    if (!name) throw new SandError("invalid", `"sand ${command}" needs a sandbox name`);
    return pick(name);
  };
  const defaultImage = (backend: BackendKind) =>
    backend === "azure" ? (azureConfig?.image ?? DEFAULT_AZURE_IMAGE) : DEFAULT_IMAGE;
  // A Docker sandbox with the default image gets the image of the current recipe, as the cloud does (src/cli/base-image.ts).
  const currentBaseImage = async (backend: BackendKind, image: string | undefined) => {
    if (backend !== "docker" || image !== undefined) return;
    const docker = process.env.SAND_DOCKER ?? "docker";
    const terminal = !values.json && process.stderr.isTTY === true;
    await ensureBaseImage(async (args, showOutput) => {
      const child = Bun.spawn([docker, ...args], { stdin: "ignore", stdout: showOutput ? "inherit" : "pipe", stderr: showOutput ? "inherit" : "pipe" });
      const stdout = showOutput ? "" : await new Response(child.stdout as ReadableStream).text();
      return { exitCode: await child.exited, stdout };
    }, (text) => console.error(text), terminal);
  };
  const show = (record: SandboxRecord) =>
    values.json ? printJson(record) : console.log(`${record.name}  ${record.state}  ${record.id}`);
  const terminalEnv = {
    TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color",
    COLORTERM: process.env.COLORTERM ?? "truecolor",
  };

  const warn = (text: string, error: unknown) => {
    if (!(error instanceof SandError)) throw error;
    console.error(`sand: warning: ${text}: ${error.message}`);
  };
  /**
   * Start the connection program in the sandbox. It accepts this computer and
   * the control plane. Null: the image of the sandbox does not have the program.
   */
  const startLink = async (record: SandboxRecord): Promise<string | null> => {
    const allow = [await deviceEndpoint(home), control ? await control.linkEndpoint().catch(() => null) : null];
    return ensureLink(engine, record.id, allow.filter((id): id is string => id !== null));
  };
  /**
   * Tell the control plane about the sandbox, thus the web app shows it.
   * `command` is the command of the agent session. A failure is not fatal.
   */
  /** The keys of the `--repo` clones of "sand new" (slice R2): the sandbox record has them after the --from remotes. */
  const clonedRepos: RepoRef[] = [];
  /** The repositories of a sandbox for the control plane: the remotes of the --from checkouts, then the --repo clones. */
  const sandboxRepos = (record: SandboxRecord): RepoRef[] => [...reposOfWorkspaces(record.workspaces), ...clonedRepos];
  const register = async (record: SandboxRecord, command?: string[]): Promise<void> => {
    if (!control) return;
    try {
      const backend = record.spec.backend;
      const repos = sandboxRepos(record);
      await control.putSandbox(record.id, {
        name: record.name,
        backend,
        location: backend === "azure" ? (process.env.SAND_AZURE_REGION || azureConfig?.region || "azure") : hostname(),
        state: record.state,
        ...(record.state === "running" ? { endpoint: await startLink(record) } : {}),
        ...(command ? { command } : {}),
        // 0.9.6: the Git remotes of the --from checkouts, as keys (never a URL). The sessions of the sandbox take them.
        ...(repos.length > 0 ? { repos } : {}),
        // Only a local placement declares its mode. The control plane sets the mode of a cloud placement.
        ...(backend !== "azure" && record.spec.credentials ? { credentials: record.spec.credentials } : {}),
        // 0.20.0: the labels of a local placement. The control plane has the labels of a cloud sandbox ("sand label").
        ...(backend !== "azure" ? { labels: ownLabels(record.spec.labels) } : {}),
        // 0.24.0: the feed selection of a local placement (docs/package-feeds.md). A cloud sandbox gives it at create.
        ...(backend !== "azure" && record.spec.feeds ? { feeds: record.spec.feeds } : {}),
      });
    } catch (error) {
      warn("the control plane did not get the record of the sandbox", error);
    }
  };
  /**
   * The commands that need the compute of the sandbox: it must run. With --start,
   * start it. Never start it with no --start, and never use old data of a stopped sandbox.
   */
  const running = async (record: SandboxRecord, what: string): Promise<SandboxRecord> => {
    if (record.state === "running") return record;
    const startable = record.state === "stopped" || record.state === "suspended";
    if (!values.start || !startable) {
      throw new SandError(
        "bad_state",
        `"sand ${what}" needs a sandbox that runs, and "${record.name}" is ${record.state}. ` +
          (startable ? `Run "sand start ${record.name}", or add --start.` : "Wait, then try again."),
      );
    }
    console.error(`Starting "${record.name}" (--start)...`);
    const started = await engine.start(record.id);
    await register(started);
    if (control && started.spec.credentials === "outside" && started.placement?.backend === "docker") await linkGateway(started);
    return started;
  };
  /**
   * The stream protocol of the connection program, for copies of files. Null:
   * this computer or the image of the sandbox does not have the connection program.
   */
  const streamFiles = async (record: SandboxRecord) => {
    // A sandbox whose egress is not open cannot reach the discovery and the relays of sand-link (docs/cli.md, "sand
    // cp"): its files go through the file API of the backend (fileApiCopy; the bundles: engine.putFile, getFile).
    if (!egressOpen(engine.get(record.id))) return null;
    if (!(await deviceEndpoint(home))) return null;
    const endpoint = await startLink(record);
    if (!endpoint) return null;
    return {
      put: (local: string, remote: string) => linkCopy(home, endpoint, "put", local, remote),
      get: (remote: string, local: string) => linkCopy(home, endpoint, "get", remote, local),
    };
  };
  /**
   * The copy of a workspace bundle. A docker sandbox is on this computer: `docker exec` copies the file at
   * the speed of a pipe. The connection program can go through a relay on the internet, and a bundle of
   * 30 MB then takes minutes. Other backends use the stream protocol.
   */
  const bundleFiles = async (record: SandboxRecord) =>
    engine.get(record.id).placement?.backend === "docker" ? null : streamFiles(record);
  /** Open a terminal through the connection program. */
  const linkTerminal = async (record: SandboxRecord, argv: string[], env: Record<string, string>): Promise<number> => {
    const endpoint = await startLink(record);
    if (!endpoint) {
      throw new SandError("unsupported", `the image of "${record.name}" has no connection program (sand-link); build the image again`);
    }
    return runLinkTerminal(home, endpoint, { argv, cwd: "/workspace", env });
  };

  /** Sign the Azure CLI in the sandbox in to the agent identity. A failure is not fatal. */
  const azureLogin = async (record: SandboxRecord): Promise<void> => {
    try {
      const result = await engine.exec(record.id, { argv: ["sh", "-c", AZURE_LOGIN], cwd: "/tmp", timeoutMs: 60_000 });
      if (result.exitCode !== 0) {
        const cause = new TextDecoder().decode(result.stderr).trim().split("\n").pop() || `exit code ${result.exitCode}`;
        console.error(`sand: warning: the Azure CLI in "${record.name}" did not sign in to the agent identity: ${cause}`);
      }
    } catch (error) {
      warn(`the Azure CLI in "${record.name}" did not sign in to the agent identity`, error);
    }
  };
  /**
   * The options of `connectSandbox` for the placement of a sandbox now. A docker sandbox can have
   * a proxy container that keeps the token (see DockerBackend). Then no token goes into the sandbox.
   */
  const proxyOptions = (record: SandboxRecord): { proxy?: LocalProxy; outside?: boolean } => {
    const current = engine.get(record.id);
    const placement = current.placement;
    if (!placement || placement.backend !== "docker") return {};
    return {
      outside: current.spec.credentials === "outside",
      proxy: {
        url: PROXY_ADDRESS,
        held: () => docker.requestRules.held!(placement),
        setRules: (rules, control, allowHosts) => docker.setLocalRules(placement, rules, control, allowHosts),
      },
    };
  };
  /** Remove the rules (with the token) from the proxy of a placement that stopped, for example after a move. */
  const dropRules = async (placement: SandboxRecord["placement"]): Promise<void> => {
    if (placement?.backend !== "docker") return;
    try {
      await docker.dropRules(placement);
    } catch (error) {
      warn("the proxy of the old placement keeps its rules; the control plane revokes their token at the next connection", error);
    }
  };
  /**
   * Start the chat bridge of a session in a sandbox (images/base/sand-bridge-start). It needs image recipe 7.
   * The answer: "running", "started", or "starting" (a download runs in the sandbox; the bridge connects after it).
   */
  const startBridge = async (record: SandboxRecord, sessionId: string, harness: string, harnessArgs: string[] = []): Promise<string> => {
    const result = await engine.exec(record.id, { argv: ["sand-bridge-start", sessionId, harness, "-", ...harnessArgs], cwd: "/tmp", timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      const cause = new TextDecoder().decode(result.stderr).trim().split("\n").pop() || `exit code ${result.exitCode}`;
      throw new SandError("backend", `the chat bridge did not start in "${record.name}": ${cause}. The image must have recipe 7 or later ("sand image build")`);
    }
    return new TextDecoder().decode(result.stdout).trim();
  };
  /** Start the bridges of the chat sessions of a sandbox again, for example after `sand start`. A failure is not fatal. */
  const restartBridges = async (record: SandboxRecord): Promise<void> => {
    if (!control) return;
    try {
      const chats = (await control.sessions({ limit: 200 })).filter((s) => s.mode === "chat" && s.currentSandboxId === record.id);
      for (const chat of chats) await startBridge(record, chat.id, chat.harness);
    } catch (error) {
      warn(`the chat bridges of "${record.name}" did not start again`, error);
    }
  };
  /** Give the sandbox its token and settings. Null: the control plane gave no answer. */
  const linkGateway = async (record: SandboxRecord): Promise<string[] | null> => {
    if (!control) {
      if (!record.gateway) noAccess(record.name, "no control plane is in config.json", false);
      return null;
    }
    try {
      const link = await connectSandbox(engine, control, record, proxyOptions(record));
      if (link.gitUserError) console.error(`sand: warning: ${link.gitUserError}`);
      for (const [provider, problem] of Object.entries(link.contextProblems ?? {})) {
        console.error(`sand: warning: no context window limit for ${provider}: ${problem}`);
      }
      const providers = link.providers;
      engine.setGateway(record.id, control.url);
      if (link.identity) await azureLogin(record);
      await writeMcp(record, link.mcp);
      return providers;
    } catch (error) {
      if (!(error instanceof SandError)) throw error;
      if (record.gateway) {
        console.error(`sand: warning: no connection to the control plane: ${error.message}. The sandbox keeps the settings that it has.`);
      } else noAccess(record.name, error.message, true);
      return null;
    }
  };
  /**
   * Merge the MCP servers of the sandbox and write them into the harness settings (docs/mcp.md). Not fatal: a
   * failure is a warning, and the sandbox keeps the settings that it has.
   */
  const mcpWarned = new Set<string>();
  const writeMcp = async (
    record: SandboxRecord,
    gateways: { base: string | null; relays: string[] } | undefined,
    options: { unattended?: boolean; quiet?: boolean } = {},
  ): Promise<SyncResult | null> => {
    try {
      const result = await syncMcp(engine, record.id, {
        gateways: gateways ?? { base: null, relays: [] },
        env: process.env,
        unattended: options.unattended,
      });
      for (const line of result.warnings) {
        if (options.quiet || mcpWarned.has(line)) continue;
        mcpWarned.add(line);
        console.error(`sand: warning: ${line}`);
      }
      return result;
    } catch (error) {
      warn(`the MCP settings of "${record.name}" were not written`, error);
      return null;
    }
  };
  /**
   * E6: the `questions` of the chat session: --questions and --escalate-after, else `fallback` (a prompt of this CLI with
   * no terminal session: `parent`). Null: no setting (the control plane keeps the route, or gives a new session `human`).
   */
  const questionsInput = (fallback?: QuestionRoute): QuestionsInput | null => {
    const route = (values.questions as QuestionRoute | undefined) ?? fallback;
    const escalate = seconds(values["escalate-after"], "--escalate-after");
    if (escalate !== null && route !== "parent") throw new SandError("invalid", '--escalate-after needs the question route "parent"');
    return route ? { route, ...(escalate !== null ? { escalateAfterSeconds: Math.max(1, escalate) } : {}) } : null;
  };
  /**
   * Find or create the chat session used by both the web UI and the CLI. `questions` (E6): the route of a new session;
   * `questions.existing`: also set it on a session that exists (an explicit --questions, or the session of a new sandbox).
   */
  const ensureChatSession = async (record: SandboxRecord, client: ControlClient, questions?: { route?: QuestionRoute; existing: boolean }): Promise<ChatSession> => {
    const wanted = questionsInput(questions?.route);
    const repos = sandboxRepos(record);
    if (repos.length > 0) await client.putSandbox(record.id, { repos }).catch((error) => warn("the control plane did not get the repositories of the sandbox", error));
    const providers = await linkGateway(record);
    let sandboxRunning = record.state === "running";
    try {
      // An idle sandbox (Azure stopped it after a time with no activity): the exec of the bridge start resumes it.
      const state = (await client.getSandbox(record.id)).state;
      sandboxRunning = state === "running" || state === "idle" || state === "starting";
    } catch (error) {
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    const existing = (await client.sessions({ sandboxId: record.id, limit: 10 })).find((session) => session.mode === "chat" && session.status !== "archived");
    const ensureBridge = async (sessionId: string, harness: string): Promise<string> => {
      const snapshot = await client.session(sessionId);
      if (snapshot.bridge) return "connected";
      if (!sandboxRunning) return "stopped";
      return startBridge(record, sessionId, harness);
    };
    if (existing) {
      if (values.approval !== undefined) await client.sessionApi().setApprovalMode(existing.id, approvalMode);
      const changeRoute = wanted && (values.questions !== undefined || values["escalate-after"] !== undefined || questions?.existing);
      const session = changeRoute ? await client.setSessionQuestions(existing.id, wanted) : existing;
      const bridge = await ensureBridge(existing.id, existing.harness);
      return { session, sessionId: existing.id, created: false, bridge };
    }
    const harnessName = values.harness ?? record.spec.harness ?? "omp";
    const harness = getHarness(harnessName);
    if (!harness.chat) throw new SandError("unsupported", `the chat session has no adapter for "${harnessName}"`);
    if (values.model) parseModel(values.model);
    if (harnessName === "omp") await engine.exec(record.id, { argv: ["sh", "-c", OMP_SETUP_DONE], cwd: "/tmp" });
    const model = values.model ?? (providers ? chooseModel(readConfig(home), providers) : null);
    const session = await client.createSession({
      harness: harnessName,
      backend: record.spec.backend,
      sandboxId: record.id,
      title: record.name,
      ...(model ? { model } : {}),
      ...(repos.length > 0 ? { repos } : {}),
      approvalMode,
      ...(wanted ? { questions: wanted } : {}),
    });
    const bridge = await ensureBridge(session.id, harnessName);
    return { session, sessionId: session.id, created: true, bridge };
  };
  /** (Preview.) `sand chat` and `sand agent` open the web-visible session in the terminal. */
  const openChat = async (record: SandboxRecord, client: ControlClient): Promise<number> => {
    const chat = await ensureChatSession(record, client);
    if (values.json) printJson({ session: chat.session, bridge: chat.bridge });
    else if (chat.created) console.log(`${chat.sessionId}  chat  ${chat.session.harness}  ${record.name}  bridge ${chat.bridge}`);
    const api = client.sessionApi();
    if (values.prompt) await api.sendPrompt(chat.sessionId, values.prompt, "queue");
    if (values.json) return 0;
    catalog.close();
    if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
      const editor = new LineEditor(process.stdin, (text) => process.stdout.write(text), { columns: () => process.stdout.columns, guardExit: true });
      const resize = () => editor.redraw();
      process.stdout.on("resize", resize);
      try {
        return await chatClient(api, chat.sessionId, { write: editor.write, lines: editor.lines, onInterrupt: (h) => editor.onInterrupt(h), close: () => editor.close() });
      } finally {
        process.stdout.off("resize", resize);
        editor.close();
        console.error(`\nDisconnected from "${record.name}". Continue: sand agent ${record.name}`);
      }
    }
    const input = createInterface({ input: process.stdin, terminal: false });
    const lines = input[Symbol.asyncIterator]();
    return await chatClient(api, chat.sessionId, { write: (text) => process.stdout.write(text), lines: { [Symbol.asyncIterator]: () => lines } });
  };
  const routeOf = (record: SandboxRecord) => {
    const harness = getHarness(record.spec.harness ?? "omp", { existing: true });
    return { harness, session: control !== null && harness.chat === true };
  };

  /** Start one legacy in-sandbox turn. */
  const send = async (record: SandboxRecord, prompt: string) => {
    const { harness } = routeOf(record);
    if (values.model) parseModel(values.model);
    const providers = await linkGateway(record);
    const model = values.model ?? (harness.name === "omp" && providers ? chooseModel(readConfig(home), providers) : null);
    lastSessionPrompt(home, record.id);
    clearSessionPrompt(home, record.id);
    return sendTurn(engine, record.id, harness, prompt, { model, maxTime: values["max-time"] });
  };
  const seconds = (text: string | undefined, option: string): number | null => {
    if (text === undefined) return null;
    return Math.ceil(durationMilliseconds(text, option) / 1000);
  };
  const turnNumber = (): number | undefined => {
    if (values.turn === undefined) return undefined;
    const value = Number(values.turn);
    if (!Number.isInteger(value) || value < 1) throw new SandError("invalid", "--turn must be a turn number");
    return value;
  };
  const showResult = (result: TurnResult): number => {
    if (values.json) printJson(result);
    else {
      console.error(`turn ${result.turn}: ${result.status}${result.model ? `, ${result.model}` : ""}`);
      if (result.text) console.log(result.text);
      if (result.error) console.error(`error: ${result.error}`);
      for (const repo of result.uncommitted) {
        console.error(`changes in ${repo.dir} that are not in a commit:`);
        for (const file of repo.files) console.error(`  ${file}`);
      }
    }
    return result.status === "done" ? 0 : result.status === "running" ? 3 : 1;
  };

  const queueSessionPrompt = async (record: SandboxRecord, client: ControlClient, chat: ChatSession, prompt: string, delivery: SendDelivery = "queue") => {
    if (prompt.trim() === "") throw new SandError("invalid", "the prompt is empty");
    const maxTimeMs = values["max-time"] === undefined ? undefined : durationMilliseconds(values["max-time"], "--max-time");
    if (values.model) parseModel(values.model);
    lastSessionPrompt(home, record.id);
    const api = client.sessionApi();
    const snapshot = await api.getSession(chat.sessionId);
    const alreadyRunning = snapshot?.session.status === "running" || snapshot?.queue.some((entry) => entry.status === "processing") === true;
    if (values.model && !chat.created) await api.configure(chat.sessionId, { model: values.model });
    // --interrupt: stop the running turn first, thus the prompt is the next turn (and the interrupt cannot stop it).
    let interrupted = false;
    if (delivery === "interrupt" && alreadyRunning) {
      try {
        await api.interrupt(chat.sessionId);
        interrupted = true;
      } catch (error) {
        // No bridge: there is no turn to stop in the harness. The control plane ends the prompt itself.
        if (!(error instanceof ApiError && error.status === 409 && error.code === "no_bridge")) throw error;
      }
    }
    const promptReceipt = await api.queuePrompt(chat.sessionId, prompt, delivery === "steer" ? "steer" : "queue");
    const ref: SessionPromptRef = {
      sandboxId: record.id,
      sessionId: chat.sessionId,
      promptId: promptReceipt.id,
      ...(maxTimeMs === undefined ? {} : { maxTimeMs }),
    };
    rememberSessionPrompt(home, ref);
    return { ref, prompt: promptReceipt, alreadyRunning, interrupted };
  };

  /** Recover the initial prompt made by an API client before this CLI had local prompt state. */
  const sessionPromptFor = async (record: SandboxRecord): Promise<SessionPromptRef> => {
    const saved = lastSessionPrompt(home, record.id);
    if (saved) return saved;
    const session = (await control!.sessions({ sandboxId: record.id, limit: 10 }))
      .find((entry) => entry.mode === "chat" && entry.archivedAt === null);
    if (!session) throw new SandError("not_found", `the sandbox "${record.name}" has no sent session prompt. Run "sand send ${record.name} <prompt>".`);
    const snapshot = await control!.sessionApi().getSession(session.id);
    // A newSandbox prompt is queued before the bridge hello, before its user_message transcript item exists.
    const promptId = snapshot ? latestUserPromptId(snapshot.items) ?? snapshot.queue[0]?.id ?? null : null;
    if (!promptId) throw new SandError("not_found", `the sandbox "${record.name}" has no sent session prompt. Run "sand send ${record.name} <prompt>".`);
    const ref = { sandboxId: record.id, sessionId: session.id, promptId };
    rememberSessionPrompt(home, ref);
    return ref;
  };

  const requestLines = (entry: OpenRequest, sandboxName: string): string[] => {
    const request = entry.request;
    const fields = request.form?.fields.map((field) => ({
      key: field.name, label: field.label, options: field.options?.map((option) => option.label) ?? [],
      multi: field.multi, optional: !field.required, kind: field.kind,
    })) ?? request.questions?.map((question, index) => ({
      key: question.id || String(index + 1), label: question.text, options: question.options,
      multi: question.multiSelect, optional: question.optional === true, kind: question.options.length ? "choice" : "text",
    })) ?? [{ key: "1", label: request.title, options: request.options ?? [], multi: false, optional: false, kind: "choice" }];
    const lines = [`The agent asks (request ${entry.id}, ${request.kind}): ${request.title}`];
    for (const field of fields) {
      const detail = field.options.length ? `  [${field.options.join(", ")}]` : `  (${field.kind})`;
      lines.push(`  ${field.key}  ${field.label}${detail}${field.multi ? "  (more than one)" : ""}${field.optional ? "  (optional)" : "  required"}`);
    }
    const answerFields = request.form
      ? request.form.fields.flatMap((field) => field.multi ? [`${field.name}=<value>`, `${field.name}=<value>`] : [`${field.name}=<value>`])
      : (request.questions?.length ?? 0) > 1
        ? request.questions!.flatMap((question, index) => question.multiSelect ? [`${question.id || index + 1}=<value>`, `${question.id || index + 1}=<value>`] : [`${question.id || index + 1}=<value>`])
        : ["<value>"];
    lines.push(`Answer: sand answer ${sandboxName} ${entry.id} ${answerFields.join(" ")}`);
    return lines;
  };
  const inputRequestJson = (entry: OpenRequest, sandboxName: string) => ({
    id: entry.id, kind: entry.request.kind, title: entry.request.title,
    ...(entry.request.questions ? { questions: entry.request.questions } : {}),
    ...(entry.request.form ? { form: entry.request.form } : {}),
    answer: requestLines(entry, sandboxName).at(-1)!.slice("Answer: ".length),
  });
  const waitSessionPrompt = (client: ControlClient, ref: SessionPromptRef, timeoutSeconds: number | null, throughInput = false, sandboxName = "sandbox"): Promise<SessionWaitOutcome> =>
    waitSessionPromptLoop(client.sessionApi(), ref, {
      timeoutSeconds,
      throughInput,
      onInput: (requests) => { for (const request of requests) for (const line of requestLines(request, sandboxName)) console.error(line); },
      onNoBridge: () => console.error(`sand: warning: prompt ${ref.promptId} has been queued for over 60 seconds with no connected bridge.`),
      onRetry: (error, waitMs) => console.error(`sand: warning: ${error instanceof ApiError ? `the control plane answered ${error.status}` : "the connection to the control plane failed"}; trying again in ${Math.ceil(waitMs / 1000)} s.`),
      onMaxTimeExceeded: () => rememberSessionPrompt(home, { ...ref, maxTimeExceeded: true }),
    });

  const sessionResult = async (record: SandboxRecord, ref: SessionPromptRef): Promise<SessionTurnResult> => {
    const stored = lastSessionPrompt(home, ref.sandboxId);
    const current = stored?.sessionId === ref.sessionId && stored.promptId === ref.promptId ? stored : ref;
    const answer = await control!.sessionApi().waitPrompt(current.sessionId, current.promptId, 0);
    const maxTimeExceeded = current.maxTimeExceeded && (answer.status === "interrupted" || answer.status === "cancelled");
    const requests = answer.requests ?? [];
    const needsInput = answer.status === "running" && (answer.needsInput === true || requests.length > 0);
    const status = needsInput ? "needs_input" : answer.status === "done" ? "done" : answer.status === "running" ? "running" : "failed";
    const error = maxTimeExceeded ? "max time" : answer.result?.error ?? (answer.status === "interrupted" || answer.status === "cancelled" ? "interrupted" : answer.status === "failed" ? "the prompt failed" : null);
    let live = record;
    if (record.state !== "running") {
      await engine.reconcile().catch(() => []);
      live = engine.get(record.id);
    }
    const uncommitted = needsInput || answer.prompt.status === "queued" || live.state !== "running" ? [] : await workspaceChanges(engine, record.id);
    return {
      sessionId: current.sessionId, promptId: current.promptId, status, promptStatus: answer.prompt.status,
      text: answer.result?.text ?? null, model: answer.result?.model ?? null, usage: answer.result?.usage ?? null,
      error, uncommitted, ...(needsInput ? { requests, parked: answer.parked ?? false } : {}),
    };
  };

  const showSessionResult = (result: SessionTurnResult, alreadyRunning?: boolean, sandboxName = "sandbox"): number => {
    const resultJson = result.status === "needs_input"
      ? { sessionId: result.sessionId, promptId: result.promptId, status: result.status, promptStatus: result.promptStatus, parked: result.parked ?? false, requests: (result.requests ?? []).map((request) => inputRequestJson(request, sandboxName)) }
      : result;
    if (values.json) printJson(alreadyRunning === undefined ? resultJson : { ...resultJson, alreadyRunning });
    else {
      console.error(`session ${result.sessionId} prompt ${result.promptId}: ${result.status}${result.model ? `, ${result.model}` : ""}`);
      if (result.status === "needs_input") for (const request of result.requests ?? []) for (const line of requestLines(request, sandboxName)) console.log(line);
      if (result.status === "running" && result.promptStatus === "queued") console.error("The prompt has not started yet.");
      if (result.text) console.log(result.text);
      if (result.usage) console.error(`usage: input ${result.usage.input}, output ${result.usage.output}, cost ${result.usage.cost ?? "unknown"}`);
      if (result.error) console.error(`error: ${result.error}`);
      for (const repo of result.uncommitted) {
        console.error(`changes in ${repo.dir} that are not in a commit:`);
        for (const file of repo.files) console.error(`  ${file}`);
      }
    }
    return sessionResultExitCode(result.status);
  };

  const showSessionWait = (outcome: SessionWaitOutcome, ref: SessionPromptRef, sandboxName: string): number => {
    const needsInput = !values["through-input"] && !outcome.timedOut && !outcome.lost && outcome.answer.status === "running" && (outcome.answer.needsInput === true || (outcome.answer.requests?.length ?? 0) > 0);
    const status = outcome.lost ? "lost" : needsInput ? "needs_input" : outcome.timedOut ? "running" : outcome.answer.status === "done" ? "done" : outcome.answer.status === "running" ? "running" : "failed";
    const error = outcome.maxTimeExceeded ? "max time" : outcome.answer.result?.error ?? (outcome.answer.status === "interrupted" || outcome.answer.status === "cancelled" ? "interrupted" : outcome.answer.status === "failed" ? "the prompt failed" : null);
    if (values.json) {
      if (needsInput) printJson({ sessionId: ref.sessionId, promptId: ref.promptId, status, promptStatus: outcome.answer.prompt.status, parked: outcome.answer.parked ?? false, requests: (outcome.answer.requests ?? []).map((request) => inputRequestJson(request, sandboxName)) });
      else printJson({ sessionId: ref.sessionId, promptId: ref.promptId, status, promptStatus: outcome.answer.prompt.status, bridge: outcome.answer.bridge, sessionStatus: outcome.answer.sessionStatus, ...(error ? { error } : {}) });
    } else {
      console.log(`session ${ref.sessionId} prompt ${ref.promptId}: ${status}`);
      if (needsInput) for (const request of outcome.answer.requests ?? []) for (const line of requestLines(request, sandboxName)) console.log(line);
      else if (outcome.lost) console.error("error: the prompt remained queued for 5 minutes with no connected bridge");
      else if (error) console.error(`error: ${error}`);
    }
    return sessionWaitExitCode(status, outcome.timedOut);
  };


  // "sand agent|code <name> --new": make the sandbox when it does not exist, then continue (one step, not two).
  if (command === "agent" || command === "code") try {
    if (values.new && values.json) throw new SandError("invalid", `--new does not take --json; use "sand new <name> --json", then "sand ${command} <name>"`);
    if (values.new && !name) name = nameFromFolder(values.from?.[0]);
    if (!values.new && (values.from || values.backend || values.image || values.env || values.profile || values.mcp)) {
      throw new SandError("invalid", `--from, --backend, --image, --env, --profile and --mcp make a sandbox; add --new`);
    }
    if (name && !known(name)) {
      let make = values.new;
      if (!make && process.stdin.isTTY === true && process.stdout.isTTY === true) {
        make = await confirm(`There is no sandbox "${name}". Make it now? [Y/n] `);
        if (!make) return 1;
      }
      if (!make) throw new SandError("not_found", `there is no sandbox "${name}". Make it and open it: sand ${command} ${name} --new [--from <path>]`);
      const args = ["new", name];
      for (const from of values.from ?? []) args.push("--from", from);
      for (const env of values.env ?? []) args.push("--env", env);
      for (const entry of values.mcp ?? []) args.push("--mcp", entry);
      if (values["no-profile"]) args.push("--no-profile");
      for (const key of ["backend", "image", "approval", "profile", "questions"] as const) {
        if (values[key] !== undefined) args.push(`--${key}`, values[key]!);
      }
      const harness = values.harness ?? (command === "agent" ? "omp" : undefined);
      if (harness) args.push("--harness", harness);
      const made = await main(args);
      if (made !== 0) return made;
    } else if (values.new && name) {
      console.error(`sand: the sandbox "${name}" exists; sand opens it`);
    }
  } catch (error) {
    if (!(error instanceof SandError)) throw error;
    console.error(`sand: ${error.code}: ${error.message}`);
    return error.code === "invalid" ? 2 : 1;
  }

  try {
    switch (command) {
      case "requests":
      case "answer":
      case "escalate": {
        const record = engine.get(need());
        const { session: useSession } = routeOf(record);
        if (!control || !useSession) throw new SandError("invalid", `sand ${command} needs a control-plane chat session`);
        const chat = (await control.sessions({ sandboxId: record.id, limit: 10 })).find((entry) => entry.mode === "chat" && entry.status !== "archived");
        if (!chat) throw new SandError("not_found", `the sandbox "${record.name}" has no chat session`);
        const api = control.sessionApi();
        if (command === "requests") {
          if (positionals.length !== 2) throw new SandError("invalid", 'use "sand requests <name> [--all] [--json]"');
          const listed = await api.listRequests(chat.id, values.all ? undefined : "open");
          const answeredPromptId = listed.filter((request) => request.status === "resolved").at(-1)?.promptId;
          const requests = values.all
            ? listed.filter((request) => request.status === "open" || (request.status === "resolved" && request.promptId === answeredPromptId))
            : listed;
          if (values.json) printJson({ requests });
          else if (requests.length === 0) console.log("No open requests.");
          else for (const request of requests) {
            console.log(`${request.id}  ${request.status}`);
            const lines = requestLines(request, record.name);
            for (const line of lines.slice(0, request.status === "open" ? undefined : -1)) console.log(line);
            if (request.status === "resolved") console.log(`Answer: ${JSON.stringify(request.resolution)}`);
          }
          return 0;
        }
        if (command === "escalate") {
          if (positionals.length !== 3) throw new SandError("invalid", 'use "sand escalate <name> <request ID> [--note <text>]"');
          const requestId = positionals[2]!;
          const open = (await api.listRequests(chat.id, "open")).find((request) => request.id === requestId);
          if (!open) {
            console.error(`sand: request ${requestId} is not open`);
            return 1;
          }
          await control.escalateRequest(chat.id, requestId, values.note);
          // One line that the parent can put in its own thread (docs/elicitation.md, section 3.4).
          const title = open.request.title.length > 60 ? `${open.request.title.slice(0, 59)}…` : open.request.title;
          if (values.json) printJson({ escalated: requestId });
          else console.log(`Escalated "${title}" of sandbox ${record.name} to the owner; the answer resumes the task.`);
          return 0;
        }

        if (positionals.length < 3) throw new SandError("invalid", 'use "sand answer <name> <request ID> <answer>..."');
        const requestId = positionals[2]!;
        const open = (await api.listRequests(chat.id, "open")).find((request) => request.id === requestId);
        if (!open) {
          console.error(`sand: request ${requestId} is not open`);
          return 1;
        }
        if (values.all) throw new SandError("invalid", "--all applies only to sand requests");
        let jsonAnswer: unknown;
        if (values["json-file"] !== undefined) {
          if (positionals.length > 3) throw new SandError("invalid", "use positional answers or --json, not both");
          try {
            const text = values["json-file"] === "-" ? await Bun.stdin.text() : readFileSync(values["json-file"], "utf8");
            jsonAnswer = JSON.parse(text);
          } catch (error) {
            throw new SandError("invalid", `cannot read --json answer: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        let decision = parseRequestAnswer(open.request, positionals.slice(3), jsonAnswer);
        if (values.message !== undefined) {
          if (decision.type !== "deny") throw new SandError("invalid", "--message applies only to deny");
          decision = { ...decision, message: values.message };
        }
        try {
          await api.answerRequest(chat.id, requestId, decision);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          console.error(`sand: ${error.code}: ${error.message}`);
          return error.status === 400 && error.code === "invalid_answer" ? 2 : 1;
        }
        if (values.json) printJson({ answered: requestId });
        else console.log(`Answered request ${requestId}.`);
        return 0;
      }
      case "send": {
        const record = engine.get(need());
        let prompt = values.prompt ?? [...positionals.slice(2), ...rest].join(" ");
        if (prompt === "" || prompt === "-") prompt = await Bun.stdin.text();
        const { session: useSession } = routeOf(record);
        if (useSession && control) {
          if (values.model) parseModel(values.model);
          // E6: a session that sand send makes is `parent` (this CLI waits; it escalates after 30 minutes).
          const chat = await ensureChatSession(record, control, { route: "parent", existing: false });
          const queued = await queueSessionPrompt(record, control, chat, prompt, delivery);
          if (!values.json) {
            console.log(`session ${queued.ref.sessionId} prompt ${queued.ref.promptId} queued.`);
            if (queued.alreadyRunning) {
              console.log(
                delivery === "steer" ? "A turn is running; the prompt goes into it at the next tool boundary."
                  : delivery === "interrupt" ? "The running turn was interrupted; this prompt is the next turn."
                  : "A prompt is already running; this prompt is queued behind it.",
              );
            }
          }
          if (!values.wait) {
            if (values.json) printJson({ sessionId: queued.ref.sessionId, promptId: queued.ref.promptId, status: queued.prompt.status, alreadyRunning: queued.alreadyRunning, delivery, ...(delivery === "interrupt" ? { interrupted: queued.interrupted } : {}) });
            else console.log(`Next: sand wait ${record.name}, then: sand result ${record.name}`);
            if (values["max-time"] !== undefined) {
              const note = "Note: --max-time is enforced only while sand wait is running.";
              if (values.json) console.error(note);
              else console.log(note);
            }
            return 0;
          }
          const outcome = await waitSessionPrompt(control, queued.ref, seconds(values.timeout, "--timeout"), values["through-input"], record.name);
          if (outcome.lost || outcome.timedOut || ((outcome.answer.needsInput === true || (outcome.answer.requests?.length ?? 0) > 0) && !values["through-input"])) return showSessionWait(outcome, queued.ref, record.name);
          const result = await sessionResult(record, queued.ref);
          return showSessionResult(result, queued.alreadyRunning, record.name);
        }
        if (delivery !== "queue") throw new SandError("invalid", `--${delivery} needs the chat session (a control plane and a harness with a session bridge)`);
        const state = await send(record, prompt);
        if (!values.wait) {
          if (values.json) printJson(state);
          else {
            console.log(`turn ${state.turn} of "${record.name}" runs.`);
            console.log(`Next: sand wait ${record.name}, then: sand result ${record.name}`);
          }
          return 0;
        }
        await waitTurn(engine, record.id, { turn: state.turn, timeoutSeconds: seconds(values.timeout, "--timeout") });
        const result = await turnResult(engine, record.id, (name) => getHarness(name, { existing: true }), state.turn);
        return result ? showResult(result) : 1;
      }
      case "wait": {
        const record = engine.get(need());
        const saved = lastSessionPrompt(home, record.id);
        const { session: useSession } = routeOf(record);
        if (useSession && control) {
          if (values.turn !== undefined) throw new SandError("invalid", "--turn is only for the in-sandbox turn path");
          const ref = await sessionPromptFor(record);
          const outcome = await waitSessionPrompt(control, ref, seconds(values.timeout, "--timeout"), values["through-input"], record.name);
          return showSessionWait(outcome, ref, record.name);
        }
        const state = await waitTurn(engine, record.id, { turn: turnNumber(), timeoutSeconds: seconds(values.timeout, "--timeout") });
        if (!state) throw new SandError("not_found", `the sandbox "${record.name}" has no turn. Run "sand send ${record.name} <prompt>".`);
        if (values.json) printJson(state);
        else console.log(`turn ${state.turn}: ${state.status}`);
        return state.status === "done" ? 0 : state.status === "running" ? 124 : 1;
      }
      case "result": {
        const record = engine.get(need());
        const saved = lastSessionPrompt(home, record.id);
        const { session: useSession } = routeOf(record);
        if (useSession && control) {
          if (values.turn !== undefined) throw new SandError("invalid", "--turn is only for the in-sandbox turn path");
          const ref = await sessionPromptFor(record);
          const result = await sessionResult(record, ref);
          return showSessionResult(result, undefined, record.name);
        }
        const result = await turnResult(engine, record.id, (name) => getHarness(name, { existing: true }), turnNumber());
        if (!result) throw new SandError("not_found", `the sandbox "${record.name}" has no turn. Run "sand send ${record.name} <prompt>".`);
        return showResult(result);
      }
      case "new": {
        if (!name) throw new SandError("invalid", '"sand new" needs a sandbox name');
        // --fresh: a new sandbox like the newest sandbox with the name (the name, the backend, the harness, the
        // --from checkouts, the size, the egress and the labels), with an empty workspace and a new session. The old
        // sandbox stays. An option on the command line wins.
        const source = values.fresh ? engine.get(pick(name)) : null;
        const newName = source?.name ?? name;
        if (source) {
          values.backend ??= source.spec.backend;
          values.harness ??= source.spec.harness;
          if (values.from === undefined) {
            const paths = source.workspaces.map((origin) => origin.hostPath);
            const gone = paths.filter((path) => !existsSync(path));
            for (const path of gone) console.error(`sand: warning: the checkout ${path} of "${source.name}" is gone; the fresh sandbox does not get it`);
            values.from = paths.filter((path) => existsSync(path));
          }
        }
        const labels = { ...ownLabels(source?.spec.labels), ...parseLabels(values.label ?? []) };
        // The size: an option wins over the size of the --fresh source, one value at a time.
        const limits = { ...source?.spec.limits, ...parseLimits(values) };
        // The egress: --egress wins over the egress of the --fresh source.
        const egress = parseEgressOptions(values.egress, values["allow-host"]) ?? source?.spec.egress;
        if (values.profile !== undefined && values["no-profile"]) throw new SandError("invalid", "use --profile or --no-profile, not both");
        const selected = selectProfile(readConfig(home), values["no-profile"] ? false : values.profile);
        const profile = selected?.profile ?? {};
        values.backend ??= profile.backend;
        values.image ??= profile.image;
        values.harness ??= profile.harness;
        if (selected && "credentials" in selected.profile) {
          console.error(`sand: the profile "${selected.name}" has the key "credentials"; sand ignores it (removed in 0.12.0): the credentials mode follows the control plane address. Remove it: sand profile unset ${selected.name} credentials`);
        }
        values.env = [...Object.entries(profile.env ?? {}).map(([key, value]) => `${key}=${value}`), ...(values.env ?? [])];
        // The feed selection (docs/package-feeds.md, section 5.2), deprecated: the profile's feeds, --feed and
        // --no-default-feeds. A sandbox gets each feed with a credential that its owner can use with no selection; the
        // selection changes only the public feeds, for one more release. No option: the selection of the --fresh source.
        const feedNames = [...new Set([...(profile.feeds ?? []), ...(values.feed ?? [])])];
        const deprecated = feedSelectionDeprecation({ profile: selected && profile.feeds?.length ? selected.name : null, feed: (values.feed ?? []).length > 0, noDefaults: values["no-default-feeds"] === true });
        if (deprecated) console.error(deprecated);
        let feeds: FeedSelection | undefined = feedNames.length > 0 || values["no-default-feeds"]
          ? { names: feedNames, defaults: !values["no-default-feeds"] }
          : source?.spec.feeds;
        if (feeds) {
          const problem = feedNamesProblem(feeds.names, "--feed");
          if (problem) throw new SandError("invalid", problem);
          if (!control) {
            console.error("sand: no control plane, so the feed selection has no effect");
            feeds = undefined;
          } else if (feeds.names.length > 0) {
            const known = new Set((await control.feedCatalog()).map((entry) => entry.name));
            const unknown = feeds.names.filter((feed) => !known.has(feed));
            if (unknown.length > 0) {
              console.error(`sand: no feed ${unknown.map((feed) => `"${feed}"`).join(", ")} in the catalog of the control plane; sand leaves ${unknown.length === 1 ? "it" : "them"} out. Run: sand feeds`);
              feeds = { ...feeds, names: feeds.names.filter((feed) => known.has(feed)) };
            }
          }
        }
        const mcpSelection: Record<string, McpLayerEntry> = {
          ...(selected ? profileEntries(selected.name, profile.mcpServers) : {}),
          ...parseMcpFlags(values.mcp ?? []),
        };
        {
          // Find the problems of the MCP entries before the sandbox exists.
          const preview = mergeLayers({ platform: {}, sandbox: mcpSelection, repositories: [] });
          const missing = missingSecrets(preview.servers, process.env);
          if (missing.length > 0) throw new SandError("invalid", `the MCP servers need these variables in your environment: ${missing.join(", ")}`);
        }
        if (selected && !values.json) console.log(`profile ${selected.name}`);
        if (values.prompt !== undefined) {
          if (values.prompt.trim() === "") throw new SandError("invalid", "the prompt is empty");
          if (!values.harness) throw new SandError("invalid", "--prompt needs --harness");
          getHarness(values.harness);
          if (values.model) parseModel(values.model);
          if (values["max-time"] !== undefined) durationMilliseconds(values["max-time"], "--max-time");
        }
        if (values.approval !== undefined) {
          if (!control) throw new SandError("invalid", '"sand new --approval" needs a control plane. Run: sand config control <address>');
          const approvalHarness = values.harness ? getHarness(values.harness) : null;
          if (!approvalHarness?.chat) throw new SandError("invalid", '"sand new --approval" needs --harness omp');
        }
        const backend = (values.backend ?? process.env.SAND_BACKEND ?? "docker") as BackendKind;
        if (!BACKEND_KINDS.includes(backend)) {
          throw new SandError("invalid", `unknown backend "${backend}"`);
        }
        if (values.harness) getHarness(values.harness);
        // The credentials mode of a docker sandbox follows the control plane address (no option since 0.12.0).
        const credentials = backend === "docker" ? defaultLocalCredentials(control?.url) : undefined;
        // Find all problems with the local repositories before the sandbox exists.
        const sources = values.from ?? [];
        const folders = new Set<string>();
        for (const source of sources) {
          const folder = workspaceFolder((await findLocalRepository(source)).root);
          if (folders.has(folder)) {
            throw new SandError("invalid", `two --from paths have the folder name "${folder}"`);
          }
          folders.add(folder);
        }
        // --repo (slice R2): clones in the sandbox through the Git proxy of the control plane; no local checkout.
        // Each spec is checked, and the control plane checks the host, the login and the access, before the sandbox exists.
        const repoSpecs = repoOptions(values.repo, values.depth, folders);
        let clones: Awaited<ReturnType<typeof cloneTargets>> = [];
        if (repoSpecs.length > 0) {
          if (!control) throw new SandError("invalid", '"sand new --repo" needs a control plane: the clone goes through its Git proxy. Run: sand config control <address>');
          if (!connectsAtCreate({ harness: values.harness, credentials, backend, control: true })) {
            throw new SandError("invalid", '"sand new --repo" needs a sandbox that gets the Git settings at creation: a cloud sandbox, or add --harness');
          }
          clones = await cloneTargets(repoSpecs, (repo) => control.checkRepository(repo));
        }
        // The steps can take a time (a new image, a large repository). Show each step on a terminal.
        const progress = (text: string) => {
          if (!values.json && process.stderr.isTTY === true) console.error(text);
        };
        await currentBaseImage(backend, values.image);
        progress(`creating the sandbox ${newName} (${backend})...`);
        const record = await engine.create({
          name: newName,
          backend,
          image: values.image ?? defaultImage(backend),
          harness: values.harness,
          ...(credentials === "outside" ? { credentials } : {}),
          env: parseEnv(values.env ?? []),
          ...(Object.keys(limits).length > 0 ? { limits } : {}),
          ...(egress ? { egress } : {}),
          ...(Object.keys(labels).length > 0 ? { labels } : {}),
          ...(feeds ? { feeds } : {}),
        });
        if (source && !values.json) console.error(`sand: a fresh sandbox ${shortId(record.id)}; the old sandbox ${shortId(source.id)} stays ("sand delete ${shortId(source.id)}" removes it)`);
        // A failed copy removes the new sandbox: it has no token and no settings yet (removeOnFailure).
        await removeOnFailure(
          record.name,
          async () => {
            const files = sources.length > 0 ? await bundleFiles(engine.get(record.id)) : null;
            for (const source of sources) {
              progress(`copying ${source}...`);
              const origin = await pushWorkspace(engine, record.id, source, undefined, files);
              if (!values.json) {
                console.log(
                  `copied ${origin.hostPath} (${origin.branch ?? "detached HEAD"}) to ${origin.dir}`,
                );
              }
            }
          },
          async () => {
            await engine.delete(record.id);
            // The control plane may have made a token at the create (a cloud sandbox); it must not work.
            await control?.revokeSandbox(record.id).catch(() => 0);
          },
        );
        // The control plane must have the record of the sandbox before the sandbox gets its settings.
        await register(engine.get(record.id));
        // The repository list of the deployment (docs/repository-approvals.md, section 4, Q4): the repositories that
        // the person selected (--repo, and the remotes of --from) are the approval of the keys outside the list for
        // this sandbox. The control plane makes the grants before the clone; with no list it makes none.
        if (control && clones.length + sources.length > 0) {
          const selected = [...clones.map(({ spec }) => spec.repo), ...sandboxRepos(engine.get(record.id)).map((item) => item.repo)];
          try {
            const grants = await control.selectionGrants(record.id, selected);
            for (const { repo } of grants) {
              if (!values.json) console.error(`sand: ${repo} is not on the repository list of this deployment: your selection gives this sandbox read access`);
            }
          } catch (error) {
            warn("the control plane did not give this sandbox access to the selected repositories", error);
          }
        }
        if (Object.keys(mcpSelection).length > 0) await writeSelection(engine, record.id, mcpSelection);
        let mcpGateways: { base: string | null; relays: string[] } | undefined;
        let connected = false;
        let networkReady = true;
        // The sandbox token and the gateway settings. `sand agent` does this again, thus a failure is not fatal.
        // A cloud sandbox gets them with no harness too: its Docker tunnel needs the token.
        if (connectsAtCreate({ harness: values.harness, credentials, backend, control: control !== null })) {
          if (!control) noAccess(record.name, "no control plane is in config.json", false);
          else {
            try {
              progress("connecting the sandbox to the control plane...");
              const link = await connectSandbox(engine, control, record, proxyOptions(record));
              if (link.gitUserError) console.error(`sand: warning: ${link.gitUserError}`);
              engine.setGateway(record.id, control.url);
              mcpGateways = link.mcp;
              connected = true;
              // A fresh Azure sandbox can run commands before it resolves names: wait for the control plane (the Git
              // proxy) before the steps that need the network (src/contract/sandbox-network.ts).
              if (backend === "azure") {
                progress("waiting for the network of the sandbox...");
                const answer = await waitForNetwork((request) => engine.exec(record.id, request), control.url);
                if (answer.state === "timeout") {
                  networkReady = false;
                  console.error(`sand: warning: ${answer.message.replace(/^The/, "the")}${link.identity || clones.length > 0 ? " No Azure sign-in and no --repo clone ran." : ""}`);
                }
              }
              if (link.identity && networkReady) await azureLogin(record);
            } catch (error) {
              if (!(error instanceof SandError)) throw error;
              noAccess(record.name, error.message, true);
            }
          }
        }
        if (clones.length > 0) {
          if (!connected) console.error(`sand: warning: the sandbox has no Git settings, thus no --repo is cloned. Run "sand new" again when the control plane answers.`);
          else if (networkReady) {
            for (const { spec, url } of clones) {
              progress(`cloning ${spec.repo}${spec.ref ? ` at ${spec.ref}` : ""}...`);
              // A fixed shell text, then each field as one argument (the same commands as the session API).
              let failed: string | null = null;
              for (const step of cloneSteps(url, spec)) {
                const result = await engine.exec(record.id, { argv: ["sh", "-c", CLONE_PRELUDE, "sh", ...step], cwd: "/tmp" });
                if (result.exitCode !== 0) {
                  failed = new TextDecoder().decode(result.stderr).trim().split("\n").at(-1) || `exit code ${result.exitCode}`;
                  break;
                }
              }
              if (failed) console.error(`sand: warning: the clone of ${spec.repo} failed: ${failed}`);
              else {
                clonedRepos.push({ repo: spec.repo, ...(spec.ref && !isCommitRef(spec.ref) ? { baseBranch: spec.ref } : {}) });
                if (!values.json) console.log(`cloned ${spec.repo}${spec.ref ? ` (${spec.ref})` : ""} to /workspace/${repoFolder(spec)}`);
              }
            }
            // The sandbox record gets the keys of the clones, after the --from remotes.
            if (clonedRepos.length > 0) {
              await control!.putSandbox(record.id, { repos: sandboxRepos(engine.get(record.id)) }).catch((error) => warn("the control plane did not get the repositories of the sandbox", error));
            }
          }
        }
        if (values.harness || Object.keys(mcpSelection).length > 0) {
          await writeMcp(engine.get(record.id), mcpGateways, { unattended: values.prompt !== undefined });
        }
        if (values.approval !== undefined && values.prompt === undefined) {
          const chat = await ensureChatSession(engine.get(record.id), control!);
          if (values.json) printJson({ session: chat.session, bridge: chat.bridge });
          else console.log(`${record.name}  chat  ${chat.session.harness}  ${chat.sessionId}  bridge ${chat.bridge}`);
          return 0;
        }
        if (values.prompt) {
          const current = engine.get(record.id);
          const { harness, session: useSession } = routeOf(current);
          if (useSession && control) {
            // E6: the session of a new sandbox with --prompt is `parent` (the caller of the CLI waits for the answer).
            const chat = await ensureChatSession(current, control, { route: "parent", existing: true });
            const queued = await queueSessionPrompt(current, control, chat, values.prompt);
            if (!values.json) {
              console.log(`${record.name}  running  ${record.id}`);
              console.log(`session ${queued.ref.sessionId} prompt ${queued.ref.promptId} queued.`);
              if (queued.alreadyRunning) console.log("A prompt is already running; this prompt is queued behind it.");
            }
            if (values.wait) {
              const outcome = await waitSessionPrompt(control, queued.ref, seconds(values.timeout, "--timeout"), values["through-input"], record.name);
              return outcome.lost || outcome.timedOut || ((outcome.answer.needsInput === true || (outcome.answer.requests?.length ?? 0) > 0) && !values["through-input"])
                ? showSessionWait(outcome, queued.ref, record.name)
                : showSessionResult(await sessionResult(current, queued.ref), queued.alreadyRunning, record.name);
            }
            if (values.json) printJson({ ...engine.get(record.id), sessionId: queued.ref.sessionId, promptId: queued.ref.promptId, status: queued.prompt.status, alreadyRunning: queued.alreadyRunning });
            else console.log(`Next: sand wait ${record.name}, then: sand result ${record.name}`);
            if (values["max-time"] !== undefined) {
              const note = "Note: --max-time is enforced only while sand wait is running.";
              if (values.json) console.error(note);
              else console.log(note);
            }
            return 0;
          }
          lastSessionPrompt(home, record.id);
          clearSessionPrompt(home, record.id);
          const state = await sendTurn(engine, record.id, harness, values.prompt, {
            model: values.model ?? (control && values.harness === "omp" ? chooseModel(readConfig(home), (await control.logins()).filter((l) => l.status === "ok" && l.kind !== "git").map((l) => l.provider)) : null),
            maxTime: values["max-time"],
          });
          if (values.json) printJson({ ...engine.get(record.id), turn: state.turn });
          else {
            console.log(`${record.name}  running  ${record.id}`);
            console.log(`turn ${state.turn} runs. Next: sand wait ${record.name}, then: sand result ${record.name}`);
          }
          return 0;
        }
        // A chat harness with a control plane: make the chat session now. Then the web list shows the sandbox as
        // its chat at once, not as a terminal row until the first "sand chat" or "sand send".
        let chatLine: string | null = null;
        if (control && values.harness && getHarness(values.harness).chat) {
          try {
            progress("starting the chat...");
            const chat = await ensureChatSession(engine.get(record.id), control);
            chatLine = `${record.name}  chat  ${chat.session.harness}  ${chat.sessionId}  bridge ${chat.bridge}`;
          } catch (error) {
            // The sandbox exists, thus no error stops "sand new" here.
            console.error(`sand: warning: the chat of the sandbox did not start ("sand chat ${record.name}" starts it): ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        show(engine.get(record.id));
        if (!values.json) {
          if (chatLine) console.log(chatLine);
          console.log(
            chatLine ? `Next: sand chat ${record.name}` : values.harness ? `Next: sand agent ${record.name}` : `Next: sand attach ${record.name}`,
          );
        }
        return 0;
      }
      case "mcp": {
        // Write the MCP settings again (the repository files, the profile entries and the gateways), and list them.
        const record = engine.get(need());
        let gateways: { base: string | null; relays: string[] } | undefined;
        if (control && record.gateway) {
          try {
            gateways = (await connectSandbox(engine, control, record, proxyOptions(record))).mcp;
          } catch (error) {
            if (!(error instanceof SandError)) throw error;
            console.error(`sand: warning: no connection to the control plane: ${error.message}. Gateway servers are not written.`);
          }
        }
        const result = await writeMcp(record, gateways, { quiet: values.json });
        if (!result) return 1;
        if (values.json) printJson({ servers: result.servers, skipped: result.skipped, warnings: result.warnings });
        else for (const line of describeServers(result)) console.log(line);
        return 0;
      }
      case "session": {
        if (name !== "mode" || positionals.length !== 4) {
          throw new SandError("invalid", 'use "sand session mode <name> auto|ask"');
        }
        const sandboxName = positionals[2]!;
        const requested = positionals[3];
        if (requested !== "auto" && requested !== "ask") throw new SandError("invalid", 'the session mode must be "auto" or "ask"');
        if (!control) throw new SandError("invalid", '"sand session mode" needs a control plane. Run: sand config control <address>');
        const record = engine.get(pick(sandboxName));
        const chat = (await control.sessions({ sandboxId: record.id, limit: 10 })).find((session) => session.mode === "chat" && session.status !== "archived");
        if (!chat) throw new SandError("not_found", `the sandbox "${sandboxName}" has no chat session`);
        await control.sessionApi().setApprovalMode(chat.id, requested);
        if (values.json) printJson({ sessionId: chat.id, approvalMode: requested, status: "pending" });
        else console.log(`Requested approval mode ${requested} for session ${chat.id}. A connected bridge applies it now; otherwise it applies when the bridge starts.`);
        return 0;
      }
      case "chat": {
        if (!control) throw new SandError("invalid", '"sand chat" needs a control plane. Run: sand config control <address>');
        return await openChat(engine.get(need()), control);
      }
      case "feeds": {
        // The catalog of the control plane, or the effective feed set of one sandbox (docs/package-feeds.md).
        if (!control) throw new SandError("invalid", '"sand feeds" needs a control plane. Run: sand config control <address>');
        if (!name) {
          const catalog = await control.feedCatalog();
          if (values.json) printJson(catalog);
          else if (catalog.length === 0) console.log("The control plane has no package feeds.");
          else {
            for (const entry of catalog) {
              const flags = [entry.public ? "public" : entry.credentials.join("+"), entry.default ? "default" : "", entry.configure ? "configure" : ""].filter(Boolean).join(", ");
              console.log(`${entry.name}  ${entry.kind}  ${entry.url}  (${flags})`);
            }
          }
          return 0;
        }
        const record = engine.get(need());
        const answer = await control.sandboxFeeds(record.id);
        if (values.json) {
          printJson(answer);
          return 0;
        }
        if (answer.feeds.length === 0) console.log(`"${record.name}" has no package feeds.`);
        for (const feed of answer.feeds) {
          const credential = feed.credential.owner === "public" ? "public" : `${feed.credential.owner}: ${feed.credential.source}`;
          console.log(`${feed.name}  ${feed.kind}  ${feed.url}  (${credential})`);
          for (const rule of feed.rules) console.log(`  route  ${rule.methods.join(",")} ${rule.host}${rule.path}`);
          if (feed.egressHosts.length > 0) console.log(`  egress ${feed.egressHosts.join(", ")}`);
        }
        for (const item of answer.leftOut) console.log(`not used: ${item.name} (${item.reason})`);
        if (answer.policy) console.log(`policy of the session: ${answer.policy.length ? answer.policy.join(", ") : "no feeds"}`);
        return 0;
      }
      case "identities": {
        if (!control) throw new SandError("invalid", '"sand identities" needs a control plane. Run: sand config control <address>');
        const identities = await control.identities();
        if (!values.json) console.error("sand: agent identities move to Agent Plane. A person will no longer bind an identity to a sandbox (docs/agent-host.md).");
        if (values.json) printJson(identities);
        else if (identities.length === 0) console.log("The control plane has no agent identity for you.");
        else {
          for (const identity of identities) {
            console.log(`${identity.name}  ${identity.local ? "local and cloud" : "cloud only"}  ${identity.clientId}`);
          }
        }
        return 0;
      }
      case "list": {
        // --name and --label (repeatable; all must match) select the sandboxes. Labels are opaque: sand only compares them.
        const filter = parseLabels(values.label ?? []);
        const records = engine.list().filter((record) => (values.name === undefined || record.name === values.name) && matchesLabels(record.spec.labels, filter));
        if (values.json) printJson(records);
        else printTable(records);
        return 0;
      }
      case "label": {
        // "sand label <sandbox> k=v ... k-": set and remove opaque labels. No change: show the labels.
        const record = engine.get(need());
        const change = parseLabelChange(positionals.slice(2));
        let next = ownLabels(record.spec.labels);
        if (Object.keys(change).length > 0) {
          next = patchLabels(next, change);
          // The control plane has the record of a cloud sandbox and of a registered local sandbox.
          if (control) {
            try {
              next = ownLabels(await control.patchSandboxLabels(record.id, change));
            } catch (error) {
              if (!(error instanceof SandError)) throw error;
              if (record.spec.backend === "azure" || error.code !== "not_found") throw error;
            }
          }
          engine.setLabels(record.id, next);
        }
        if (values.json) printJson({ sandboxId: record.id, name: record.name, labels: next });
        else if (Object.keys(next).length === 0) console.log(`"${record.name}" (${shortId(record.id)}) has no labels.`);
        else for (const [key, value] of Object.entries(next)) console.log(`${key}=${value}`);
        return 0;
      }
      case "show": {
        // A cloud sandbox: the Docker host (and its disk image) is on the control plane (src/cli/show.ts).
        const record = engine.get(need());
        let cloud: CloudSandbox | undefined;
        if (control && isCloudRecord(record)) {
          try {
            cloud = await control.getSandbox(record.id);
          } catch (error) {
            console.error(`sand: warning: the control plane did not give the Docker host of "${record.name}": ${(error as Error).message}`);
          }
        }
        printJson(showView(record, cloud));
        return 0;
      }
      case "exec": {
        const result = await engine.exec(need(), { argv: rest });
        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);
        return result.exitCode;
      }
      case "attach": {
        if (values.link) {
          return await linkTerminal(engine.get(need()), rest.length > 0 ? rest : ["bash", "-l"], terminalEnv);
        }
        const local = await engine.attach(need(), { argv: rest, env: terminalEnv });
        catalog.close();
        return runLocal(local);
      }
      case "agent": {
        const record = engine.get(need());
        const harnessName = values.harness ?? record.spec.harness;
        if (!harnessName) {
          throw new SandError(
            "invalid",
            `the sandbox "${record.name}" has no harness; use --harness <${harnessNames().join("|")}>`,
          );
        }
        const harness = getHarness(harnessName);
        if (values.model) parseModel(values.model);
        // A harness with a chat adapter: the agent is the chat session that the control plane tracks
        // (docs/ui-plan.md, phase 3c, step 6). `sand agent` is then the same as `sand chat`.
        if (harness.chat && control) return await openChat(record, control);
        if (harness.chat) console.error(`sand: warning: with no control plane, sand agent opens the terminal UI of ${harness.name}. No control plane tracks this agent.`);
        // The control plane has the provider logins. The sandbox gets a
        // sandbox token and the address of the model gateway.
        let providers: string[] | null = null;
        if (control) {
          try {
            const link = await connectSandbox(engine, control, record, { ...proxyOptions(record), fresh: values["new-token"] });
            if (link.gitUserError) console.error(`sand: warning: ${link.gitUserError}`);
            providers = link.providers;
            engine.setGateway(record.id, control.url);
            if (link.identity) await azureLogin(record);
            await writeMcp(record, link.mcp);
            if (values["new-token"] && !link.credentialsOutside) {
              console.error(`sand: warning: "${record.name}" holds its sandbox token, thus --new-token has no effect`);
            }
          } catch (error) {
            if (!(error instanceof SandError)) throw error;
            if (record.gateway) {
              console.error(
                `sand: warning: no connection to the control plane: ${error.message}. ` +
                  "The sandbox keeps the settings that it has.",
              );
            } else noAccess(record.name, error.message, true);
          }
        } else if (!record.gateway) noAccess(record.name, "no control plane is in config.json", false);
        // The model applies only when this command starts the session.
        let model: string | null = values.model ?? null;
        let argv = sessionCommand(harness);
        if (harness.name === "omp") argv = [...argv, "--approval-mode", approvalMode === "auto" ? "yolo" : "always-ask"];
        if (harness.name === "claude") argv = [...argv, "--permission-mode", claudePermissionModeForApproval(approvalMode)];
        const env: Record<string, string> = { ...terminalEnv };
        if (harness.name === "omp") {
          if (providers) model ??= chooseModel(readConfig(home), providers);
          await engine.exec(record.id, { argv: ["sh", "-c", OMP_SETUP_DONE], cwd: "/tmp" });
        } else if (harness.name === "claude" && providers) {
          argv = [...CLAUDE_ENV_PREFIX, ...argv];
          if (model) {
            // Claude Code also makes small requests in the background. They must go to a model that the gateway knows.
            env.ANTHROPIC_SMALL_FAST_MODEL = model;
            env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
          }
        } else if (model) {
          throw new SandError("invalid", `--model for the harness "${harness.name}" needs the control plane`);
        }
        argv = [...argv, ...(model ? ["--model", model] : [])];
        // The web app opens the same session. It gets the variables as a part of the command.
        const more = Object.entries(env).filter(([key]) => !(key in terminalEnv));
        await register(record, more.length > 0 ? ["env", ...more.map(([key, value]) => `${key}=${value}`), ...argv] : argv);
        let exitCode: number;
        if (values.link) {
          exitCode = await linkTerminal(record, argv, env);
        } else {
          const local = await engine.attach(record.id, { argv, env });
          catalog.close();
          exitCode = await runLocal(local);
        }
        // The session clears the screen at its start. Write the hints after it.
        console.error(`\nDisconnected from "${record.name}". Continue: sand agent ${record.name}`);
        console.error(`Detach: press Ctrl-\\ in the session, or run "sand detach ${record.name}".`);
        if (providers?.length === 0) {
          console.error('The control plane has no login of you. Run: sand login <provider>');
        } else if (!providers) {
          console.error(harness.loginHint);
        }
        return exitCode;
      }
      case "detach": {
        // The clients have a terminal. The process that owns the session has none.
        const script =
          "n=0; for p in $(ps -eo pid=,tty=,comm= | awk '($3==\"sand-session\" || $3==\"dtach\") && $2!=\"?\" {print $1}'); " +
          "do kill \"$p\" && n=$((n+1)); done; echo $n";
        const result = await engine.exec(need(), { argv: ["sh", "-c", script] });
        const count = new TextDecoder().decode(result.stdout).trim();
        console.log(`disconnected ${count} terminal(s) from "${name}". The agent continues.`);
        return result.exitCode;
      }
      case "pull": {
        const record = await running(engine.get(need()), "pull");
        const results = await pullWorkspaces(engine, record.id, {
          repo: positionals[2],
          into: values.into,
          files: await bundleFiles(record),
        });
        if (values.json) printJson(results);
        else {
          for (const result of results) {
            if (results.length > 1) console.log(`\n${result.dir}:`);
            console.log(`${result.ref} -> ${result.commit.slice(0, 12)} in ${result.hostPath}`);
            console.log(`${result.ahead} commit(s) ahead of the local HEAD.`);
            if (result.hasUncommittedWork) {
              console.log("The last commit holds the work that the sandbox did not commit.");
            }
            console.log(`See:   git diff HEAD ${result.ref}`);
            console.log(`Merge: git merge ${result.ref}`);
          }
        }
        return 0;
      }
      case "cp": {
        if (!copy) throw new SandError("invalid", '"sand cp" needs a source and a destination');
        const record = await running(engine.get(pick(copy.sandbox)), "cp");
        const stream = egressOpen(record) ? await streamFiles(record) : null;
        // sand-link can come before the DNS record of a new sandbox: then the file API copies (no byte went).
        // With no sand-link on this computer, the file API of the backend copies.
        const files = !stream
          ? fileApiCopy(engine, record.id)
          : withFileApiFallback(stream, () => fileApiCopy(engine, record.id), (error) => {
            if (!values.json) console.error(`sand: ${error.message}; the copy goes through the file API of the backend`);
          });
        const result = copy.direction === "put" ? await files.put(copy.local, copy.remote) : await files.get(copy.remote, copy.local);
        if (values.json) printJson(result);
        else {
          const what = result.kind === "dir" ? "the folder" : "the file";
          console.log(`copied ${what} to ${copy.direction === "put" ? `${record.name}:` : ""}${result.path} (${result.bytes} bytes)`);
        }
        if (result.skipped > 0) console.error(`sand: warning: ${result.skipped} link(s) or special file(s) were not copied`);
        return 0;
      }
      case "code": {
        const record = await running(engine.get(need()), "code");
        if (!(await deviceEndpoint(home))) {
          throw new SandError("unsupported", "this computer does not have the connection program (sand-link); build it from the folder link/");
        }
        if (!(await startLink(record))) {
          throw new SandError("unsupported", `the image of "${record.name}" has no connection program (sand-link); build the image again`);
        }
        const publicKey = await ensureClientKey(home);
        const hostKey = await prepareSandboxSsh(engine, record.id, publicKey);
        if (rememberHostKey(home, record.id, hostKey) === "changed") {
          console.error(`sand: warning: the SSH host key of "${record.name}" changed. sand wrote the new key, which it got through the backend.`);
        }
        const config = writeHostConfig(home, {
          name: record.name,
          sandboxId: record.id,
          proxy: [...sandCommand(isBuilt(), process.execPath, process.argv[1]), "ssh-proxy", record.id, "--sand-home", home],
        });
        const host = sshHost(record.name);
        const folder = positionals[2] ?? (record.workspaces.length === 1 ? record.workspaces[0]!.dir : WORKSPACE_DIR);
        if (values.json) printJson({ host, config, folder });
        else {
          console.log(`The SSH host "${host}" is in ${config}`);
          console.log("VS Code must read that file. Do one of these one time (sand does not change ~/.ssh):");
          console.log(`  - Add this line at the top of ~/.ssh/config:  Include "${config.split("\\").join("/")}"`);
          console.log(`  - Or set the VS Code setting "remote.SSH.configFile" to ${config}`);
          console.log(`Test the connection: ssh -F "${config}" ${host} true`);
        }
        if (values["no-open"]) return 0;
        const code = Bun.which("code");
        const open = ["--remote", `ssh-remote+${host}`, folder];
        if (!code) {
          console.log(`VS Code ("code") is not on the PATH. Run: code ${open.join(" ")}`);
          return 0;
        }
        if (!values.json) console.log(`Opening ${folder} on ${host} in VS Code...`);
        const child = Bun.spawn([code, ...open], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
        return await child.exited;
      }
      case "ssh-proxy": {
        // The ProxyCommand of "sand code". The standard output is the SSH connection: write nothing else to it.
        const record = engine.get(need());
        if (record.state !== "running") {
          throw new SandError(
            "bad_state",
            `"${record.name}" is ${record.state}; the SSH connection needs a sandbox that runs. Run "sand start ${record.name}"`,
          );
        }
        if (!(await deviceEndpoint(home))) throw new SandError("unsupported", "this computer does not have the connection program (sand-link)");
        const endpoint = await startLink(record);
        if (!endpoint) throw new SandError("unsupported", `the image of "${record.name}" has no connection program (sand-link)`);
        // The cloud provider stops a sandbox that gets no request, and it does not count the data of a connection.
        const alive =
          record.spec.backend === "azure"
            ? setInterval(() => void engine.exec(record.id, { argv: ["true"] }).catch(() => {}), 4 * 60 * 1000)
            : null;
        try {
          const child = Bun.spawn([linkProgram(), "ssh", "--key", deviceKeyPath(home), endpoint], {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          });
          return await child.exited;
        } finally {
          if (alive) clearInterval(alive);
        }
      }
      case "stop":
      case "start":
      case "suspend": {
        let record = await engine[command](need());
        // A start of a retired cloud sandbox makes new compute on the current image: keep its recipe.
        if (command === "start" && record.placement?.backend === "azure") record = await engine.refreshImageVersion(record.id);
        await register(record);
        // The proxy can be new (a repair): then it gets its rules again. Else the rules stay.
        if (command === "start" && control && record.spec.credentials === "outside" && record.placement?.backend === "docker") {
          await linkGateway(record);
        }
        if (command === "start") await restartBridges(record);
        show(record);
        return 0;
      }
      case "retire": {
        const record = engine.get(need());
        if (!control || record.placement?.backend !== "azure") {
          throw new SandError("unsupported", '"sand retire" is for a cloud sandbox of the control plane');
        }
        if (!values.json) console.error(`Saving the session of "${record.name}" (the retirement waits for the turn to end)...`);
        const retired = await control.retireSandbox(record.id, { interrupt: values.interrupt });
        const stopped = engine.retired(record.id);
        if (values.json) {
          console.log(JSON.stringify({ sandbox: stopped, ...retired }));
        } else {
          console.log(`Saved at ${retired.checkpoint?.at}. The compute of "${record.name}" is removed.`);
          console.log(`The next prompt, or "sand start ${record.name}", makes new compute and restores the session.`);
        }
        return 0;
      }
      case "roll": {
        const record = engine.get(need());
        if (!control || record.placement?.backend !== "azure") {
          throw new SandError("unsupported", '"sand roll" is for a cloud sandbox of the control plane');
        }
        if (values.hold && values.allow) throw new SandError("invalid", '"sand roll" takes --hold or --allow, not both');
        if (values.hold || values.allow) {
          await control.holdRoll(record.id, values.hold);
          if (values.json) console.log(JSON.stringify({ name: record.name, hold: values.hold }));
          else if (values.hold) console.log(`The control plane does not move "${record.name}" to a new image by itself. "sand roll ${record.name} --allow" stops this.`);
          else console.log(`The control plane moves "${record.name}" to a new image when no turn runs.`);
          return 0;
        }
        if (!values.json) console.error(`Saving the session of "${record.name}" (the move waits for the turn to end)...`);
        const rolled = await control.rollSandbox(record.id, { interrupt: values.interrupt });
        // "sand list" shows the new recipe, not the old one.
        if (Number.isInteger(rolled.image) && rolled.image > 0) await engine.refreshImageVersion(record.id, rolled.image);
        if (values.json) console.log(JSON.stringify({ name: record.name, ...rolled }));
        else console.log(`"${record.name}" runs on image recipe ${rolled.image}. The session continues from ${rolled.checkpoint?.at ?? "its last checkpoint"}.`);
        return 0;
      }
      case "keep": {
        const record = engine.get(need());
        if (!control || record.placement?.backend !== "azure") {
          throw new SandError("unsupported", '"sand keep" is for a cloud sandbox of the control plane');
        }
        await control.keepSandbox(record.id, !values.off);
        if (values.json) console.log(JSON.stringify({ name: record.name, keep: !values.off }));
        else if (values.off) console.log(`The control plane retires "${record.name}" again when it has no use for some time.`);
        else console.log(`The control plane does not retire "${record.name}" when it has no use. "sand keep ${record.name} --off" stops this.`);
        return 0;
      }
      case "move": {
        const record = engine.get(need());
        const modes = [values.to !== undefined, values.rollback, values.discard, values.abort].filter(Boolean);
        if (modes.length !== 1) {
          throw new SandError("invalid", '"sand move" needs one of: --to <backend>, --rollback, --discard, --abort');
        }
        if (values.abort) {
          const aborted = await engine.abortMove(record.id);
          await register(aborted);
          // The session continues in the source: release its queue, and start its bridge again.
          if (control) {
            await control.releaseSandbox(aborted.id, { abort: true }).catch((error) => warn("the control plane did not release the session", error));
            if (aborted.state === "running") await restartBridges(aborted);
          }
          show(aborted);
          if (!values.json) console.log("The sandbox is on its source backend. No data of the source changed.");
          return 0;
        }
        if (values.discard) {
          const copy = record.previous;
          show(await engine.discardRollback(record.id));
          if (!values.json && copy) console.log(`Removed the rollback copy on the "${copy.placement.backend}" backend.`);
          return 0;
        }
        if (values.rollback) {
          const moved = await engine.rollback(record.id);
          await dropRules(record.placement);
          await register(moved);
          // The files of a sandbox with the credentials outside point at the proxy. Each side needs its own addresses.
          if (control && (moved.spec.credentials === "outside" || record.spec.credentials === "outside")) await linkGateway(moved);
          show(moved);
          if (!values.json) {
            console.log(`The sandbox runs on the "${moved.spec.backend}" backend again, with the data from before the move.`);
            console.log(`The placement on the "${record.spec.backend}" backend is the rollback copy now.`);
            if (moved.spec.harness) console.log(`Next: sand agent ${moved.name}`);
          }
          return 0;
        }
        const backend = values.to as BackendKind;
        if (!BACKEND_KINDS.includes(backend)) {
          throw new SandError("invalid", `unknown backend "${backend}"`);
        }
        // A server at an address of this computer does not exist for the sandbox on a different backend.
        if (record.state === "running" && backend !== record.spec.backend) {
          for (const server of await localMcpServers(engine, record.id)) {
            console.error(
              `sand: warning: the MCP server "${server.name}" (${server.file}) uses "${server.target}". ` +
                `It does not exist on the "${backend}" backend.`,
            );
          }
        }
        // The move is a restore (docs/session-state.md, section 5): the control plane keeps the work of the session.
        if (!control) {
          throw new SandError("invalid", '"sand move" needs a control plane: the control plane keeps the work of the session, and the new sandbox restores it');
        }
        if (backend === record.spec.backend) throw new SandError("invalid", `the sandbox "${record.name}" is on the "${backend}" backend already`);
        // A move to docker from the cloud of the control plane keeps the credentials outside the sandbox.
        const credentials =
          backend === "docker" && (record.spec.credentials === "outside" || record.spec.backend === "azure") ? "outside" : undefined;
        if (credentials === "outside") needHttpsControl(control.url);
        if (!values.json) console.error(`Saving the session of "${record.name}" (the move waits for the turn to end)...`);
        const released = await control.releaseSandbox(record.id, { interrupt: values.interrupt });
        const resume = async () => {
          await control.releaseSandbox(record.id, { abort: true }).catch((error) => warn("the control plane did not release the session", error));
          if (engine.get(record.id).state === "running") await restartBridges(engine.get(record.id));
        };
        if (!released.checkpoint) {
          await resume();
          throw new SandError(
            "bad_state",
            released.sessionId
              ? `the session of "${record.name}" has no checkpoint, thus the move would lose the workspace; send a prompt and try again`
              : `the sandbox "${record.name}" has no chat session with a checkpoint, thus the move would lose the workspace`,
          );
        }
        if (!values.json) console.error(`Saved at ${released.checkpoint.at}. Moving "${record.name}" from "${record.spec.backend}" to "${backend}"...`);
        let moved: SandboxRecord;
        try {
          await currentBaseImage(backend, values.image);
          moved = await engine.move(record.id, { backend, image: values.image ?? defaultImage(backend), credentials, minImageVersion: RESTORE_IMAGE_VERSION });
        } catch (error) {
          await resume();
          throw error;
        }
        await dropRules(record.placement);
        await register(moved);
        // The new placement is empty: it gets the token and the address of the control plane, then the bridge restores.
        await linkGateway(moved);
        await restartBridges(moved);
        show(moved);
        if (!values.json) {
          console.log(`The bridge in the new sandbox restores the session from the checkpoint of ${released.checkpoint.at}.`);
          console.log(
            `The placement on the "${record.spec.backend}" backend is stopped. ` +
              `It is the rollback copy until ${moved.previous?.expiresAt}.`,
          );
          console.log(`Go back: sand move ${moved.name} --rollback`);
          if (moved.spec.harness) console.log(`Next: sand agent ${moved.name}`);
        }
        return 0;
      }
      case "delete": {
        const record = engine.get(need());
        await engine.delete(record.id);
        // The sandbox token must not work after the delete.
        if (control) {
          try {
            await control.revokeSandbox(record.id);
          } catch (error) {
            if (!(error instanceof SandError)) throw error;
            console.error(
              `sand: warning: the control plane did not revoke the tokens of the sandbox ${record.id}: ${error.message}`,
            );
          }
        }
        if (!values.json) console.log(`deleted ${name}`);
        return 0;
      }
      case "events": {
        const events = engine.events(need());
        if (values.json) printJson(events);
        else for (const event of events) console.log(`${event.time}  ${event.type}`);
        return 0;
      }
      case "reconcile": {
        const changed = await engine.reconcile();
        if (values.json) printJson(changed);
        else for (const record of changed) show(record);
        return 0;
      }
      default:
        console.error(`sand: unknown command "${command}"\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof SandError) {
      console.error(`sand: ${error.code}: ${error.message}`);
      if (/unable to find image|pull access denied/i.test(error.message)) {
        console.error(`Run "sand image build" to make the base image.`);
      }
      return error.code === "invalid" ? 2 : 1;
    }
    throw error;
  } finally {
    catalog.close();
  }
}

async function runLocal(local: LocalCommand): Promise<number> {
  if (local.run) return local.run();
  const child = Bun.spawn(local.argv, {
    env: { ...process.env, ...local.env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return child.exited;
}

/** One line of a secret: standard input when it is not a terminal, else a prompt that does not show the text. */
async function readSecretLine(prompt: string): Promise<string> {
  if (process.stdin.isTTY !== true) return (await new Response(Bun.stdin.stream()).text()).split("\n")[0] ?? "";
  process.stdout.write(prompt);
  const { Writable } = await import("node:stream");
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    return await new Promise<string>((resolve) => reader.question("", resolve));
  } finally {
    reader.close();
    process.stdout.write("\n");
  }
}

function parseEnv(pairs: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index <= 0) throw new SandError("invalid", `--env needs KEY=VALUE, not "${pair}"`);
    env[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return env;
}

/**
 * "--cpus <n>", "--memory <MiB>", "--disk <GiB>" of "sand new": the size of the sandbox (spec.limits). Only the given
 * options; the backend has the defaults and the rules (an Azure sandbox: CPU in steps of 0.25, at most 2 GiB of memory
 * and 20 GiB of disk for each core).
 */
export function parseLimits(values: { cpus?: string; memory?: string; disk?: string }): ResourceLimits {
  const limits: ResourceLimits = {};
  const number = (text: string, option: string, whole: boolean): number => {
    const value = Number(text);
    if (text.trim() === "" || !Number.isFinite(value) || value <= 0 || (whole && !Number.isInteger(value))) {
      throw new SandError("invalid", `${option} needs ${whole ? "a whole number" : "a number"} more than 0, not "${text}"`);
    }
    return value;
  };
  if (values.cpus !== undefined) limits.cpus = number(values.cpus, "--cpus", false);
  if (values.memory !== undefined) limits.memoryMb = number(values.memory, "--memory (MiB)", true);
  if (values.disk !== undefined) limits.diskGb = number(values.disk, "--disk (GiB)", true);
  return limits;
}

/**
 * "--egress open|deny|allow-list" and "--allow-host <host>" of "sand new": the egress of the sandbox (spec.egress, the
 * shape of the API and of the web). A host is a name ("api.example.com") or "*.<domain>". No --egress: undefined (the
 * default of the backend, or the egress of the --fresh source).
 */
export function parseEgressOptions(mode: string | undefined, hosts: string[] | undefined): EgressPolicy | undefined {
  const allowHosts = hosts ?? [];
  if (mode === undefined) {
    if (allowHosts.length > 0) throw new SandError("invalid", "--allow-host needs --egress allow-list");
    return undefined;
  }
  if (mode !== "open" && mode !== "deny" && mode !== "allow-list") {
    throw new SandError("invalid", `--egress must be "open", "deny" or "allow-list", not "${mode}"`);
  }
  if (mode !== "allow-list" && allowHosts.length > 0) throw new SandError("invalid", "--allow-host needs --egress allow-list");
  // An allow list with no host is valid: the hosts of the MCP "url" entries join it (the control plane adds them).
  const normal = allowHosts.map((host) => {
    const name = host.trim().toLowerCase().replace(/\.$/, "");
    const bare = name.startsWith("*.") ? name.slice(2) : name;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(bare)) {
      throw new SandError("invalid", `--allow-host needs a host name or "*.<domain>" (no scheme, port or path), not "${host}"`);
    }
    return name;
  });
  return { mode, allowHosts: [...new Set(normal)] };
}

/** The labels without the "sand." labels of sand. */
function ownLabels(labels: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(labels ?? {}).filter(([key]) => !key.startsWith(RESERVED_LABEL_PREFIX)));
}

/** "--label k=v" options: the rules of sandbox labels (a caller sets no "sand." key). */
export function parseLabels(pairs: string[]): Record<string, string> {
  if (pairs.length === 0) return {};
  try {
    return callerLabels(parseLabelFilter(pairs), "--label");
  } catch (error) {
    throw new SandError("invalid", error instanceof Error ? error.message : String(error));
  }
}

/** The arguments of "sand label": "k=v" sets a label, "k-" removes it. */
export function parseLabelChange(args: string[]): Record<string, string | null> {
  const change: Record<string, string | null> = {};
  for (const arg of args) {
    if (arg.endsWith("-") && !arg.includes("=")) change[arg.slice(0, -1)] = null;
    else if (arg.indexOf("=") > 0) change[arg.slice(0, arg.indexOf("="))] = arg.slice(arg.indexOf("=") + 1);
    else throw new SandError("invalid", `"${arg}" must be key=value (set a label) or key- (remove it)`);
  }
  try {
    patchLabels({}, change);
  } catch (error) {
    throw new SandError("invalid", error instanceof Error ? error.message : String(error));
  }
  return change;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/** Tell the engineer that an agent in this sandbox cannot get to a model or to a Git host. */
function noAccess(name: string, reason: string, configured: boolean): void {
  console.error(`sand: warning: the sandbox "${name}" has no model access and no Git access: ${reason}.`);
  console.error(
    configured
      ? `       Run "sand signin". Then run "sand agent ${name}".`
      : `       Add "control" to config.json and run "sand signin". Then run "sand agent ${name}".`,
  );
}

function printTable(records: SandboxRecord[]): void {
  if (records.length === 0) {
    console.log("No sandboxes.");
    return;
  }
  const rows = [
    ["NAME", "STATE", "BACKEND", "IMAGE", "CREDENTIALS", "ROLLBACK", "HARNESS", "WORKSPACE", "ID", "LABELS"],
    ...records.map((r) => [
      r.name,
      r.state,
      r.spec.backend,
      r.imageVersion === null ? "-" : r.imageVersion < IMAGE_VERSION ? `${r.imageVersion} (old)` : String(r.imageVersion),
      r.gateway ? "gateway" : "none",
      r.previous?.placement.backend ?? "-",
      r.spec.harness ?? "-",
      r.workspaces.map((w) => w.hostPath).join(", ") || "-",
      r.id,
      Object.entries(ownLabels(r.spec.labels)).map(([key, value]) => `${key}=${value}`).join(",") || "-",
    ]),
  ];
  printRows(rows);
}

/** True: bun runs the CLI from a Git checkout. False: the CLI is one built program. */
function fromSource(): boolean {
  return existsSync(join(IMAGE_CONTEXT, ".git")) && existsSync(join(IMAGE_CONTEXT, "package.json"));
}

function showInstall(home: string, result: InstallResult, first: string): void {
  console.log(first);
  if (result.previous) console.log(`The version before it is sand ${result.previous}. To go back: sand update --rollback`);
  if (result.loaderMade) console.log(`The command is ${result.loader}`);
  if (!result.onPath) console.log(pathHint(home));
}

/**
 * Get the `sand` that the control plane has. A built program downloads it from
 * the control plane (see src/client/release.ts). A CLI from a Git checkout gets
 * the newest commit of its branch.
 */
async function update(
  home: string,
  settings: SandConfig["control"],
  service: ServiceVersion | Error | null,
  values: { check?: boolean; rollback?: boolean; json?: boolean },
): Promise<number> {
  if (values.check) {
    if (!service || service instanceof Error) {
      console.error(`sand: backend: ${service ? service.message : "no control plane is in config.json"}`);
      return 1;
    }
    const different = compareVersions(service.version, VERSION) !== 0;
    if (values.json) printJson({ version: VERSION, controlPlane: service.version, update: different });
    else if (different) console.log(`This is sand ${VERSION}. The control plane has sand ${service.version}. Run "sand update".`);
    else console.log(`sand ${VERSION} is the version of the control plane.`);
    // 10: a different version exists. A script can use the exit code.
    return different ? 10 : 0;
  }
  if (values.rollback) {
    const pointer = rollbackProgram(home);
    if (values.json) printJson(pointer);
    else console.log(`sand ${pointer.current} is the current version again. The version ${pointer.previous} stays on this computer.`);
    return 0;
  }
  if (isBuilt() || process.env.SAND_UPDATE_FROM_CONTROL) {
    if (!settings?.url || !settings.clientId) {
      throw new SandError("invalid", 'an update comes from the control plane. Add "control" to config.json first.');
    }
    noUpdateNote();
    const target = currentTarget();
    if (!target) throw new SandError("unsupported", `there is no sand program for ${process.platform}-${process.arch}`);
    const result = await updateProgram({
      home,
      source: new ControlClient({ url: settings.url, clientId: settings.clientId, tenantId: settings.tenantId, scope: settings.scope }),
      target,
      execPath: isBuilt() ? process.execPath : null,
      log: (line) => console.error(line),
    });
    if (values.json) printJson(result);
    else showInstall(home, result, result.changed ? `sand ${result.version} is now the current version.` : `sand ${result.version} is the current version. There is no update.`);
    return 0;
  }
  console.log(`sand ${VERSION}, from the Git checkout ${IMAGE_CONTEXT}`);
  await fastForward(IMAGE_CONTEXT, VERSION, (argv) => runLocal({ argv }));
  const install = ["bun", "install", "--cwd", IMAGE_CONTEXT, "--frozen-lockfile"];
  const installed = await runLocal({ argv: install });
  if (installed !== 0) {
    console.error(`sand: backend: "${install.join(" ")}" failed with the exit code ${installed}`);
    return 1;
  }
  const manifest = JSON.parse(readFileSync(join(IMAGE_CONTEXT, "package.json"), "utf8")) as { version: string };
  console.log(`sand is now ${manifest.version}.`);
  if (service && !(service instanceof Error) && compareVersions(service.version, manifest.version) > 0) {
    console.log(`The control plane is sand ${service.version}. The branch of this checkout does not have that version.`);
  }
  return 0;
}

function printRows(rows: string[][]): void {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  for (const row of rows) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd());
  }
}

// In a built program this file is always the entry. Bun 1.4.5 gives import.meta.main = false in a Windows program
// that Bun.build({ compile }) makes (scripts/build-release.ts), and the program then did nothing and ended with 0.
if (import.meta.main || isBuilt()) {
  process.exit(await runCli(process.argv.slice(2)));
}

/**
 * Run the program of the current version (the command on the PATH is the loader, see src/client/release.ts), or this
 * program. A failure that reaches the top prints one line; the stack trace shows only with SAND_DEBUG=1.
 */
async function runCli(argv: string[]): Promise<number> {
  try {
    const current = isBuilt() ? loaderTarget(process.env.SAND_HOME ?? join(homedir(), ".sand"), process.execPath, process.env) : null;
    if (current) return await runProgram(current, argv);
    return await main(argv);
  } catch (error) {
    const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
    if (error instanceof ApiError) console.error(`sand: ${error.code}: ${text}`);
    else console.error(`sand: error: ${text}`);
    if (process.env.SAND_DEBUG === "1" && error instanceof Error && error.stack) console.error(error.stack);
    return 1;
  }
}

/** A duration: plain seconds, or a number with ms, s, m, h, or d. Returns milliseconds. */
function durationMilliseconds(text: string, option: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(text.trim());
  if (!match) throw new SandError("invalid", `${option} must be a duration such as "90" or "10m"`);
  const units = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
  const unit = (match[2] ?? "s").toLowerCase() as keyof typeof units;
  const milliseconds = Number(match[1]) * units[unit];
  if (!Number.isFinite(milliseconds)) throw new SandError("invalid", `${option} is too large`);
  return milliseconds;
}

interface CopyArguments {
  sandbox: string;
  direction: "put" | "get";
  /** The path on this computer (absolute). */
  local: string;
  /** The absolute path in the sandbox. */
  remote: string;
}

/**
 * The arguments of "sand cp": one path is "<sandbox>:<path>", the other is a local path.
 * "C:\\x" and "C:/x" on Windows are local paths (a drive letter), not a sandbox "C".
 */
export function parseCopy(args: string[], platform: string = process.platform): CopyArguments {
  if (args.length !== 2) throw new SandError("invalid", '"sand cp" needs two paths: sand cp <path> <name>:<path>, or sand cp <name>:<path> <path>');
  const remoteOf = (text: string): { sandbox: string; path: string } | null => {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.*)$/.exec(text);
    if (!match) return null;
    if (platform === "win32" && match[1]!.length === 1 && /^[\\/]/.test(match[2]!)) return null;
    return { sandbox: match[1]!, path: match[2]! };
  };
  const [first, second] = [remoteOf(args[0]!), remoteOf(args[1]!)];
  if ((first && second) || (!first && !second)) {
    throw new SandError("invalid", '"sand cp" needs one path in the sandbox ("<name>:<path>") and one path on this computer');
  }
  const remote = (first ?? second)!;
  const path = remote.path === "" ? WORKSPACE_DIR : remote.path.startsWith("/") ? remote.path : `${WORKSPACE_DIR}/${remote.path}`;
  const local = resolve(first ? args[1]! : args[0]!);
  return { sandbox: remote.sandbox, direction: first ? "get" : "put", local, remote: path };
}

/** A sandbox name from a folder: its base name, as a-z, 0-9 and "-" (NAME_PATTERN). Throws when no name is possible. */
export function nameFromFolder(folder: string | undefined): string {
  if (!folder) throw new SandError("invalid", "--new needs a sandbox name, or --from <path> to take the name of the folder");
  const base = basename(resolve(folder))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+/g, "-")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(base)) throw new SandError("invalid", `no sandbox name from the folder "${folder}"; give a name`);
  return base;
}

/** Ask a yes or no question on the terminal. An empty answer is yes. */
async function confirm(question: string): Promise<boolean> {
  process.stdout.write(question);
  const input = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of input) return !/^\s*n/i.test(line);
    return false;
  } finally {
    input.close();
  }
}
/** Parse the stable CLI answer forms; the control plane validates values against the open request. */
export function parseRequestAnswer(request: AgentRequest, args: string[], json?: unknown): RequestDecision {
  const invalid = (message: string): never => { throw new SandError("invalid", message); };
  if (json !== undefined) {
    if (args.length > 0) invalid("use positional answers or --json, not both");
    let candidate = json;
    if (json && typeof json === "object" && !Array.isArray(json) && !("type" in json) && "fields" in json) {
      candidate = { type: "answer", values: [], fields: json.fields };
    }
    const parsed = RequestDecisionSchema.safeParse(candidate);
    if (!parsed.success) invalid("--json must contain a RequestDecision or {\"fields\": {...}}");
    return parsed.data as RequestDecision;
  }

  if (request.kind === "permission" || request.kind === "plan") {
    if (args.length !== 1) invalid("approval answers are allow, allow-session, or deny");
    if (args[0] === "allow") return { type: "allow_once" };
    if (args[0] === "allow-session") return { type: "allow_session" };
    if (args[0] === "deny") return { type: "deny" };
    return invalid("approval answers are allow, allow-session, or deny");
  }

  if (request.form) {
    const fields: Record<string, string | string[]> = {};
    for (const arg of args) {
      const equals = arg.indexOf("=");
      if (equals < 1) invalid("form answers must be key=value pairs");
      const key = arg.slice(0, equals);
      const field = request.form.fields.find((entry) => entry.name === key);
      if (!field) throw new SandError("invalid", `unknown form field "${key}"`);
      const value = arg.slice(equals + 1);
      const previous = fields[key];
      if (previous !== undefined && !field.multi) invalid(`field "${key}" accepts one value`);
      fields[key] = previous === undefined ? value : [...(Array.isArray(previous) ? previous : [previous]), value];
    }
    return { type: "answer", values: [], fields };
  }

  const questions = request.questions ?? [];
  const count = questions.length || 1;
  if (count === 1 && args.length === 1) return { type: "answer", values: [[args[0]!]] };
  if (args.length === 0) invalid("give an answer value or key=value pairs");
  const values = Array.from({ length: count }, () => [] as string[]);
  for (const arg of args) {
    const equals = arg.indexOf("=");
    if (equals < 1) invalid("answers to several questions must be key=value pairs");
    const key = arg.slice(0, equals);
    const index = questions.findIndex((question, at) => question.id === key || String(at + 1) === key);
    const questionIndex = questions.length === 0 && key === "1" ? 0 : index;
    if (questionIndex < 0) invalid(`unknown question ID or number "${key}"`);
    const question = questions[questionIndex];
    if (values[questionIndex]!.length > 0 && question?.multiSelect !== true) invalid(`question ${questionIndex + 1} accepts one value`);
    values[questionIndex]!.push(arg.slice(equals + 1));
  }
  return { type: "answer", values };
}

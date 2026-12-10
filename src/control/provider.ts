/**
 * A provider adapter knows the login flow and the refresh of one model
 * provider (for example GitHub Copilot). It knows nothing about users,
 * storage or sandboxes (requirement HN-8).
 *
 * The shape of a login is private to its adapter. The service keeps it
 * sealed and gives it back to the adapter.
 */

/** What the engineer must do to complete a login. */
export interface LoginPrompt {
  /** The page that the engineer opens. */
  url: string;
  /** The code that the engineer types on that page, if the flow has one. */
  code?: string;
  /** True if the engineer must give a value back (for example a pasted code). */
  needsInput: boolean;
  /** Seconds between two polls. */
  intervalSeconds: number;
}

export interface LoginResult<Login> {
  login: Login;
  /** The time for the next refresh. Null if the login needs no refresh. */
  refreshAt: Date | null;
}

/** What the service knows about the request that starts a login. */
export interface LoginContext {
  /** The Entra token of the person in the request (not a sandbox token), for an on-behalf-of flow. */
  userToken?: string;
}

/** The answer of `startLogin`: a step for the engineer, or a login that is complete. */
export type StartedLogin<Login, Pending> = { prompt: LoginPrompt; pending: Pending; result?: undefined } | { result: LoginResult<Login> };

export interface ProviderAdapter<Login = unknown, Pending = unknown> {
  readonly name: string;
  /**
   * Check a login that the engineer made on a local computer and uploaded.
   * Throw if the shape is wrong. Not there: the provider does not permit an upload.
   */
  accept?(login: unknown): LoginResult<Login>;
  /**
   * Start a login in the service. `pending` is the private state of the flow. A flow that needs no step of the
   * engineer (for example the on-behalf-of flow of Entra) gives the `result` at once. Not there: use `accept`.
   */
  startLogin?(context?: LoginContext): Promise<StartedLogin<Login, Pending>>;
  /** Null: the engineer did not complete the step yet. */
  pollLogin?(pending: Pending, input?: string): Promise<LoginResult<Login> | null>;
  /** Get a fresh login. Throw `LoginExpired` if the engineer must log in again. */
  refresh(login: Login): Promise<LoginResult<Login>>;
}

/** The provider refused the refresh. Only a new login by the engineer repairs it. */
export class LoginExpired extends Error {}

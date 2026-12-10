import { refreshOAuthToken } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { LoginExpired, type LoginResult, type ProviderAdapter } from "../provider.ts";

/**
 * Provider logins in the format of the OMP library (`@oh-my-pi/pi-ai`).
 *
 * The library knows the refresh rules of each provider. This adapter adds
 * only the schedule. The login itself runs on the computer of the engineer
 * (the `sand` CLI), because some providers send the browser to a fixed
 * localhost address. The CLI then uploads the result.
 */

/** The OAuth login of the library. More fields can be there (for example `apiEndpoint`). */
export interface OmpLogin {
  refresh: string;
  access: string;
  /** Milliseconds since 1970. */
  expires: number;
  [field: string]: unknown;
}

export type RefreshFunction = (provider: string, login: OmpLogin) => Promise<OmpLogin>;

/** Refresh this long before the access token expires. */
const REFRESH_AHEAD_MS = 10 * 60 * 1000;
/** A login that expires later than this needs no refresh job (GitHub Copilot). */
const LONG_LIVED_MS = 365 * 24 * 60 * 60 * 1000;

const libraryRefresh: RefreshFunction = async (provider, login) => {
  try {
    return (await refreshOAuthToken(provider as never, login as never)) as OmpLogin;
  } catch (error) {
    if (AIError.isDefinitiveOAuthFailure(error)) {
      throw new LoginExpired(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
};

export class OmpProvider implements ProviderAdapter<OmpLogin> {
  constructor(
    readonly name: string,
    private readonly refreshLogin: RefreshFunction = libraryRefresh,
    private readonly now: () => Date = () => new Date(),
  ) {}

  accept(value: unknown): LoginResult<OmpLogin> {
    const login = value as Partial<OmpLogin> | null;
    if (
      typeof login !== "object" ||
      login === null ||
      typeof login.refresh !== "string" ||
      typeof login.access !== "string" ||
      typeof login.expires !== "number" ||
      !login.refresh ||
      !login.access
    ) {
      throw new Error('the login needs the fields "refresh", "access" and "expires"');
    }
    return this.schedule(login as OmpLogin);
  }

  async refresh(login: OmpLogin): Promise<LoginResult<OmpLogin>> {
    return this.schedule(await this.refreshLogin(this.name, login));
  }

  private schedule(login: OmpLogin): LoginResult<OmpLogin> {
    const longLived = login.expires > this.now().getTime() + LONG_LIVED_MS;
    return { login, refreshAt: longLived ? null : new Date(login.expires - REFRESH_AHEAD_MS) };
  }
}

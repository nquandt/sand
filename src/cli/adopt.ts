export interface SandboxAdoptionOptions {
  isKnown(): boolean;
  pending(): Promise<boolean>;
  adopt(): Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
}

/** Wait only when the control plane confirms that the requested sandbox is still being made. */
export async function waitForSandboxAdoption(options: SandboxAdoptionOptions): Promise<void> {
  const sleep = options.sleep ?? Bun.sleep;
  while (!options.isKnown() && await options.pending()) {
    await sleep(1_000);
    await options.adopt();
  }
}

/** The create notice is durable before Sand returns the new-session response. */
export function hasSandboxCreationNotice(
  name: string,
  items: readonly { kind: string; text?: string }[],
): boolean {
  return items.some((item) => item.kind === "notice" && item.text === `Making the sandbox ${name}.`);
}

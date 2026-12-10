import type { OpenedStores } from "./sessions/open.ts";
import type { Role } from "@sand/handoff/handoff.ts";

interface WriterEvents {
  readonly role: Role;
  onWriter(listener: () => void): () => void;
}

/** Opens writer-only session tables after handoff promotion, retrying transient failures. */
export class HandoffStoreOpener {
  private opening: Promise<void> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private retryMs = 1000;
  private stopped = false;
  private ready = false;

  constructor(
    private readonly handoff: WriterEvents,
    private readonly open: () => Promise<OpenedStores>,
    private readonly install: (stores: OpenedStores) => void,
    private readonly log: (message: string) => void = (message) => console.error(message),
  ) {}

  start(): void {
    if (this.unsubscribe || this.stopped) return;
    this.unsubscribe = this.handoff.onWriter(() => void this.tryOpen());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearTimeout(this.retry);
    this.retry = undefined;
    await this.opening;
  }

  private tryOpen(): Promise<void> | undefined {
    if (this.stopped || this.ready || this.handoff.role !== "writer") return;
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.opening) return this.opening;
    let opening!: Promise<void>;
    opening = (async () => {
      try {
        const stores = await this.open();
        if (this.stopped) return;
        this.ready = true;
        this.install(stores);
        this.retryMs = 1000;
      } catch (error) {
        const detail = error instanceof Error && error.name === "AbortError"
          ? "the startup fetch was aborted"
          : error instanceof Error ? error.message : String(error);
        this.log(`cannot open the session store: ${detail}; retrying`);
        if (!this.stopped && this.handoff.role === "writer") this.scheduleRetry();
      } finally {
        if (this.opening === opening) this.opening = undefined;
      }
    })();
    this.opening = opening;
    return opening;
  }

  private scheduleRetry(): void {
    if (this.retry || this.stopped) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.tryOpen();
    }, delay);
  }
}


/** The interval shared by terminal and active-session cloud sandbox keep-alives. */
export const KEEP_ALIVE_MS = 4 * 60 * 1000;

/** Active sessions are rediscovered from the shared session store once per minute. */
export const KEEP_ALIVE_SWEEP_MS = 60 * 1000;

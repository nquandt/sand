/**
 * The time limit of a test that runs real programs (`git`, `sand`): 30 s, not the 5 s of Bun.
 *
 * Such a test has no clock to inject: its time is the start and the work of its processes, and the load of the machine
 * sets that time. Measured on Windows (12 cores, Bun 1.3.14) in the tests that use this limit:
 * - one `git` takes 30 to 50 ms (median) on a quiet machine, 100 to 300 ms with the CPU at 100 %, and one in some
 *   tens takes 1 to 2 s;
 * - a `sand` process (Bun with the CLI) takes about 250 ms on a quiet machine;
 * - the largest tests run about 30 processes in sequence: "the proxy refuses a push to main" (git.test.ts) runs 26
 *   (1.7 to 2.2 s on a quiet machine, 8 s with the CPU at 100 %); "git in the sandbox clones and pushes ADO
 *   repositories" runs 26 (4.2 s with the CPU at 93 % from other work).
 * Thus 5 s is a limit on the load of the machine, not on the code. 30 s is 1 s for each of 30 processes. A test with no
 * process does not need this limit; a test that hangs still fails.
 *
 * Use it once at the top of the file: `setDefaultTimeout(REAL_PROCESSES_TIMEOUT)` (Bun applies it to that file).
 */
export const REAL_PROCESSES_TIMEOUT = 30_000;

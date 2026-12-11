/**
 * A file time is not a full proof that the content did not change. The kernel sets it from a coarse clock (one tick,
 * for example 4 ms) and the file system can round it (1 s on some, 2 s on FAT). A file written again with the same
 * size within one step of that clock keeps the same time. Thus a stat with a time less than RACY_MS before the stat
 * is not trusted: the next scan reads the content again. It is a "racy" entry, as in Git.
 */
export const RACY_MS = 3000;

/** A stat as a state file keeps it. */
export interface SeenStat {
  size: number;
  mtimeMs: number;
  /** The clock (`Date.now()`) just before the stat that gave `mtimeMs`. Absent in a state file of an older bridge. */
  seenMs?: number;
}

/**
 * True when the saved stat proves that the file did not change: the same size and time, and that time was more than
 * RACY_MS older than the moment of the saved stat. Take `seenMs` before the stat: a write after it has a file time
 * of at least `seenMs - RACY_MS`.
 */
export function unchanged(known: SeenStat, size: number, mtimeMs: number): boolean {
  return known.size === size && known.mtimeMs === mtimeMs && mtimeMs < (known.seenMs ?? 0) - RACY_MS;
}

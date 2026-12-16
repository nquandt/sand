// The grouping of the session list: by repository, by project, or by status. Pure, thus tested without a page.
import type { SessionSummary } from "@sand/client-core/types.ts";
import { groupOf } from "./status-groups.ts";

export type GroupBy = "repo" | "project" | "status";
export const NO_REPO = "\u0000none";

export interface SessionGroup {
  key: string;
  label: string;
  /** Repo mode: the full repository URL under the short name. */
  detail?: string;
  sessions: SessionSummary[];
  /** How many sessions in the group wait for the user. */
  waiting: number;
}
export interface Grouped { groups: SessionGroup[]; ended: SessionSummary[] }

/**
 * The group key of a repository. Hosts and Azure DevOps names do not use case, thus the same repository with another
 * casing, with or without the scheme, a user part, an end slash or ".git" is one group.
 */
export function repoKey(repo: string): string {
  return repo.trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/** The short name of a repository: the last part of its path, without ".git". */
export function repoName(repo: string): string {
  const parts = repo.trim().replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/);
  return parts[parts.length - 1] || repo;
}

/** The key and label of a session in a mode (repo and project only). Repo mode: the full URL is the detail. */
export function groupKey(s: SessionSummary, by: "repo" | "project"): { key: string; label: string; detail?: string } {
  if (by === "project") return { key: s.project.id, label: s.project.name };
  const r = s.repos[0];
  if (!r) return { key: NO_REPO, label: "No repository" };
  const label = repoName(r);
  return { key: repoKey(r), label, ...(label !== r ? { detail: r } : {}) };
}

/**
 * Groups for repo or project mode. Ended sessions are not in a group. Groups sort by the newest update of
 * their sessions, "No repository" last. In a group, waiting sessions come first, then the newest.
 */
export function groupSessions(list: SessionSummary[], by: "repo" | "project"): Grouped {
  const map = new Map<string, SessionGroup>();
  const ended: SessionSummary[] = [];
  for (const s of list) {
    if (groupOf(s) === "ended") { ended.push(s); continue; }
    const { key, label, detail } = groupKey(s, by);
    let g = map.get(key);
    if (!g) map.set(key, g = { key, label, ...(detail ? { detail } : {}), sessions: [], waiting: 0 });
    g.sessions.push(s);
    if (groupOf(s) === "waiting") g.waiting++;
  }
  const newest = (g: SessionGroup) => Math.max(...g.sessions.map((s) => s.updatedAt));
  for (const g of map.values()) {
    g.sessions.sort((a, b) => Number(groupOf(b) === "waiting") - Number(groupOf(a) === "waiting") || b.updatedAt - a.updatedAt);
  }
  const groups = [...map.values()].sort((a, b) =>
    Number(a.key === NO_REPO) - Number(b.key === NO_REPO) || newest(b) - newest(a) || a.label.localeCompare(b.label));
  ended.sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt));
  return { groups, ended };
}

/** Adds active projects with no sessions to project grouping; unlisted session projects remain visible by ID. */
export function groupSessionsWithProjects(
  list: SessionSummary[],
  projects: readonly { id: string; name: string }[],
): Grouped {
  const grouped = groupSessions(list, "project");
  const present = new Set(grouped.groups.map((group) => group.key));
  const empty = projects
    .filter((project) => !present.has(project.id))
    .map((project): SessionGroup => ({ key: project.id, label: project.name, sessions: [], waiting: 0 }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { ...grouped, groups: [...grouped.groups, ...empty] };
}

/** The other repositories of a session (after the first). */
export const extraRepos = (s: SessionSummary): string[] => s.repos.slice(1);

const KEY_MODE = "sand.list.groupBy";
const KEY_COLLAPSED = "sand.list.collapsed.";

export function loadGroupBy(): GroupBy {
  try {
    const v = localStorage.getItem(KEY_MODE);
    if (v === "repo" || v === "project" || v === "status") return v;
  } catch { /* no storage */ }
  return "repo";
}
export function saveGroupBy(v: GroupBy): void {
  try { localStorage.setItem(KEY_MODE, v); } catch { /* no storage */ }
}
export function loadCollapsed(by: GroupBy): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY_COLLAPSED + by) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}
export function saveCollapsed(by: GroupBy, keys: string[]): void {
  try { localStorage.setItem(KEY_COLLAPSED + by, JSON.stringify(keys)); } catch { /* no storage */ }
}

export type Tone = "warn" | "danger" | "ok" | "info" | "muted";

/** The color of a session in the list: it needs you, failed, runs, awaits a review, or idles. */
export function toneOf(s: SessionSummary): Tone {
  const g = groupOf(s);
  if (s.status === "failed" || s.attention === "error") return "danger";
  if (g === "waiting") return "warn";
  if (g === "progress") return "ok";
  if (g === "review") return "info";
  return "muted";
}

export const MAX_DOTS = 8;
/** The dots of a collapsed card: one tone per live session, capped, and the number that did not fit. */
export function groupDots(sessions: SessionSummary[], max = MAX_DOTS): { tones: Tone[]; more: number } {
  const live = sessions.filter((s) => groupOf(s) !== "ended");
  return { tones: live.slice(0, max).map(toneOf), more: Math.max(0, live.length - max) };
}

/** One line for a collapsed card, for example "2 need you · 1 running". Empty when nothing is notable. */
export function groupSummary(sessions: SessionSummary[]): string {
  const c = { need: 0, failed: 0, running: 0, review: 0, idle: 0 };
  for (const s of sessions) {
    const t = toneOf(s);
    if (t === "warn") c.need++; else if (t === "danger") c.failed++; else if (t === "ok") c.running++;
    else if (t === "info") c.review++; else if (groupOf(s) !== "ended") c.idle++;
  }
  const parts = [
    c.need && `${c.need} need you`, c.failed && `${c.failed} failed`, c.running && `${c.running} running`,
    c.review && `${c.review} to review`, c.idle && `${c.idle} idle`,
  ].filter(Boolean) as string[];
  return parts.join(" \u00b7 ");
}

export const TILE_COLORS = ["bg-info", "bg-ok", "bg-warn", "bg-danger", "bg-violet-500", "bg-teal-600", "bg-pink-500", "bg-indigo-500"];
/** A stable index in the palette for a name. */
export function tileIndex(name: string, n = TILE_COLORS.length): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return h % n;
}
/** A group without a real name (no repository, or a project without a name) gets a neutral icon tile, not a letter. */
export const isUnnamedGroup = (key: string, label: string): boolean => key === NO_REPO || !label.trim();
export const tileLetter = (name: string): string => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();

/** The newest update among the live sessions of a group. */
export const latestAt = (sessions: SessionSummary[]): number => Math.max(0, ...sessions.map((s) => s.updatedAt));

/**
 * Pure NDJSON line parser for the /api/repos stream, extracted from
 * App.svelte; behavior pinned by App-characterization.test.ts.
 *
 * Nothing in here does I/O — the fetch/reader/decoder/buffer-split
 * shell stays in fetchReposNDJSON (App.svelte). This module owns only
 * the per-line JSON.parse + manifest→skeleton mapping + repo dispatch.
 */

/** Minimum repo shape required by the NDJSON parser.
 *
 * App.svelte's full Repo interface is a structural superset of this, so
 * values of type Repo satisfy NdjsonRepo without any cast.  The index
 * signature `[key: string]: unknown` lets callers treat the return value
 * as their own richer Repo type after a single `as Repo` at the call site
 * (or none, if the compiler can widen structurally). */
export interface NdjsonRepo {
  id: string;
  path: string;
  name: string;
  addedAt: string;
  color?: string;
  daemonId?: string;
  worktrees: unknown[];
  remotes?: unknown[];
  /** True only on manifest skeletons — the repo's git fan-out hasn't
   *  streamed in yet. Lets the row renderer show a loading spinner
   *  instead of a misleading "no worktrees" badge (both states have
   *  worktrees: []). Enriched `repo` lines from the daemon never set
   *  it, so the upsert clears it once real data lands. */
  pending?: boolean;
  [key: string]: unknown;
}

export interface ParseNDJSONOpts {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onManifest?: (skeletons: any[]) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onRepo?: (repo: any, phase?: "discovery") => void;
  /** When set, each skeleton and repo gets `daemonId` injected so
   *  the caller can route API calls back to the right daemon. */
  daemonId?: string;
}

export function jsonDataEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonDataEqual(value, right[index]))
    );
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object")
    return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(rightRecord, key) &&
        jsonDataEqual(leftRecord[key], rightRecord[key]),
    )
  );
}

/** Apply a daemon-provided git-state refresh to one worktree without
 * replacing every repo/worktree object in the dashboard. Identity is kept for
 * every unrelated row so an fs-change cannot invalidate all mounted session
 * columns. Returns the original array when the path is unknown. */
export function patchWorktreeDetails<
  Worktree extends { path: string },
  Repo extends { daemonId?: string; worktrees?: Worktree[] },
>(
  repos: Repo[],
  path: string,
  details: Record<string, unknown>,
  daemonId?: string,
): { repos: Repo[]; matched: boolean; changed: boolean } {
  let matched = false;
  let changed = false;
  const next = repos.map((repo) => {
    if (repo.daemonId !== daemonId || !repo.worktrees) return repo;
    let repoChanged = false;
    const worktrees = repo.worktrees.map((worktree) => {
      if (worktree.path !== path) return worktree;
      matched = true;
      const current = worktree as Worktree & Record<string, unknown>;
      const hasDetailChange = Object.entries(details).some(
        ([key, value]) => key !== "path" && !jsonDataEqual(current[key], value),
      );
      if (!hasDetailChange) return worktree;
      changed = true;
      repoChanged = true;
      return { ...worktree, ...details, path: worktree.path };
    });
    return repoChanged ? { ...repo, worktrees } : repo;
  });
  return { repos: changed ? next : repos, matched, changed };
}

/**
 * Parse a batch of complete NDJSON lines from the /api/repos stream.
 *
 * - `manifest` message: maps `msg.repos` → skeleton NdjsonRepo[] (empty
 *   worktrees/remotes arrays, `pending: true`, order preserved, optional
 *   color forwarded, daemonId injected when provided) → calls `onManifest`.
 * - `repo` message: calls `onRepo(msg.repo)` (with daemonId injected).
 * - Malformed / JSON-parse-error lines are skipped silently.
 * - Unknown message types are ignored.
 *
 * Returns an array of every repo delivered via `repo` messages, in
 * delivery (completion) order — same as the `out` array that
 * fetchReposNDJSON accumulates.
 */
export function parseNDJSONLines(
  lines: string[],
  opts?: ParseNDJSONOpts,
): NdjsonRepo[] {
  const { onManifest, onRepo, daemonId } = opts ?? {};
  const out: NdjsonRepo[] = [];

  for (const line of lines) {
    if (!line.length) continue;
    // Per-line parse failures shouldn't kill the whole stream — drop the
    // bad line and keep going so a single corrupt entry can't blank the
    // dashboard.
    try {
      const msg = JSON.parse(line) as
        | {
            type: "manifest";
            repos: {
              id: string;
              path: string;
              name: string;
              addedAt: string;
              color?: string;
            }[];
          }
        | { type: "repo"; repo: NdjsonRepo; phase?: "discovery" };

      if (msg.type === "manifest" && Array.isArray(msg.repos)) {
        const skeletons: NdjsonRepo[] = msg.repos.map((m) => ({
          id: m.id,
          path: m.path,
          name: m.name,
          addedAt: m.addedAt,
          color: m.color,
          worktrees: [],
          remotes: [],
          pending: true,
          ...(daemonId ? { daemonId } : {}),
        }));
        onManifest?.(skeletons);
      } else if (msg.type === "repo" && msg.repo) {
        const repo = daemonId ? { ...msg.repo, daemonId } : msg.repo;
        out.push(repo);
        onRepo?.(repo, msg.phase);
      }
    } catch {
      // skip malformed line
    }
  }

  return out;
}

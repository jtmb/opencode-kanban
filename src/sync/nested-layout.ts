/**
 * Shared guard for a root Kanban layout that would be created beside a layout
 * already published under the fixed `.kanban/` namespace.
 *
 * The approved-checkout transport (`repoLocalTransport`) and a moved
 * registration (`movedLayoutTransport`) already map every logical path into
 * `.kanban/`. Their identity and branch are verified here before anything is
 * read, so this helper never asks them for `.kanban/.kanban/...` and never
 * weakens their scope, branch or moved-snapshot guards.
 *
 * For an ordinary transport the two exact-commit reads are authoritative for
 * the nested markers: `.kanban/boards/index.json` and `.kanban/board.json`.
 * A directory listing, when the transport has one, is only cross-check
 * evidence: a malformed listing fails closed, a listing that names a marker
 * can never be turned into "absent" by a missing or inconsistent read, and the
 * reads run even when the listing looks empty. A truncated listing therefore
 * cannot turn a real nested layout into a root Seed.
 *
 * This module deliberately imports neither `library.ts` nor `layout-remote.ts`
 * so both can share it without a cycle.
 */
import { GitHubError, type GitHubTransport } from "./github"
import { BOARD_DIR, INDEX_PATH, LEGACY_PATH } from "./layout"
import { KANBAN_ROOT, movedLayoutScope, repoLocalScope } from "./repo-local-remote"

/** A multi-project index already published under `.kanban/`. */
export const NESTED_INDEX_PATH = `${KANBAN_ROOT}/${INDEX_PATH}`
/** A legacy single-file board already moved under `.kanban/`. */
export const NESTED_LEGACY_PATH = `${KANBAN_ROOT}/${LEGACY_PATH}`

export type NestedLayoutTarget = {
  transport: Pick<GitHubTransport, "read"> & Partial<Pick<GitHubTransport, "list">>
  repo: { id: string; nameWithOwner: string }
  branch: string
}

/**
 * A Kanban layout already exists under the fixed `.kanban/` namespace at this
 * commit, so a root write would create a second, divergent layout. Fail
 * closed, name the publication paths, and say what to do instead: Join.
 */
export class NestedLayoutError extends Error {
  readonly code = "nested_layout"
  constructor(readonly paths: readonly string[]) {
    super(`This repository already has a Kanban layout under ${KANBAN_ROOT}/ at this commit (${paths.join(", ")}). ` +
      "Join the existing project in GitHub Sync settings instead of creating a new board at the repository root. Nothing was changed.")
    this.name = "NestedLayoutError"
  }
}

const sameRepo = (left: NestedLayoutTarget["repo"], right: NestedLayoutTarget["repo"]) =>
  left.id === right.id && left.nameWithOwner.toLowerCase() === right.nameWithOwner.toLowerCase()

/**
 * Classify an already-registered wrapper. A wrapper whose scope names another
 * repository or branch is refused instead of being treated as ordinary (or
 * silently skipped): the caller's target and the transport must agree.
 */
function wrapper(target: NestedLayoutTarget): "scoped" | "moved" | undefined {
  const scoped = repoLocalScope(target.transport)
  if (scoped) {
    if (!sameRepo(scoped.repo, target.repo) || scoped.branch !== target.branch) throw new GitHubError("unsafe")
    return "scoped"
  }
  const moved = movedLayoutScope(target.transport)
  if (moved) {
    if (!sameRepo(moved.repo, target.repo) || moved.branch !== target.branch) throw new GitHubError("unsafe")
    return "moved"
  }
  return undefined
}

/** One exact-commit marker read. Missing is absent; any other failure is never absence. */
async function marker(target: NestedLayoutTarget, path: string, at: string): Promise<boolean> {
  try {
    const file = await target.transport.read(target.repo, target.branch, path, at)
    // A read at an exact commit must answer for that commit.
    if (file.commit !== at) throw new GitHubError("unsafe")
    return true
  } catch (error) {
    if (error instanceof GitHubError && error.code === "missing") return false
    throw error
  }
}

type Evidence = { boards: boolean; legacy: boolean }

/**
 * Strict listing evidence. Anything malformed, truncated-looking or naming a
 * marker with the wrong type fails closed; it is never read as "empty".
 */
async function listing(target: NestedLayoutTarget, list: NonNullable<GitHubTransport["list"]>, at: string): Promise<Evidence> {
  let result: Awaited<ReturnType<NonNullable<GitHubTransport["list"]>>>
  try {
    result = await list(target.repo, target.branch, KANBAN_ROOT, at)
  } catch (error) {
    // A missing namespace is genuinely empty; the exact reads still decide.
    if (error instanceof GitHubError && error.code === "missing") return { boards: false, legacy: false }
    throw error
  }
  if (!result || result.commit !== at || !Array.isArray(result.entries)) throw new GitHubError("unsafe")
  let boards = false
  let legacy = false
  for (const entry of result.entries as unknown[]) {
    if (entry === null || typeof entry !== "object") throw new GitHubError("unsafe")
    const { path, type } = entry as { path?: unknown; type?: unknown }
    if (typeof path !== "string" || !path.startsWith(`${KANBAN_ROOT}/`) || (type !== "file" && type !== "dir")) {
      throw new GitHubError("unsafe")
    }
    const name = path.slice(KANBAN_ROOT.length + 1)
    if (!name || name.includes("/")) throw new GitHubError("unsafe")
    if (path === `${KANBAN_ROOT}/${BOARD_DIR}`) {
      if (type !== "dir") throw new GitHubError("unsafe")
      boards = true
    } else if (path === NESTED_LEGACY_PATH) {
      if (type !== "file") throw new GitHubError("unsafe")
      legacy = true
    }
  }
  return { boards, legacy }
}

/**
 * The nested publication paths present at `at`, or an empty list. Scoped and
 * moved wrappers answer empty only after their own identity is verified.
 */
export async function nestedLayoutPaths(target: NestedLayoutTarget, at: string): Promise<string[]> {
  if (wrapper(target)) return []
  const list = target.transport.list
  const evidence = list ? await listing(target, list, at) : undefined
  // Both markers are always read exactly at the head, with or without a
  // listing: this is what keeps a truncated listing from hiding a layout.
  const boards = await marker(target, NESTED_INDEX_PATH, at)
  const legacy = await marker(target, NESTED_LEGACY_PATH, at)
  // A marker the listing named is presence evidence, never absence: if the
  // exact read cannot confirm it, refuse instead of seeding.
  if (evidence?.boards && !boards) throw new GitHubError("unsafe")
  if (evidence?.legacy && !legacy) throw new GitHubError("unsafe")
  return [
    ...(boards ? [NESTED_INDEX_PATH] : []),
    ...(legacy ? [NESTED_LEGACY_PATH] : []),
  ]
}

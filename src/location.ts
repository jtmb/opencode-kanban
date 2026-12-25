// Project locations: which board a session belongs to, and the key that compares two locations. Host-free with no
// imports, so the OpenCode 2.6 GUI runs the same code through gui-core.ts. store.ts re-exports everything here.

export interface ProjectLocation {
  server: string
  directory: string
}

/** The fields the host reports for a session that identify its project and directory. */
export interface SessionLocationFields {
  server?: { id: string } | undefined
  id?: string
  directory?: string
  location?: { directory: string } | undefined
  project?: { id?: string; worktree?: string } | undefined
  listedProject?: { id?: string; worktree?: string } | undefined
}

/** The host uses the `global` sentinel for a directory that is not a repository project; its worktree is not a scope. */
function sentinel(session: SessionLocationFields) {
  return session.project?.id === "global" || session.listedProject?.id === "global"
}

/**
 * The project a session belongs to: the project root when the app knows it (so worktrees of one project share a
 * board), else the session's own directory. Undefined until the session reports a directory.
 * A `global`-sentinel session is keyed by its own path, never by the sentinel's worktree.
 */
export function projectLocation(session: SessionLocationFields & { server: { id: string } }): ProjectLocation | undefined {
  const directory = (!sentinel(session) && (session.project?.worktree || session.listedProject?.worktree)) ||
    session.directory || session.location?.directory
  if (!directory) return undefined
  // Keep the directory as the host reported it: it is the storage scope. Keys compare normalized forms.
  return { server: session.server.id, directory }
}

/**
 * The directory an RPC must name for this session: the host resolves it to the session's own project, which is the
 * scope `boardIdentity` checks. A project worktree may belong to another project record (stale, nested or sentinel),
 * so it is only a last-resort fallback when the host reports no directory at all.
 */
export function sessionDirectory(session: SessionLocationFields): string | undefined {
  return session.location?.directory || session.directory ||
    (!sentinel(session) && (session.project?.worktree || session.listedProject?.worktree)) || undefined
}

export function normalizeDirectory(value: string) {
  return value.replace(/\\/g, "/").replace(/\/+$/, "")
}

export function locationKey(location: ProjectLocation) {
  const path = normalizeDirectory(location.directory)
  return `${location.server}\n${/^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path || "/"}`
}

/** The last path segment, for display. */
export function projectName(directory: string) {
  const parts = normalizeDirectory(directory).split("/").filter(Boolean)
  return parts.length ? parts[parts.length - 1]! : directory
}

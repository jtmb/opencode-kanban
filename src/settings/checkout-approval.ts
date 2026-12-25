import { randomUUID } from "node:crypto"
import { mkdir, open, realpath, rename, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { repoName } from "../sync/config"
import { createGitHubTransport } from "../sync/github"
import { inspectCheckout, openRepoLocal, prepareExclude } from "../sync/repo-local"
import { KANBAN_DATA_BRANCH, repoLocalTransport, type RepoIdentity } from "../sync/repo-local-remote"
import {
  MAX_REPO_LOCAL_SETTINGS_BYTES, readRepoLocalSettings, REPO_LOCAL_SETTINGS_FILE, type RepoLocalApproval,
} from "../sync/repo-local-runtime"
import { readConfigFile, SettingsError } from "../sync/settings-store"

type Preview = RepoIdentity & {
  checkout: string
  preparation?: { projectID: string; defaultBranch: string; exclude: boolean; createBranch: boolean }
}
type Input = {
  home: string
  file: string
  projectID: string
  directory: string
  repository: string
  expected?: Preview
  prepare?: boolean
  signal: AbortSignal
}

async function checkoutRoot({ directory, projectID }: Input) {
  if (!isAbsolute(directory)) throw new Error("Open the project at its Git root.")
  const checkout = await realpath(directory)
  const snapshot = await openRepoLocal({ cwd: checkout, boardKey: projectID })
  if (snapshot.root !== checkout) throw new Error("Open the project at its Git root.")
  return checkout
}

async function approvals({ file, projectID }: Input, destination: string, checkout: string) {
  if (Object.hasOwn(await readConfigFile(file), projectID)) {
    throw new Error("Disconnect this project's saved GitHub connection before approving a checkout.")
  }
  const saved = await readRepoLocalSettings(destination)
  if (saved.state === "invalid") throw new SettingsError()
  const projects: Record<string, RepoLocalApproval> = saved.state === "settings" ? saved.projects : {}
  const current = Object.hasOwn(projects, projectID) ? projects[projectID] : undefined
  if (current && await realpath(current.checkout) !== checkout) {
    throw new Error("This project already approves a different checkout.")
  }
  return { projects, current }
}

function checkRemote(current: RepoLocalApproval | undefined, repo: RepoIdentity) {
  if (current?.repo && (current.repo.id !== repo.id || current.repo.nameWithOwner !== repo.nameWithOwner)) {
    throw new Error("This project already approves a different GitHub repository.")
  }
}

// The server (and the legacy Desktop main process) serves multiple windows. Serialize preparation from the
// first check, not just the write: an earlier window may have created the branch.
let writer = Promise.resolve()

export async function checkoutApproval(input: Input, transport = createGitHubTransport()): Promise<Preview> {
  if (!input.prepare) return review(input, transport)
  const result = writer.then(() => review(input, transport))
  writer = result.then(() => {}, () => {})
  return result
}

async function review(input: Input, transport: ReturnType<typeof createGitHubTransport>): Promise<Preview> {
  const { home, projectID, repository, expected, signal } = input
  signal.throwIfAborted()
  if (!projectID.trim() || projectID.length > 4096 || /[\x00-\x1f\x7f]/.test(projectID) ||
      ["__proto__", "prototype", "constructor"].includes(projectID)) throw new SettingsError()
  if (typeof repository !== "string" || repository.length > 512 || !repoName.test(repository) || !transport.locate) {
    throw new Error("Enter the private GitHub repository as owner/name.")
  }
  const destination = join(home, REPO_LOCAL_SETTINGS_FILE)
  if (!isAbsolute(input.directory)) throw new Error("Open the project at its Git root.")
  const checkout = await realpath(input.directory)
  const inspection = await inspectCheckout(checkout, projectID)
  if (inspection.root !== checkout) throw new Error("Open the project at its Git root.")
  const { current } = await approvals(input, destination, checkout)
  signal.throwIfAborted()
  const { repo, defaultBranch } = await transport.locate(repository)
  const { id, nameWithOwner } = repo
  if (typeof id !== "string" || id.length > 32 || nameWithOwner.toLowerCase() !== repository.toLowerCase() ||
      !defaultBranch?.trim()) throw new Error("GitHub could not confirm the requested repository.")
  checkRemote(current, repo)
  const remote = repoLocalTransport({ transport, repo, defaultBranch, branch: KANBAN_DATA_BRANCH })
  signal.throwIfAborted()
  await remote.repo(repo)
  signal.throwIfAborted()
  const createBranch = !await remote.head(repo, KANBAN_DATA_BRANCH)
  const exclude = inspection.needsExclude
  const preview: Preview = { checkout, id, nameWithOwner }
  if (createBranch || exclude) {
    if (current) throw new Error("An approved checkout lost a prerequisite. Check its existing history before reconnecting.")
    if (createBranch) {
      signal.throwIfAborted()
      const access = await transport.check(repo)
      if (!transport.prepareDataBranch || !access.connected || !access.private || access.writeAccess !== "verified") {
        throw new Error("Creating kanban/data requires verified write access to the private repository.")
      }
    }
    preview.preparation = { projectID, defaultBranch, exclude, createBranch }
  }
  signal.throwIfAborted()
  if (expected === undefined && !input.prepare) return preview
  if (!expected || expected.checkout !== checkout || expected.id !== id || expected.nameWithOwner !== nameWithOwner) {
    throw new Error("The checkout or repository changed. Preview it again before approving.")
  }
  if (preview.preparation || expected.preparation || input.prepare) {
    const plan = expected.preparation
    if (input.prepare !== true || !preview.preparation || !plan || plan.projectID !== projectID ||
        plan.defaultBranch !== defaultBranch || plan.exclude !== exclude || plan.createBranch !== createBranch) {
      throw new Error("Review checkout again and confirm the exact preparation changes.")
    }
    // Preparation never writes an approval. A second review must find a
    // ready checkout before the normal approval dialog can be shown.
    {
      signal.throwIfAborted()
      if ((await approvals(input, destination, checkout)).current || await realpath(input.directory) !== checkout) {
        throw new Error("The project changed. Review checkout again.")
      }
      const latest = await inspectCheckout(checkout, projectID)
      if (latest.root !== checkout || latest.needsExclude !== exclude) throw new Error("Review the changed checkout again.")
      let status = exclude ? "The local Git exclusion may have changed." : "No local exclusion was requested."
      try {
        if (exclude) {
          await prepareExclude(checkout, projectID, signal)
          status = "Added the local Git exclusion."
        }
        if (await checkoutRoot(input) !== checkout) throw new Error("Checkout changed.")
        if (createBranch) {
          signal.throwIfAborted()
          status += " Creation of kanban/data is unconfirmed."
          await transport.prepareDataBranch!(repo, defaultBranch, signal)
        }
      } catch (cause) {
        throw new Error(`${status} No approval saved. Review checkout again.`, { cause })
      }
    }
    const ready = await review({ ...input, prepare: false, expected: undefined }, transport).catch(() => undefined)
    if (!ready || ready.preparation || ready.checkout !== checkout || ready.id !== id || ready.nameWithOwner !== nameWithOwner) {
      throw new Error("Preparation finished but rechecking failed. No approval saved. Review checkout again.")
    }
    return ready
  }

  const save = writer.then(async () => {
    signal.throwIfAborted()
    if (await checkoutRoot(input) !== checkout) throw new Error("The checkout changed. Preview it again.")
    const latest = await approvals(input, destination, checkout)
    checkRemote(latest.current, preview)
    signal.throwIfAborted()
    if (latest.current?.repo) return
    const projects = { ...latest.projects, [projectID]: { checkout, repo: { id, nameWithOwner } } }
    const text = `${JSON.stringify({ version: 1, projects })}\n`
    if (Buffer.byteLength(text) > MAX_REPO_LOCAL_SETTINGS_BYTES) throw new SettingsError()
    await mkdir(home, { recursive: true, mode: 0o700 })
    const temporary = `${destination}.${randomUUID()}.tmp`
    const handle = await open(temporary, "wx", 0o600)
    try {
      try {
        await handle.writeFile(text)
        await handle.sync()
      } finally {
        await handle.close()
      }
      const candidate = await readRepoLocalSettings(temporary)
      if (candidate.state !== "settings" || JSON.stringify(candidate.projects) !== JSON.stringify(projects)) {
        throw new SettingsError()
      }
      const beforeRename = await approvals(input, destination, checkout)
      if (JSON.stringify(beforeRename.projects) !== JSON.stringify(latest.projects)) throw new SettingsError()
      signal.throwIfAborted()
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true })
    }
  })
  writer = save.catch(() => {})
  await save
  return preview
}

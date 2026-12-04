import { ErrorBoundary, Show, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { accessReason, type AccessRecord } from "../gui/access"
import { KanbanSettings } from "../gui/settings-ipc"
import { emptyBoard, encodeBoard } from "../model"
import { locationKey, projectLocation, projectName, sessionDirectory, type ProjectLocation } from "../store"
import { repoName, SYNC_INTERVALS } from "../sync/config"
import { cleanValue } from "../sync/projection"
import { boardRpc, errorText } from "./controller"
import { GitHubConflictReview, useGitHubSync } from "./github-sync"
import { formatSettingsDiagnostic } from "./settings-diagnostic"

export const GITHUB_SYNC_PAGE = "github-sync"
type Context = Parameters<typeof boardRpc>[0]
export type SettingsTarget = { sessionID: string; location: ProjectLocation; directory: string }
type Rpc = ReturnType<typeof boardRpc>
type Config = NonNullable<Awaited<ReturnType<Rpc["syncInfo"]>>["config"]>
type Preview = Awaited<ReturnType<Rpc["syncPreview"]>>["preview"]
const intervals = SYNC_INTERVALS.map((ms, i) => ({
  value: String(ms), label: ["15 seconds", "30 seconds", "1 minute", "2 minutes", "5 minutes"][i]!,
}))

type SettingsProps = { ctx: Context; shortcut: Accessor<SettingsTarget | undefined>; user: string }

function settingsFallback(ctx: Context, error: unknown, reset: () => void) {
  console.error(formatSettingsDiagnostic(error))
  return <>
    <p role="alert">Could not show Kanban sync settings: {errorText(error)}</p>
    <ctx.ui.Button variant="ghost" onClick={reset}>Retry settings</ctx.ui.Button>
  </>
}

export function GitHubSettings(props: SettingsProps) {
  return <ErrorBoundary fallback={(error, reset) => settingsFallback(props.ctx, error, reset)}>
    <GitHubSettingsPage {...props} />
  </ErrorBoundary>
}

// The Desktop Select interpolates option values into quoted CSS selectors.
// Keep the internal board key (which contains a newline) out of its menu.
const selectKey = (location: ProjectLocation) => encodeURIComponent(JSON.stringify(locationKey(location)))

function GitHubSettingsPage(props: SettingsProps) {
  const ctx = props.ctx
  const [choice, setChoice] = createSignal<string>()
  const choices = createMemo(() => {
    const projects = new Map<string, SettingsTarget>()
    for (const session of ctx.sessions.list()) {
      const location = !session.pending && projectLocation(session)
      if (!location) continue
      const key = selectKey(location)
      if (!projects.has(key)) projects.set(key, {
        sessionID: session.id, location, directory: sessionDirectory(session) ?? location.directory,
      })
    }
    return projects
  })
  const target = createMemo(() => {
    const id = choice()
    return id === undefined ? props.shortcut() : choices().get(id)
  })
  return <ctx.ui.SettingsLayout title="GitHub Sync" description="Share this project's Kanban board through an existing private GitHub repository.">
    <ctx.ui.SettingsSection title="Project">
      <ctx.ui.SettingsRow id="kanban-sync-project" title="OpenCode project" description="Only the selected project's board can be changed.">
        <ctx.ui.Select label="OpenCode project" value={target() && selectKey(target()!.location)}
          placeholder={target() ? projectName(target()!.location.directory) : "Choose a project"}
          options={[...choices()].map(([value, { location }]) => ({
            value, label: `${projectName(location.directory)} — ${ctx.servers.get(location.server)?.name ?? location.server} — ${location.directory}`,
          }))} onChange={setChoice} />
      </ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-server" title="Server">
        {target() ? ctx.servers.get(target()!.location.server)?.name ?? target()!.location.server : "No project selected"}
      </ctx.ui.SettingsRow>
    </ctx.ui.SettingsSection>
    {/* Keep one DOM parent when the picker replaces its empty state or a project's section list. */}
    <div style={{ display: "contents" }}>
      <Show when={target()} keyed fallback={<p>Open a session in the project, then choose it here or use the Board shortcut.</p>}>
        {(selected) => <ErrorBoundary fallback={(error, reset) => settingsFallback(ctx, error, reset)}>
          <ProjectSettings ctx={ctx} target={selected} user={props.user} />
        </ErrorBoundary>}
      </Show>
    </div>
  </ctx.ui.SettingsLayout>
}

function ProjectSettings(props: { ctx: Context; target: SettingsTarget; user: string }) {
  const { ctx, target } = props
  const abort = new AbortController()
  const signal = abort.signal
  onCleanup(() => abort.abort())
  const options = { location: { directory: target.directory }, signal }
  const request = { sessionID: target.sessionID }
  const rpc = () => boardRpc(ctx, target.location.server)
  const [projectID, setProjectID] = createSignal<string>()
  const [config, setConfig] = createSignal<Config>()
  const [bound, setBound] = createSignal(false)
  const [access, setAccess] = createSignal<AccessRecord>()
  const owner = () => access()?.owner === true
  const [repo, setRepo] = createSignal("")
  const [branch, setBranch] = createSignal("")
  const [chosen, setChosen] = createSignal<string>()
  const [preview, setPreview] = createSignal<Preview>()
  const [message, setMessage] = createSignal<string>()
  const [pauseMessage, setPauseMessage] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const sync = useGitHubSync({ ctx, sessionID: () => target.sessionID, user: props.user }, () => target.location, () => target.directory)
  const scope = (id: string) => ({ ...request, server: "sidecar" as const, projectID: id })
  const ipc = () => ctx.main(KanbanSettings)
  const readInfo = async () => {
    const value = await rpc().syncInfo(request, options)
    if (signal.aborted) return
    if (projectID() && value.projectID !== projectID()) throw new Error("The selected project changed.")
    setProjectID(value.projectID)
    setConfig(value.config)
    setBound(value.bound)
  }
  const run = async (fn: () => Promise<void>, report: (text?: string) => void = setMessage) => {
    if (busy() || signal.aborted) return
    setBusy(true)
    report(undefined)
    try { await fn() } catch (error) {
      if (!signal.aborted) report(errorText(error))
    } finally { if (!signal.aborted) setBusy(false) }
  }
  const visit = async () => {
    setAccess(undefined)
    await readInfo()
    const id = projectID()
    if (!id || signal.aborted) return
    if (target.location.server !== "sidecar") {
      setAccess({ owner: false, code: "not-sidecar", reason: accessReason("not-sidecar"), failed: "location.server", detail: `expected "sidecar"; got "${target.location.server}"` })
      return
    }
    if (!ctx.desktop) {
      setAccess({ owner: false, code: "not-desktop", reason: accessReason("not-desktop"), failed: "ctx.desktop", detail: "this window has no Desktop main process" })
      return
    }
    let client: ReturnType<typeof ipc>
    let result: AccessRecord
    try {
      client = ipc()
      // An older main half has no access method; its read call is the same owner proof.
      result = typeof client.access === "function"
        ? await client.access(scope(id), { signal })
        : (await client.read(scope(id), { signal }), { owner: true, code: "owner", reason: accessReason("owner") } as AccessRecord)
    } catch (error) {
      if (signal.aborted) return
      const detail = errorText(error)
      setAccess({ owner: false, code: "host-unavailable", reason: accessReason("host-unavailable"), failed: "ipc", detail })
      setMessage(`Could not check Kanban sync access: ${detail}`)
      return
    }
    if (signal.aborted) return
    if (result.owner) await client.read(scope(id), { signal })
    if (!signal.aborted) setAccess(result)
  }
  void run(visit)
  const verifyProject = (result: { projectID: string }) => {
    if (signal.aborted || result.projectID !== projectID()) throw new Error("The selected project changed.")
  }
  const authorized = () => {
    if (!projectID() || !owner() || signal.aborted) throw new Error(access()?.reason ?? "This project is read-only here.")
    return scope(projectID()!)
  }
  const test = async () => {
    authorized()
    setPreview(undefined)
    let draft
    if (!config()) {
      const repository = repo().trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "")
      if (repository.length > 512 || !repoName.test(repository)) throw new Error("Enter owner/name or a GitHub repository URL without credentials.")
      draft = { repository, branch: branch().trim(), ...(chosen() ? { boardId: chosen()! } : {}) }
      if (draft.branch.length > 512 || /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(draft.branch)) throw new Error("Enter a valid Git branch.")
      try { cleanValue(draft) } catch { throw new Error("Do not enter credentials in Kanban settings.") }
    }
    const result = await rpc().syncPreview({ ...request, ...(draft && { draft }) }, options)
    verifyProject(result)
    setPreview(result.preview)
    return result.preview
  }
  const save = async (next: Config) => {
    if (await ipc().writeProject({ ...authorized(), config: { ...next, mode: next.mode ?? "join" } }, { signal }) !== true) {
      throw new Error("Desktop did not confirm the settings write.")
    }
  }
  const change = (patch: Partial<Config>) => run(async () => {
    const existing = config()
    if (!existing) return
    await save({ ...existing, ...patch })
    if (signal.aborted) return
    verifyProject(await rpc().syncReload(request, options))
    await readInfo()
    if (patch.paused !== undefined && !signal.aborted && config()?.paused !== patch.paused) {
      throw new Error("The server still reports the previous pause setting.")
    }
  }, patch.paused === undefined ? setMessage : (error) => setPauseMessage(error
    ? `Could not ${patch.paused ? "pause" : "resume"} automatic sync: ${error}` : undefined))
  const connect = (mode: "seed" | "join") => run(async () => {
    const savedScope = authorized()
    const ready = await test()
    if (ready.quarantine) throw new Error("Some local data is quarantined. Review it before connecting.")
    if (ready.remotePresent !== (mode === "join")) throw new Error("The remote document does not match the chosen action.")
    if (mode === "seed" && ready.writeAccess !== "verified") throw new Error("GitHub write permission was not verified.")
    const board = await rpc().read(request, options)
    verifyProject(board)
    const version = board.doc === null ? 0 : board.version
    if (version !== ready.version) throw new Error("The local board changed. Preview the connection again.")
    const backup = await ipc().backup({ ...savedScope, doc: board.doc ?? encodeBoard(emptyBoard()), version }, { signal })
    if (signal.aborted) return
    const title = ready.reconnect ? "Reconnect to the shared board?" : mode === "seed" ? "Seed from this board?" : "Join the shared board?"
    const action = ready.reconnect ? "Resume the saved history and pending changes."
      : mode === "seed" ? "Publish the shared fields from this board. Task text stays in GitHub history."
      : ready.localEmpty ? "Download the shared board; do not upload the local board."
      : "Replace this local board with the shared board. The original remains in the backup."
    const ok = await ctx.dialogs.confirm({ title, danger: !ready.reconnect, confirm: ready.reconnect ? "Reconnect" : mode === "seed" ? "Seed" : "Join",
      description: `${describe(ready)} ${action} Local backup: ${backup}.` })
    if (!ok || signal.aborted) return
    if (!config()) await save({ ...ready.config, paused: false, mode, approval: { head: ready.head, version } })
    if (signal.aborted) return
    await readInfo()
    verifyProject(await rpc().syncBind(request, options))
    await readInfo()
  })
  const disconnect = () => run(async () => {
    const selected = authorized()
    const ok = await ctx.dialogs.confirm({ title: "Disconnect GitHub Sync?", confirm: "Disconnect", danger: true,
      description: "Keep the local board, pending changes and backups. GitHub history stays intact. An update already submitted may still land." })
    if (!ok || signal.aborted) return
    await ipc().removeProject(selected, { signal })
    if (signal.aborted) return
    verifyProject(await rpc().syncDisconnect(request, options))
    setPreview(undefined)
    await readInfo()
  })
  const when = (time: number | null | undefined) => time == null ? "—" : new Date(time).toLocaleString()
  const edit = (setter: (value: string) => void) => (value: string) => { setter(value); setPreview(undefined); setChosen(undefined) }
  const button = (title: string, action: () => void, disabled = false) =>
    <ctx.ui.Button variant="ghost" busy={busy()} disabled={busy() || disabled} onClick={action}>{title}</ctx.ui.Button>
  return <>
    <Show when={message()}>{(text) => <p role="alert">{text()}</p>}</Show>
    <Show when={!owner()}>
      <p role="status" data-kb-sync-access={access()?.code ?? (busy() ? "checking" : "unchecked")}>
        {busy() ? "Checking who can change sync settings…"
          : access()?.reason ?? "This project's session could not be checked. Open a session in this project and choose it again."}
      </p>
      <Show when={!busy() && !owner() && (access() || message())}>
        <ctx.ui.Button size="small" variant="ghost" onClick={() => void run(visit)}>Check again</ctx.ui.Button>
        <Show when={access()} keyed>{(result) => <details data-kb-sync-diagnostic="">
          <summary>Access details</summary>
          <ctx.ui.Code content={`${result.code} · ${result.failed ?? "check"}: ${result.detail ?? "no values recorded"}`} />
        </details>}</Show>
      </Show>
    </Show>
    <ctx.ui.SettingsSection title="Connection">
      <ctx.ui.SettingsRow id="kanban-sync-repo" title="Repository" description="A private GitHub repository dedicated to board data.">
        <Show when={owner() && !config()} fallback={config()?.repo.nameWithOwner ?? "Not configured"}>
          <ctx.ui.TextInput label="GitHub repository" placeholder="owner/repository" value={repo()} disabled={busy()} onInput={edit(setRepo)} />
        </Show>
      </ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-branch" title="Branch">
        <Show when={owner() && !config()} fallback={config()?.branch ?? "Not configured"}>
          <ctx.ui.TextInput label="Git branch" placeholder="Repository default" value={branch()} disabled={busy()} onInput={edit(setBranch)} />
        </Show>
      </ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-test" title="GitHub account" description={preview()
        ? `${preview()!.account} · Private repository · Write access ${preview()!.writeAccess}`
        : "Sign in on the server using the approved GitHub credential helper. Never enter a token here."}>
        <Show when={owner()}>{button("Test connection", () => void run(async () => { await test() }), !config() && !repo().trim())}</Show>
      </ctx.ui.SettingsRow>
    </ctx.ui.SettingsSection>
    <ctx.ui.SettingsSection title="Connect">
      <Show when={owner() && !bound() && preview()?.selection}>
        {(selection) => <ctx.ui.SettingsRow id="kanban-sync-project-choice" title="Shared project"
          description={selection().required ? "Choose which registered project to join." : selection().reason}>
          <Show when={selection().projects.length} fallback={selection().reason}>
            <ctx.ui.Select label="Shared project" value={chosen()} placeholder="Choose a registered project"
              disabled={busy()}
              options={selection().projects.map((project) => ({
                value: project.id,
                label: `${project.name} — ${project.file}` +
                  (project.updatedAt ? ` — updated ${new Date(project.updatedAt).toLocaleString()}` : ""),
              }))}
              onChange={(value) => run(async () => { setChosen(value); setPreview(undefined); await test() })} />
          </Show>
        </ctx.ui.SettingsRow>}
      </Show>
      <ctx.ui.SettingsRow id="kanban-sync-connect" title="Board connection"
        description={preview() ? describe(preview()!) : "Test the target first. Setup keeps a local backup and asks for confirmation."}>
        <Show when={owner()}>
          <Show when={!bound() && preview()}>
            {(plan) => <Show when={!plan().selection?.required || plan().remotePresent}
              fallback={<span>{plan().selection?.reason}</span>}>
              {button(plan().reconnect ? "Reconnect" : plan().remotePresent ? "Join" : "Seed",
                () => void connect(plan().remotePresent ? "join" : "seed"), !!plan().quarantine)}
            </Show>}
          </Show>
          <Show when={config()}>{button(config() && !bound() && !preview() ? "Remove setup entry" : "Disconnect", () => void disconnect())}</Show>
        </Show>
      </ctx.ui.SettingsRow>
    </ctx.ui.SettingsSection>
    <ctx.ui.SettingsSection title="Automatic sync">
      <ctx.ui.SettingsRow id="kanban-sync-interval" title="Check interval">
        <Show when={owner() && config()} fallback={intervals.find((x) => x.value === String(config()?.intervalMs))?.label ?? "Not configured"}>
          <ctx.ui.Select label="Check interval" value={String(config()!.intervalMs)} options={intervals} disabled={busy()}
            onChange={(value) => { const ms = SYNC_INTERVALS.find((preset) => String(preset) === value); if (ms) void change({ intervalMs: ms }) }} />
        </Show>
      </ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-pause" title="Pause automatic sync" description="An update already submitted may still land. Pending edits are kept.">
        <Show when={owner() && config()}>{button(config()?.paused ? "Resume" : "Pause", () => void change({ paused: !config()?.paused }))}</Show>
      </ctx.ui.SettingsRow>
      <Show when={pauseMessage()}>{(text) => <p role="alert">{text()}</p>}</Show>
    </ctx.ui.SettingsSection>
    <ctx.ui.SettingsSection title="Status and recovery">
      <ctx.ui.SettingsRow id="kanban-sync-status" title="Status" description={sync.status()?.message}>
        {sync.status()?.state.replace("-", " ") ?? (sync.unavailable() ? "Unavailable" : "Checking…")}
      </ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-check" title="Last successful check">{when(sync.status()?.lastCheckAt)}</ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-retry" title="Next retry">{when(sync.status()?.nextRetryAt)}</ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-pending" title="Pending changes">{sync.status()?.pending ?? "—"}</ctx.ui.SettingsRow>
      <ctx.ui.SettingsRow id="kanban-sync-conflicts" title="Conflicts" description={`${sync.status()?.conflicts ?? "—"} to review`}>
        <Show when={sync.status()?.conflicts || sync.reviewing()}>
          {button(sync.reviewing() ? "Close conflicts" : "Review conflicts", () => sync.setReviewing(!sync.reviewing()))}
        </Show>
      </ctx.ui.SettingsRow>
      <Show when={owner() && config()}>
        <ctx.ui.SettingsRow id="kanban-sync-now" title="Check for changes">
          {button("Sync now", () => void sync.syncNow(), !bound() || config()?.paused || sync.busy() ||
            sync.status()?.state === "syncing" || sync.status()?.nextRetryAt != null)}
        </ctx.ui.SettingsRow>
      </Show>
    </ctx.ui.SettingsSection>
    <GitHubConflictReview sync={sync} readOnly={!owner()} />
  </>
}

function describe(p: Preview) {
  const { config: c, local, remote, excluded } = p
  return `${c.repo.nameWithOwner} · ${c.branch} · ${c.path}. Local: ${local.cards} cards, ${local.comments} comments. ` +
    (remote ? `Remote: ${remote.cards} cards, ${remote.comments} comments. ` : "No remote document. ") +
    `${p.quarantine} quarantined; excluded ${excluded.sessionLinks} session links, ${excluded.commentSessions} comment sessions and ` +
    `${excluded.notifications} notifications; ${excluded.rewrittenTexts} text entries had local paths rewritten.`
}

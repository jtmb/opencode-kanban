// The GitHub Sync settings page's state and actions (port of src/ui/github-settings.tsx and the status/conflict half
// of src/ui/github-sync.tsx) for the OpenCode 2.6 window. Every call goes to the chosen project's server: the board
// and sync methods (`syncInfo`, `syncPreview`, `syncBind`, ...) and the owner-checked settings methods that replace
// the legacy Desktop main-process IPC (`settingsAccess`, `settingsRead`, `settingsCheckout`, `settingsWrite`,
// `settingsRemove`, `settingsBackup`). The server checks ownership itself, so the legacy window-side `not-sidecar` and
// `not-desktop` checks are gone. sync-page-view.js draws it.
const core = require("./core")
const { errorText } = require("./rpc")

const SERVER_LABEL = (target) => (target.server ? target.server : "This server")

/** "owner/name" from a typed repository or GitHub URL (github-settings.tsx 275). */
const normalizeRepo = (text) => text.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "")
const BAD_BRANCH = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\.$/

function suggestedBoard(preview) {
  return preview && preview.selection ? preview.selection.projects.find((p) => p.id === preview.config.boardId) : undefined
}
function previewTarget(preview) {
  const c = preview.config
  const suggested = suggestedBoard(preview)
  const target = suggested ? `${suggested.name} · ${c.repoLocal ? ".kanban/" : ""}${suggested.file} · ${c.boardId}`
    : c.repoLocal ? `.kanban/boards/ · ${c.boardId}` : c.path
  return `${c.repo.nameWithOwner} · ${c.branch} · ${target}`
}
function describe(p) {
  const { local, remote, excluded } = p
  return `${previewTarget(p)}. Local: ${local.cards} cards, ${local.comments} comments. ` +
    (remote ? `Remote: ${remote.cards} cards, ${remote.comments} comments. ` : "No remote document. ") +
    `${p.quarantine} quarantined; excluded ${excluded.sessionLinks} session links, ${excluded.commentSessions} comment sessions and ` +
    `${excluded.notifications} notifications; ${excluded.rewrittenTexts} text entries had local paths rewritten.`
}

/**
 * options:
 * - Sessions: the window's Sessions service (List, Routed).
 * - rpc(target): `call(method, input)` bound to the target's server and directory.
 * - Dialog: SelectAsync, ConfirmAsync.
 * - toast: { show, success, error }.
 * - editors: { repo, branch }, host editors made in setup.
 * - changed(): redraws; defer(fn): runs fn after the current draw.
 * - actor: the name board edits are recorded under.
 * - isLocal(target): true only when the target's server runs on this computer (Servers.Endpoint(...).sameMachine).
 */
function createSyncPage(options) {
  const Sessions = options.Sessions
  const Dialog = options.Dialog
  const toast = options.toast
  const editors = options.editors
  const changed = options.changed || (() => {})
  const defer = options.defer || ((fn) => fn())
  let revision = 0
  const bump = () => {
    revision++
    changed()
  }
  let choice
  let picking = false
  let pickError
  let project = null
  let visiting = null

  /** One target per server and directory, from the window's sessions (github-settings.tsx 75-86). */
  function targets() {
    const map = new Map()
    const list = Sessions && typeof Sessions.List === "function" ? Sessions.List() : []
    for (const session of list || []) {
      if (!session || !session.id || !session.directory || session.parentId) continue
      const key = `${session.serverId || ""}\n${session.directory}`
      if (!map.has(key)) map.set(key, { key, sessionId: session.id, server: session.serverId || "", directory: session.directory })
    }
    return map
  }
  /** The chosen project, else the routed chat's (the Board shortcut). */
  function target() {
    const all = targets()
    if (choice !== undefined) return all.get(choice)
    const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null
    if (!routed || !routed.directory) return undefined
    return all.get(`${routed.serverId || ""}\n${routed.directory}`) ||
      { key: `${routed.serverId || ""}\n${routed.directory}`, sessionId: routed.id, server: routed.serverId || "", directory: routed.directory }
  }

  function fresh(t) {
    return {
      target: t, token: {}, projectID: undefined, config: undefined, bound: false, retained: false, approvedBranch: undefined,
      access: undefined, chosen: undefined, preview: undefined, message: undefined, pauseMessage: undefined, busy: false,
      useCheckout: false, status: undefined, unavailable: false, syncBusy: false,
      reviewing: false, review: undefined, reviewError: undefined, reviewLoading: false, resolving: false,
    }
  }
  const call = (p, method, input) => options.rpc(p.target)(method, Object.assign({ sessionID: p.target.sessionId }, input || {}))
  const alive = (p) => project === p
  /**
   * The window-side "same machine" gate (plan Q6/K2, legacy `not-same-machine`): owner-only controls and writes only
   * when the project's server runs on this computer. Without a way to tell, the answer is no.
   */
  const local = (t) => (options.isLocal ? options.isLocal(t) === true : false)
  const owner = (p) => !!(p.access && p.access.owner === true) && local(p.target)

  async function readInfo(p) {
    const value = await call(p, "syncInfo")
    if (!alive(p)) return
    if (p.projectID && value.projectID !== p.projectID) throw new Error("The selected project changed.")
    p.projectID = value.projectID
    p.config = value.config
    p.retained = !!value.retained
    p.approvedBranch = !value.config && !value.retained ? value.approvedDataBranch : undefined
    p.bound = !!value.bound
  }
  async function readStatus(p) {
    try {
      const value = await call(p, "syncStatus")
      if (!alive(p)) return
      p.status = value.status
      p.unavailable = false
    } catch (error) {
      if (alive(p)) p.unavailable = true
    }
    bump()
  }
  /** Runs one action at a time; its error goes to the message row (github-settings.tsx `run`). */
  async function run(p, fn, report) {
    if (p.busy || !alive(p)) return
    const say = report || ((text) => { p.message = text })
    p.busy = true
    say(undefined)
    bump()
    try {
      await fn()
    } catch (error) {
      if (alive(p)) say(errorText(error))
    } finally {
      if (alive(p)) {
        p.busy = false
        bump()
      }
    }
  }
  const scope = (p) => ({ projectID: p.projectID })
  function authorized(p) {
    if (!p.projectID || !owner(p) || !alive(p)) throw new Error((p.access && p.access.reason) || "This project is read-only here.")
    return scope(p)
  }
  const verify = (p, result) => {
    if (!alive(p) || !result || result.projectID !== p.projectID) throw new Error("The selected project changed.")
  }

  /** The ownership visit (github-settings.tsx 227-258): the sync info, then the server's access record, then a read. */
  async function visit(p) {
    p.access = undefined
    await readInfo(p)
    if (!alive(p) || !p.projectID) return
    // A server on another computer is read-only here, whatever its access record says; nothing is asked of it.
    if (!local(p.target)) {
      p.access = {
        owner: false,
        code: "not-same-machine",
        reason: core.accessReason("not-same-machine"),
        failed: "server",
        detail: `${p.target.server || "this window's server"} is not on this computer`,
      }
      return
    }
    let result
    try {
      result = await call(p, "settingsAccess", scope(p))
    } catch (error) {
      if (!alive(p)) return
      const detail = errorText(error)
      p.access = { owner: false, code: "host-unavailable", reason: core.accessReason("host-unavailable"), failed: "rpc", detail }
      p.message = `Could not check Kanban sync access: ${detail}`
      return
    }
    if (!alive(p)) return
    if (result.owner) await call(p, "settingsRead", scope(p))
    if (alive(p)) p.access = result
  }

  async function test(p) {
    authorized(p)
    p.preview = undefined
    let draft
    const dataBranch = p.approvedBranch
    if (!p.config && dataBranch) {
      draft = Object.assign({ repository: "", branch: dataBranch }, p.chosen ? { boardId: p.chosen } : {})
    } else if (!p.config) {
      const repository = normalizeRepo(editors.repo.Text())
      if (repository.length > 512 || !core.repoName.test(repository)) throw new Error("Enter owner/name or a GitHub repository URL without credentials.")
      draft = Object.assign({ repository, branch: editors.branch.Text().trim() }, p.chosen ? { boardId: p.chosen } : {})
      if (draft.branch.length > 512 || BAD_BRANCH.test(draft.branch)) throw new Error("Enter a valid Git branch.")
    }
    let result
    try {
      result = await call(p, "syncPreview", draft ? { draft } : {})
    } catch (error) {
      // A failed preview hides the picker; drop its old choice so a retest rediscovers the registrations.
      p.chosen = undefined
      throw error
    }
    verify(p, result)
    if (dataBranch && (!result.preview.config.repoLocal || result.preview.config.branch !== dataBranch)) {
      throw new Error("The approved repository-local destination changed. Check the project again.")
    }
    p.preview = result.preview
    return result.preview
  }

  async function save(p, next) {
    const result = await call(p, "settingsWrite", Object.assign({}, authorized(p), { config: Object.assign({}, next, { mode: next.mode || "join" }) }))
    if (!result || result.saved !== true) throw new Error("The server did not confirm the settings write.")
  }

  const preparing = (p) => owner(p) && !p.config && !p.retained && !p.approvedBranch && p.useCheckout

  async function reviewCheckout(p) {
    const base = authorized(p)
    const repository = normalizeRepo(editors.repo.Text())
    if (!core.repoName.test(repository) || repository.length > 512) throw new Error("Enter the private GitHub repository as owner/name.")
    const input = Object.assign({}, base, { repository })
    let expected = await call(p, "settingsCheckout", input)
    if (!alive(p)) return
    const plan = expected.preparation
    if (plan) {
      const confirmed = await Dialog.ConfirmAsync({
        title: "Prepare storage for Kanban?",
        body: [
          `${expected.checkout} · ${expected.nameWithOwner} (repository ${expected.id}).`,
          plan.exclude && "Add /.kanban/ to this checkout’s local Git exclusions (.git/info/exclude).",
          plan.createBranch && `Create kanban/data on GitHub with only an empty board index, separate from ${plan.defaultBranch} and its history.`,
          "These changes remain if you cancel later. No board will be published or joined.",
        ].filter(Boolean).join(" "),
        confirmLabel: "Prepare storage",
      })
      if (!confirmed || !alive(p)) return
      await readInfo(p)
      if (!alive(p)) return
      if (!preparing(p)) throw new Error("The project connection changed. Review its settings again.")
      expected = await call(p, "settingsCheckout", Object.assign({}, input, { expected, prepare: true }))
      if (!alive(p)) return
      if (expected.preparation) throw new Error("Storage is not ready. Review checkout again.")
    }
    const ok = await Dialog.ConfirmAsync({
      title: "Approve this checkout for Kanban?",
      body: `Keep an ignored .kanban/ copy of the saved board in ${expected.checkout}. ` +
        `Allow ${expected.nameWithOwner} (repository ${expected.id}) · kanban/data for this project. ` +
        "This saves a local approval only. Joining or publishing requires separate confirmation.",
      confirmLabel: "Approve checkout",
    })
    if (!ok || !alive(p)) return
    await readInfo(p)
    if (!alive(p)) return
    if (!preparing(p)) throw new Error("The project connection changed. Review its settings again.")
    await call(p, "settingsCheckout", Object.assign({}, input, { expected }))
    if (!alive(p)) return
    await readInfo(p)
    if (!alive(p)) return
    if (p.approvedBranch !== "kanban/data") throw new Error("The server could not activate this approval. Check the project and its retained history.")
    await test(p)
  }

  const page = {
    async hookPermissions(kind, key) {
      const p = project
      if (!p || !owner(p) || p.hookBusy) return
      p.hookBusy = true
      p.hookError = ""
      bump()
      try {
        const input = authorized(p)
        if (kind) {
          const current = p.permissions
          const list = current[kind]
          const remove = list.includes(key)
          const next = remove ? list.filter(v => v !== key) : list.concat([key])
          const ok = await Dialog.ConfirmAsync({
            title: remove ? "Revoke hook permission?" : "Allow hook actions?",
            body: `Project ${p.projectID}\n${key}\nThis applies to all current and future hooks on this board.`,
            confirmLabel: remove ? "Revoke" : "Allow",
          })
          if (!ok || !alive(p) || !owner(p)) return
          input.change = JSON.stringify({ revision: current.revision,
            grants: kind === "grants" ? next : current.grants,
            destinations: kind === "destinations" ? next : current.destinations })
        }
        const reply = await call(p, "hookPermissions", input)
        if (alive(p)) p.permissions = JSON.parse(reply.result)
      } catch (error) {
        p.hookError = errorText(error)
        p.permissions = null
      } finally { p.hookBusy = false; bump() }
    },
    editors,
    targets,
    target,
    project: () => project,
    picking: () => picking,
    pickError: () => pickError,
    owner: () => !!project && owner(project),
    preparing: () => !!project && preparing(project),
    fresh: () => !!project && owner(project) && !project.config && !project.retained && !project.approvedBranch,
    /** The page state (github-settings-state.ts pageState). */
    state() {
      if (!project) return "no-project"
      return core.pageState({
        target: true, busy: project.busy, access: project.access, message: project.message, config: project.config,
        bound: project.bound, preview: project.preview, status: project.status,
      })
    },
    /** Called while drawing: a new target starts its visit after the draw. */
    sync() {
      const t = target()
      const key = t ? `${t.key}\n${t.sessionId}` : ""
      if (visiting === key) return
      visiting = key
      defer(() => {
        project = t ? fresh(t) : null
        editors.repo.SetText("")
        editors.branch.SetText("")
        bump()
        if (!project) return
        const p = project
        run(p, () => visit(p))
        readStatus(p)
      })
    },
    async pick() {
      const all = targets()
      if (picking || !all.size) return
      picking = true
      pickError = undefined
      bump()
      try {
        const selected = await Dialog.SelectAsync({
          title: "OpenCode project",
          placeholder: "Search projects",
          options: Array.from(all.values()).map((t) => ({ value: t.key, label: core.projectName(t.directory), description: `${SERVER_LABEL(t)} · ${t.directory}` })),
        })
        // A cancelled picker keeps the current target and calls nothing.
        if (selected && all.has(selected)) choice = selected
      } catch (error) {
        pickError = `Could not open the project picker: ${errorText(error)}`
      } finally {
        picking = false
        bump()
      }
    },
    retry() {
      const p = project
      if (p) run(p, () => visit(p))
    },
    setUseCheckout(on) {
      const p = project
      if (!p) return
      p.useCheckout = !!on
      editors.branch.SetText("")
      page.edited()
    },
    /** Typing in the repository or branch drops the preview and the shared-project choice. */
    edited() {
      const p = project
      if (!p) return
      p.preview = undefined
      p.chosen = undefined
      bump()
    },
    testOrReview() {
      const p = project
      if (p) return run(p, async () => { if (preparing(p)) await reviewCheckout(p); else await test(p) })
    },
    choose(boardId) {
      const p = project
      if (!p || typeof boardId !== "string") return
      return run(p, async () => {
        p.chosen = boardId
        p.preview = undefined
        await test(p)
      })
    },
    /** Interval or pause: a settings write, a reload and a re-read (github-settings.tsx 344-355). */
    change(patch) {
      const p = project
      if (!p) return
      const pausing = patch.paused !== undefined
      return run(p, async () => {
        if (!p.config) return
        await save(p, Object.assign({}, p.config, patch))
        if (!alive(p)) return
        verify(p, await call(p, "syncReload"))
        await readInfo(p)
        if (pausing && alive(p) && (p.config && p.config.paused) !== patch.paused) throw new Error("The server still reports the previous pause setting.")
      }, pausing ? (text) => { p.pauseMessage = text ? `Could not ${patch.paused ? "pause" : "resume"} automatic sync: ${text}` : undefined } : undefined)
    },
    setInterval(value) {
      const ms = core.SYNC_INTERVALS.find((preset) => String(preset) === value)
      if (ms) return page.change({ intervalMs: ms })
    },
    /** Seed, join or reconnect (github-settings.tsx 356-391). */
    connect() {
      const p = project
      if (!p) return
      const mode = p.preview && p.preview.remotePresent ? "join" : "seed"
      return run(p, async () => {
        const savedScope = authorized(p)
        const initial = p.preview
        const shown = initial && initial.config
        const ready = await test(p)
        if (ready.selection && ready.selection.required) throw new Error("Choose a shared project before connecting.")
        // A new Seed gets a fresh ID on each preview. Join must keep its exact ID.
        if (!initial || !shown || shown.repo.id !== ready.config.repo.id || shown.branch !== ready.config.branch ||
            shown.path !== ready.config.path || shown.repoLocal !== ready.config.repoLocal ||
            (mode === "join" && (shown.boardId !== ready.config.boardId ||
              (suggestedBoard(initial) || {}).file !== (suggestedBoard(ready) || {}).file))) {
          throw new Error("The shared board changed. Review the new target before connecting.")
        }
        if (ready.quarantine) throw new Error("Some local data is quarantined. Review it before connecting.")
        if (ready.remotePresent !== (mode === "join")) throw new Error("The remote document does not match the chosen action.")
        if (mode === "seed" && ready.writeAccess !== "verified") throw new Error("GitHub write permission was not verified.")
        const board = await call(p, "read")
        verify(p, board)
        const version = board.doc === null ? 0 : board.version
        if (version !== ready.version) throw new Error("The local board changed. Preview the connection again.")
        const backup = await call(p, "settingsBackup", Object.assign({}, savedScope, { doc: board.doc || core.encodeBoard(core.emptyBoard()), version }))
        if (!alive(p)) return
        const title = ready.reconnect ? "Reconnect to the shared board?" : mode === "seed" ? "Seed from this board?" : "Join the shared board?"
        const action = ready.reconnect ? "Resume the saved history and pending changes."
          : mode === "seed" ? "Publish the shared fields from this board. Task text stays in GitHub history."
          : ready.localEmpty ? "Download the shared board; do not upload the local board."
          : "Replace this local board with the shared board. The original remains in the backup."
        const ok = await Dialog.ConfirmAsync({
          title,
          body: `${describe(ready)} ${action} Local backup: ${backup.backup}.`,
          confirmLabel: ready.reconnect ? "Reconnect" : mode === "seed" ? "Seed" : "Join",
          destructive: !ready.reconnect,
        })
        if (!ok || !alive(p)) return
        if (!p.config) await save(p, Object.assign({}, ready.config, { paused: false, mode, approval: { head: ready.head, version } }))
        if (!alive(p)) return
        await readInfo(p)
        verify(p, await call(p, "syncBind"))
        await readInfo(p)
      })
    },
    /** Disconnect or remove the setup entry (github-settings.tsx 392-402). */
    disconnect() {
      const p = project
      if (!p) return
      return run(p, async () => {
        const selected = authorized(p)
        const ok = await Dialog.ConfirmAsync({
          title: "Disconnect GitHub Sync?",
          body: "Keep the local board, pending changes and backups. GitHub history stays intact. An update already submitted may still land.",
          confirmLabel: "Disconnect",
          destructive: true,
        })
        if (!ok || !alive(p)) return
        await call(p, "settingsRemove", selected)
        if (!alive(p)) return
        verify(p, await call(p, "syncDisconnect"))
        p.preview = undefined
        await readInfo(p)
      })
    },

    // ── Status, Sync now and conflicts (github-sync.tsx 14-109) ──
    /** A `syncChanged` event: the status of this page's project. */
    onSyncChanged(data) {
      const p = project
      if (!p || !data || data.projectID !== p.projectID || !data.status) return
      p.status = data.status
      p.unavailable = false
      if (p.reviewing) page.loadReview()
      bump()
    },
    async syncNow() {
      const p = project
      if (!p || p.syncBusy) return
      p.syncBusy = true
      bump()
      try {
        const result = await call(p, "syncNow")
        if (alive(p)) {
          p.status = result.status
          toast.show({ title: result.status.state === "paused" || result.status.nextRetryAt !== null ? "Sync is waiting" : "Sync requested" })
        }
      } catch (error) {
        if (alive(p)) toast.show({ variant: "error", title: "Could not request sync" })
      } finally {
        if (alive(p)) {
          p.syncBusy = false
          bump()
        }
      }
    },
    setReviewing(on) {
      const p = project
      if (!p) return
      p.reviewing = !!on
      bump()
      if (p.reviewing) page.loadReview()
    },
    async loadReview() {
      const p = project
      if (!p) return
      p.reviewLoading = true
      p.reviewError = undefined
      bump()
      try {
        const review = await call(p, "syncConflicts")
        if (alive(p)) p.review = review
      } catch (error) {
        if (alive(p)) p.reviewError = "Could not load conflicts."
      } finally {
        if (alive(p)) {
          p.reviewLoading = false
          bump()
        }
      }
    },
    async resolve(id, action) {
      const p = project
      if (!p || p.resolving || !p.review) return
      p.resolving = true
      p.reviewError = undefined
      bump()
      try {
        await call(p, "mutate", { op: { version: p.review.version, actor: options.actor || "me", change: { kind: "resolveSyncConflict", id, action } } })
        if (alive(p)) page.loadReview()
      } catch (error) {
        if (alive(p)) p.reviewError = "Could not resolve this conflict. Refresh the list and try again."
      } finally {
        if (alive(p)) {
          p.resolving = false
          bump()
        }
      }
    },
    /** What the page draws that can change: its own state, the two fields, the projects and the routed chat. */
    version() {
      const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null
      return [revision, editors.repo.Version(), editors.branch.Version(), Array.from(targets().keys()).join("|"), routed ? routed.id : ""].join("\n")
    },
  }
  // Typing a repository or branch drops a stale preview and choice (github-settings.tsx 404 `edit`).
  editors.repo.Changed.Connect(() => page.edited())
  editors.branch.Changed.Connect(() => page.edited())
  return page
}

module.exports = { createSyncPage, describe, normalizeRepo, previewTarget, suggestedBoard }

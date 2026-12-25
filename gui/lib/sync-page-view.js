// Draws the GitHub Sync settings page (port of the JSX in src/ui/github-settings.tsx and the conflict review in
// src/ui/github-sync.tsx) from sync-page.js. Settings rows take plain-text descriptions in 2.6, so text a person or
// the server wrote is passed as a description, never as a text pattern.
const ui = require("@opencode/ui")
const core = require("./core")
const { previewTarget } = require("./sync-page")

const INTERVALS = core.SYNC_INTERVALS.map((ms, i) => ({ value: String(ms), label: ["15 seconds", "30 seconds", "1 minute", "2 minutes", "5 minutes"][i] }))
const PAGE_COPY = {
  "no-project": ["Choose a project", "Open a session in the project, then choose it here or use the Board shortcut."],
  checking: ["Checking access", "Checking who can change sync settings…"],
  "check-failed": ["Could not check access", "Check again or choose a different project."],
  "read-only": ["Read-only", "Check again or choose a project you can change on this computer."],
  "not-configured": ["Not connected", "Enter the private repository, then test the connection."],
  "preview-needs-selection": ["Shared project needed", "Choose which shared project to join."],
  "preview-quarantined": ["Local data needs review", "Review the quarantined data, then test again."],
  "preview-seed-unverified": ["Write access not verified", "Check GitHub permissions, then test again."],
  "preview-ready": ["Ready to connect", "Review the preview, then connect. Kanban keeps a local backup and asks for confirmation."],
  "configured-unbound": ["Setup saved", "Test the saved connection to finish setup, or remove the setup entry."],
  connected: ["Connected", "Automatic sync checks for changes. Use Sync now to request a check."],
  paused: ["Automatic sync paused", "Resume automatic sync to send and receive changes."],
}
/** Why Connect is disabled, by page state (github-settings.tsx connectReason); preview-ready has none. */
const CONNECT_REASONS = {
  "preview-needs-selection": "Choose a shared project first",
  "preview-quarantined": "Some local data is quarantined. Review it before connecting.",
  "preview-seed-unverified": "GitHub write permission was not verified.",
  "preview-ready": undefined,
}
const WORKER = { off: "Not connected", connected: "Connected", syncing: "Syncing", paused: "Paused", "needs-attention": "Needs attention", error: "Error" }
const clock = (time) => new Date(time).toISOString().replace("T", " ").slice(0, 16) + " UTC"
const when = (time) => (time == null ? "Not yet" : clock(time))
const reviewCount = (count) => `${count} ${count === 1 ? "conflict" : "conflicts"} to review`
const value = (key, text) => ui.text("{1}", { key, size: 13, weight: 440, color: "text-weak" }, String(text))
const row = (id, title, description, control) => ui.settingsRow(Object.assign({ key: id, id, title }, description ? { description } : {}), control || null)
const afterConnection = (key) => row(key, "Available after the board is connected")

function statusSection(page, state) {
  const p = page.project()
  const copy = PAGE_COPY[state]
  const access = p && p.access
  const retryVisible = state === "read-only" || state === "check-failed"
  const conflicts = p && p.status ? p.status.conflicts : 0
  const reviewVisible = !!p && (page.owner() || state === "read-only") && (!!conflicts || p.reviewing)
  const rows = [
    row("kanban-sync-state", copy[0], `${access && access.owner === false ? `${access.reason} ` : ""}${copy[1]}`,
      retryVisible && p && !p.busy ? ui.button({ key: "check-again", text: "Check again", variant: "ghost", onPress: () => page.retry() }) : null),
  ]
  if (p && p.message) rows.push(row("kanban-sync-message", "Sync settings message", p.message))
  if (state === "read-only" && access) rows.push(row("kanban-sync-access", "Access details", `${access.code} · ${access.failed || "check"}: ${access.detail || "no values recorded"}`))
  if (reviewVisible) {
    rows.push(row("kanban-sync-conflicts", "Conflicts", reviewCount(conflicts),
      ui.button({ key: "review-conflicts", text: p.reviewing ? "Close conflicts" : "Review conflicts", variant: "ghost", onPress: () => page.setReviewing(!p.reviewing) })))
  }
  return ui.settingsList({ key: "status", title: "Status" }, rows)
}

function projectSection(page) {
  const t = page.target()
  const all = page.targets()
  return ui.settingsList({ key: "project", title: "Project" }, [
    row("kanban-sync-project", "OpenCode project", t ? `Only the selected project's board can be changed. ${t.directory}` : "Only the selected project's board can be changed.",
      ui.button({ key: "pick-project", text: t ? core.projectName(t.directory) : "Choose a project", icon: "chevron-down", variant: "ghost", disabled: !all.size || page.picking(), onPress: () => page.pick() })),
    row("kanban-sync-server", "Server", null, value("server", t ? (t.server || "This server") : "No project selected")),
    page.pickError() ? row("kanban-sync-pick-error", "Project picker", page.pickError()) : null,
  ])
}

function conflictReview(page) {
  const p = page.project()
  if (!p || !p.reviewing) return null
  const readOnly = !page.owner()
  const rows = []
  if (p.reviewLoading && !p.review) rows.push(row("conflicts-loading", "Loading conflicts."))
  if (p.reviewError) {
    rows.push(row("conflicts-error", "Conflicts", p.reviewError, ui.button({ key: "refresh-conflicts", text: "Refresh conflicts", variant: "ghost", onPress: () => page.loadReview() })))
  }
  const list = p.review ? p.review.conflicts : []
  if (p.review && !list.length) rows.push(row("conflicts-empty", "No conflicts to review."))
  const cut = (v) => {
    const text = typeof v === "string" ? v : JSON.stringify(v)
    return text && text.length > 500 ? `${text.slice(0, 500)}…` : String(text)
  }
  for (const c of list) {
    rows.push(row(`conflict:${c.id}`, `${c.entity.kind} · ${c.field} · ${c.actor}`, `${c.reason} Kept: ${cut(c.kept)} Attempted: ${cut(c.attempted)}`,
      readOnly ? null : ui.row({ key: "actions", gap: 6 }, [
        ui.button({ key: "keep", text: "Keep", size: "small", variant: "ghost", disabled: p.resolving, onPress: () => page.resolve(c.id, "keep") }),
        ui.button({ key: "reapply", text: "Reapply", size: "small", variant: "ghost", disabled: p.resolving || !c.canReapply, onPress: () => page.resolve(c.id, "reapply") }),
      ])))
  }
  return ui.settingsList({ key: "conflicts", title: "Sync conflicts" }, rows)
}

function connectionSection(page, state) {
  const p = page.project()
  const owner = page.owner()
  const preparing = page.preparing()
  const hasPreview = state.indexOf("preview-") === 0
  const busy = p.busy
  const testReason = busy ? "Working…" : !p.config && !p.approvedBranch && !page.editors.repo.Text().trim() ? "Enter a repository first" : undefined
  const rows = []
  if (page.fresh()) {
    rows.push(row("kanban-sync-storage", "Board storage", p.useCheckout ? "Open the Git root. Review checkout will show any local Git exclusion or private data branch needed before approval." : null,
      ui.select({ key: "storage", label: "Board storage", disabled: busy, value: p.useCheckout ? "checkout" : "dedicated",
        options: [{ value: "dedicated", label: "Dedicated board repository" }, { value: "checkout", label: "Repository-local .kanban/" }],
        onChange: (event) => page.setUseCheckout(event && event.value === "checkout") })))
  }
  const repoText = (p.config && p.config.repo.nameWithOwner) ||
    (p.approvedBranch ? (p.preview && p.preview.config.repo.nameWithOwner) || "Approved for this checkout" : "Not configured")
  rows.push(row("kanban-sync-repo", "Repository",
    preparing || p.approvedBranch || (p.config && p.config.repoLocal) ? "Board data is stored under .kanban/ on a separate branch." : "A private GitHub repository dedicated to board data.",
    owner && !p.config && !p.approvedBranch
      ? ui.field({ key: "repo-field", editor: page.editors.repo, label: "GitHub repository", placeholder: "owner/repository", disabled: busy })
      : value("repo", repoText)))
  rows.push(row("kanban-sync-branch", "Branch", null,
    owner && !p.config && !p.approvedBranch && !preparing
      ? ui.field({ key: "branch-field", editor: page.editors.branch, label: "Git branch", placeholder: "Repository default", disabled: busy })
      : value("branch", (p.config && p.config.branch) || p.approvedBranch || (preparing ? "kanban/data" : "Not configured"))))
  const account = hasPreview && p.preview
    ? `${p.preview.account} · Private repository · Write access ${p.preview.writeAccess === "verified" ? "verified" : "not verified"}`
    : "Sign in on the server using the approved GitHub credential helper. Never enter a token here."
  rows.push(row("kanban-sync-test", "GitHub account", owner && !p.bound && testReason ? `${account} ${testReason}` : account,
    owner && !p.bound
      ? ui.button({ key: "test", text: busy ? "Working…" : preparing ? "Review checkout" : "Test connection", variant: hasPreview ? "neutral" : "contrast", disabled: !!testReason, onPress: () => page.testOrReview() })
      : null))
  return ui.settingsList({ key: "connection", title: "Connection" }, rows)
}

function connectSection(page, state) {
  const p = page.project()
  if (!page.owner()) return null
  const hasPreview = state.indexOf("preview-") === 0
  const rows = []
  const selection = hasPreview && p.preview && p.preview.selection
  if (selection) {
    rows.push(row("kanban-sync-project-choice", "Shared project", selection.required ? "Choose which registered project to join." : selection.reason,
      selection.required && selection.projects.length
        ? ui.select({ key: "shared-project", label: "Shared project", value: p.chosen, placeholder: "Choose a registered project", disabled: p.busy,
          options: selection.projects.map((project) => ({ value: project.id, label: `${project.name} — ${project.file}${project.updatedAt ? ` — updated ${project.updatedAt.slice(0, 10)}` : ""}` })),
          onChange: (event) => page.choose(event && event.value) })
        : null))
  }
  const reason = p.busy ? "Working…" : Object.prototype.hasOwnProperty.call(CONNECT_REASONS, state) ? CONNECT_REASONS[state] : "Test the connection first"
  const label = state === "preview-needs-selection" || !p.preview ? "Connect"
    : state === "preview-seed-unverified" ? "Seed"
    : p.preview.reconnect ? "Reconnect" : p.preview.remotePresent ? "Join" : "Seed"
  rows.push(row("kanban-sync-connect", "Board connection",
    p.bound ? (p.busy ? "Working…" : "This board is linked to GitHub.") : reason || "Kanban keeps a local backup and asks for confirmation.",
    ui.row({ key: "connect-actions", gap: 6 }, [
      p.bound ? null : ui.button({ key: "connect-button", text: label, variant: state === "preview-ready" ? "contrast" : "neutral", disabled: !!reason, onPress: () => page.connect() }),
      p.config ? ui.button({ key: "disconnect", text: p.bound ? "Disconnect" : "Remove setup entry", variant: "ghost", disabled: p.busy, onPress: () => page.disconnect() }) : null,
    ])))
  if (hasPreview && p.preview) {
    const pv = p.preview
    const counts = (v) => `${v.cards} cards, ${v.comments} comments`
    const ex = pv.excluded
    rows.push(
      row("preview-target", "Target", previewTarget(pv)),
      row("preview-local", "Local", counts(pv.local)),
      row("preview-remote", "Remote", pv.remote ? counts(pv.remote) : "No remote document"),
      row("preview-quarantined", "Quarantined", String(pv.quarantine)),
      row("preview-excluded", "Excluded", `${ex.sessionLinks} session links, ${ex.commentSessions} comment sessions, ${ex.notifications} notifications`),
      row("preview-rewritten", "Rewritten paths", String(ex.rewrittenTexts)),
    )
  }
  return ui.settingsList({ key: "connect", title: "Connect" }, rows)
}

function automaticSection(page, state) {
  const p = page.project()
  if (!p || !p.config) return ui.settingsList({ key: "automatic", title: "Automatic sync" }, [afterConnection("automatic-after")])
  const active = state === "connected" || state === "paused"
  const interval = INTERVALS.find((x) => x.value === String(p.config.intervalMs))
  return ui.settingsList({ key: "automatic", title: "Automatic sync" }, [
    row("kanban-sync-interval", "Check interval", null, active
      ? ui.select({ key: "interval", label: "Check interval", value: String(p.config.intervalMs), options: INTERVALS, disabled: p.busy, onChange: (event) => page.setInterval(event && event.value) })
      : value("interval", interval ? interval.label : "Unavailable")),
    active
      ? row("kanban-sync-pause", "Pause automatic sync", "An update already submitted may still land. Pending edits are kept.",
        ui.button({ key: "pause", text: state === "paused" ? "Resume" : "Pause", variant: state === "paused" ? "contrast" : "neutral", disabled: p.busy, onPress: () => page.change({ paused: state !== "paused" }) }))
      : null,
    p.pauseMessage ? row("kanban-sync-pause-message", "Automatic sync message", p.pauseMessage) : null,
  ])
}

function recoverySection(page, state) {
  const p = page.project()
  if (!p || !p.config) return ui.settingsList({ key: "recovery", title: "Status and recovery" }, [afterConnection("recovery-after")])
  const s = p.status
  const retry = s && s.nextRetryAt != null ? `Waiting to retry at ${clock(s.nextRetryAt)}` : undefined
  const active = state === "connected" || state === "paused"
  const conflicts = s ? s.conflicts : 0
  const reviewVisible = (page.owner() || state === "read-only") && (!!conflicts || p.reviewing)
  const syncReason = state === "paused" ? "Resume automatic sync first" : s && s.state === "syncing" ? "Syncing…" : retry || (p.busy || p.syncBusy ? "Working…" : undefined)
  return ui.settingsList({ key: "recovery", title: "Status and recovery" }, [
    row("kanban-sync-status", "Status", s && s.message ? s.message : null, value("worker", s ? WORKER[s.state] : p.unavailable ? "Unavailable" : "Checking…")),
    row("kanban-sync-check", "Last successful check", null, value("last-check", when(s && s.lastCheckAt))),
    row("kanban-sync-retry", "Next retry", null, value("next-retry", retry || "None scheduled")),
    row("kanban-sync-pending", "Pending changes", null, value("pending", s ? s.pending : "Checking…")),
    reviewVisible ? null : row("kanban-sync-conflict-count", "Conflicts", null, value("conflict-count", s ? reviewCount(s.conflicts) : "Checking…")),
    active
      ? row("kanban-sync-now", "Check for changes", syncReason || null,
        ui.button({ key: "sync-now", text: p.syncBusy ? "Requesting…" : "Sync now", variant: state === "connected" ? "contrast" : "neutral", disabled: !!syncReason, onPress: () => page.syncNow() }))
      : null,
  ])
}

function hookSection(page, p) {
  if (!page.owner()) return null
  const data = p.permissions
  const rows = [row("kanban-hook-permissions", "Board hook permissions",
    p.hookError || "What this board's hooks may do. Each permission applies to all its current and future hooks.",
    ui.button({ key: "load-grants", text: p.hookBusy ? "Working…" : data ? "Refresh" : "Manage",
      variant: "neutral", disabled: !!p.hookBusy, onPress: () => page.hookPermissions() }))]
  if (data) {
    const permission = (kind, key, id, title) => {
      const allowed = data[kind].includes(key)
      rows.push(permissionRow(page, p, kind, key, id, title, allowed ? "Allowed" : "Off"))
    }
    const grants = { starter: "Default agents", comment: "Add comments", move: "Move cards", "set-field": "Edit fields",
      "create-subtask": "Create subtasks", notify: "Inbox notifications", "run-agent": "Run agents" }
    for (const key of Object.keys(grants)) permission("grants", key, `grant-${key}`, grants[key])
  }
  return ui.settingsList({ key: "hook-permissions", title: "Hooks" }, rows)
}

/** One Allow or Revoke. Every one is the owner's own press and confirmation. */
function permissionRow(page, p, kind, key, id, title, description, noun = "") {
  const allowed = p.permissions[kind].includes(key)
  return row(id, title, description,
    ui.button({ key: `toggle-${id}`, text: `${allowed ? "Revoke" : "Allow"}${noun}`, variant: "neutral",
      disabled: !!p.hookBusy, onPress: () => page.hookPermissions(kind, key) }))
}

/** A webhook needs two permissions, so each address says what the pair comes to before either is confirmed. */
function webhookState(action, destination) {
  if (action && destination) return "Both allowed. Hooks can send here."
  if (action) return "Destination not allowed. Nothing is sent here."
  return destination ? "Action off. This destination is allowed, but nothing is sent." : "Action off, and destination not allowed."
}

function webhookSection(page, p) {
  const data = p.permissions
  if (!page.owner() || !data) return null
  const action = data.grants.includes("webhook")
  const urls = Array.from(new Set(data.destinations.concat(data.candidates)))
  return ui.settingsList({ key: "webhook-permissions", title: "HTTPS webhooks" }, [
    permissionRow(page, p, "grants", "webhook", "grant-webhook", "Send HTTPS webhooks",
      `${action ? "Allowed" : "Action off"}. Each address below also needs its own permission. Only the event, card ID and delivery ID are sent.`, " action"),
  ].concat(urls.length
    ? urls.map((url, i) => permissionRow(page, p, "destinations", url, `destination-${i}`, url, webhookState(action, data.destinations.includes(url)), " destination"))
    : [row("destination-none", "No destinations", "The address of a hook's HTTPS webhook action appears here once the hook is saved.")]))
}

/** The whole page. page: sync-page.js createSyncPage. */
function syncPageView(page) {
  page.sync()
  const state = page.state()
  const p = page.project()
  const sections = [statusSection(page, state), projectSection(page)]
  if (p) {
    sections.push(hookSection(page, p), webhookSection(page, p))
    sections.push(conflictReview(page), connectionSection(page, state), connectSection(page, state), automaticSection(page, state), recoverySection(page, state))
  } else {
    sections.push(
      ui.settingsList({ key: "automatic", title: "Automatic sync" }, [afterConnection("automatic-after")]),
      ui.settingsList({ key: "recovery", title: "Status and recovery" }, [afterConnection("recovery-after")]),
    )
  }
  return ui.col({ key: "github-sync", gap: 16 }, [
    ui.text("Share this project's Kanban board through an existing private GitHub repository.", { key: "page-description", size: 13, weight: 440, color: "text-weak" }),
  ].concat(sections))
}

module.exports = { PAGE_COPY, syncPageView }

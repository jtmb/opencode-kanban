// The side-panel root: header bar, view tabs, and the board / list / timeline / detail / settings / inbox screens.
import { Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { assignees, findCard, SWIMLANE_LABEL, type Swimlane } from "../board"
import { ISSUE_TYPES, ISSUE_TYPE_LABEL, PRIORITIES, PRIORITY_LABEL } from "../model"
import { unread } from "../notifications"
import { locationKey, projectLocation, projectName, sessionDirectory, type Prefs, type ProjectLocation, type View } from "../store"
import { useSwarm } from "../swarm-contract"
import { BoardView } from "./board"
import { createController, errorText } from "./controller"
import { openCreateDialog } from "./create"
import { GitHubSyncControl, useGitHubSync } from "./github-sync"
import type { SettingsTarget } from "./github-settings"
import { CardDetail } from "./detail"
import { InboxView } from "./inbox"
import { PanelLayoutProvider, usePanelLayout } from "./layout"
import { ListView } from "./list"
import { openQuickFind } from "./quickfind"
import { SettingsView } from "./settings"
import { EmptyState, ErrorNotice, HeaderBar, Styles, TabStrip, font, muted } from "./theme"
import { TimelineView } from "./timeline"
import { AllBoards } from "./swarm"

export type Request = { nonce: number; kind: "create" | "open" | "find"; value?: string; consumed?: boolean }

const VIEWS: readonly { id: View; label: string }[] = [
  { id: "board", label: "Board" },
  { id: "list", label: "List" },
  { id: "timeline", label: "Timeline" },
]

export function BoardPanel(props: {
  ctx: any
  session: () => any
  user: string
  prefs: Accessor<Prefs>
  setPrefs: (update: (prefs: Prefs) => Prefs) => void
  request: Accessor<Request>
  consume: () => void
  openGitHubSettings: (target: SettingsTarget) => void
}) {
  const ctx = props.ctx
  const source = createMemo(
    () => {
      const session = props.session()
      return session ? projectLocation(session) : undefined
    },
    undefined,
    { equals: (a, b) => a?.server === b?.server && a?.directory === b?.directory },
  )
  const own = createMemo(() => {
    const session = props.session()
    return session ? sessionDirectory(session) : undefined
  })
  const swarm = useSwarm(ctx)
  const [override, setOverride] = createSignal<{ location: ProjectLocation; sessionID: string; directory: string }>()
  const [allBoards, setAllBoards] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal(false)
  const activeOverride = () => swarm() ? override() : undefined
  const location = createMemo(() => activeOverride()?.location ?? source())
  const destination = () => activeOverride()?.directory ?? own()
  const refresh = async () => {
    const active = swarm()
    if (!active || refreshing()) return
    setRefreshing(true)
    try { await active.refreshProjects() }
    catch { ctx.toast.show({ variant: "error", title: "Could not refresh projects" }) }
    finally { setRefreshing(false) }
  }
  createEffect(on(swarm, (value) => {
    if (value) void refresh()
    else {
      setOverride(undefined)
      setAllBoards(false)
    }
  }))
  const c = createController(ctx, location, () => activeOverride()?.sessionID ?? props.session()?.id, props.user, true, destination)
  const githubSync = useGitHubSync(c, location, destination)
  const [bulk, setBulk] = createSignal(false)
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const open = (id: string) => c.setScreen({ kind: "detail", cardId: id })
  const back = () => c.setScreen({ kind: "main" })
  let selection = 0
  onCleanup(() => { selection++ })
  const selectBoard = (next?: { location: ProjectLocation; sessionID: string; directory?: string }) => {
    selection++
    setOverride(next && { location: next.location, sessionID: next.sessionID, directory: next.directory ?? next.location.directory })
    setAllBoards(false)
    setBulk(false)
    setSelected(new Set<string>())
    c.setFilters(() => ({}))
    back()
  }
  const selectProject = async (next: ProjectLocation) => {
    const ticket = ++selection
    const home = source()
    if (home && locationKey(home) === locationKey(next)) return selectBoard()
    try {
      const project = swarm()?.projects(next.server).find((item) =>
        locationKey({ server: item.node, directory: item.worktree }) === locationKey(next),
      )
      if (!project) throw new Error("That project is no longer listed.")
      const listed = await ctx.servers.get(next.server)?.client?.session.list(
        project.id === "global" ? { directory: next.directory, limit: 1 } : { project: project.id, limit: 1 },
      )
      if (ticket !== selection || !swarm()) return
      const session = listed?.data?.[0]
      if (!session || session.projectID !== project.id || (project.id === "global" &&
        locationKey({ server: next.server, directory: session.location.directory }) !== locationKey(next))) {
        throw new Error("Open a session in that project before opening its board.")
      }
      selectBoard({ location: next, sessionID: session.id, directory: sessionDirectory(session) ?? next.directory })
    } catch (error) {
      if (ticket === selection) ctx.toast.show({ variant: "error", title: "Could not open that project's board", description: errorText(error) })
    }
  }
  createEffect(on(() => props.session()?.key, () => selectBoard(), { defer: true }))
  const projectMenu = () => {
    const projects = swarm()?.projects() ?? []
    return [
      { label: "Back to this chat's project", disabled: !override(), onSelect: () => selectBoard() },
      { label: refreshing() ? "Refreshing projects…" : "Refresh projects", disabled: refreshing(), onSelect: () => void refresh() },
      ...[...new Set(projects.map((project) => project.node))].map((node) => {
        const group = projects.filter((project) => project.node === node)
        return { type: "group" as const, label: group[0]!.nodeName, items: group.map((project) => ({
          label: `${project.name} — ${project.worktree}`,
          onSelect: () => void selectProject({ server: node, directory: project.worktree }),
        })) }
      }),
    ]
  }

  // Commands and slash commands hand requests to the panel of the current session.
  createEffect(
    on([props.request, c.ready], ([request, ready]) => {
      if (request.consumed || !ready) return
      setAllBoards(false)
      props.consume()
      // Run outside this effect: a dialog belongs to the scope that opened it, and consuming the request
      // re-runs the effect, which would close a dialog opened here at once.
      queueMicrotask(async () => {
        if (c.error()) return
        if (request.kind === "create") openCreateDialog(c, { title: request.value })
        if (request.kind === "find") openQuickFind(c, open)
        if (request.kind === "open") {
          let value = request.value
          if (!value) {
            const board = c.board()
            const id = c.sessionID()
            if (!board.cards.length) return
            const picked = await ctx.dialogs.select({
              title: "Open card",
              placeholder: "Card title",
              options: board.cards.map((card) => ({
                value: card.id, title: card.title, description: board.columns.find((col) => col.id === card.columnId)?.name,
              })),
            }).catch((error: unknown) => {
              ctx.toast.show({ variant: "error", title: "Could not open a card", description: errorText(error) })
            })
            if (!picked || c.sessionID() !== id) return
            value = String(picked)
          }
          const card = findCard(c.board(), value)
          if (card) open(card.id)
          else ctx.toast.show({ variant: "error", title: "That card is not in this project's board", description: request.value })
        }
      })
    }),
  )

  const swimlane = () => props.prefs().swimlane
  const compact = () => props.prefs().density === "compact"
  const unreadCount = () => unread(c.board()).length
  const toggleFilter = <K extends "priorities" | "types" | "assignees">(key: K, value: string) =>
    c.setFilters((f) => {
      const list = (f[key] ?? []) as string[]
      return { ...f, [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] }
    })
  const filterCount = () => {
    const f = c.filters()
    return (f.priorities?.length ?? 0) + (f.types?.length ?? 0) + (f.assignees?.length ?? 0)
  }
  const filterItems = () => {
    const f = c.filters()
    const mark = (on: boolean, label: string) => (on ? `✓ ${label}` : label)
    return [
      ...(c.view() === "board" && swimlane() !== "epic" ? [
        {
          label: mark(props.prefs().subtasks, "Show subtasks"),
          onSelect: () => props.setPrefs((p) => ({ ...p, subtasks: !p.subtasks })),
        },
        { type: "separator" as const },
      ] : []),
      {
        type: "group" as const,
        label: "Priority",
        items: PRIORITIES.map((p) => ({ label: mark(!!f.priorities?.includes(p), PRIORITY_LABEL[p]), onSelect: () => toggleFilter("priorities", p) })),
      },
      {
        type: "group" as const,
        label: "Type",
        items: ISSUE_TYPES.map((t) => ({ label: mark(!!f.types?.includes(t), ISSUE_TYPE_LABEL[t]), onSelect: () => toggleFilter("types", t) })),
      },
      {
        type: "group" as const,
        label: "Assignee",
        items: [...assignees(c.board()), ""].map((a) => ({
          label: mark(!!f.assignees?.includes(a), a || "Unassigned"),
          onSelect: () => toggleFilter("assignees", a),
        })),
      },
      { type: "separator" as const },
      {
        label: "Clear filters",
        disabled: !filterCount(),
        onSelect: () => c.setFilters((f) => ({ query: f.query })),
      },
    ]
  }

  const exportRaw = async () => {
    try {
      const saved = await ctx.system.save({ name: "kanban-board.json", content: c.raw() })
      if (saved) ctx.toast.show({ variant: "success", title: "Board exported" })
    } catch {
      try {
        await ctx.system.copy(c.raw())
        ctx.toast.show({ variant: "success", title: "Copied the raw board" })
      } catch {
        ctx.toast.show({ variant: "error", title: "Could not export the board" })
      }
    }
  }

  const resetBoard = async () => {
    const ok = await ctx.dialogs.confirm({
      title: "Replace the unreadable board?",
      description: "Export it first: this starts an empty board for the project.",
      confirm: "Replace",
      danger: true,
    })
    if (ok) await c.commit({ kind: "reset" }, { success: "Empty board started" })
  }

  const Main = () => {
    const layout = usePanelLayout()
    const tight = () => layout.tight()
    const openSyncSettings = () => {
      const here = location(), sessionID = c.sessionID()
      if (here && sessionID) props.openGitHubSettings({ location: here, sessionID, directory: destination() ?? here.directory })
    }
    return (
    <>
      <HeaderBar
        ctx={ctx}
        title="Board"
        meta={location() ? [override() && swarm()?.node(override()!.location.server)?.name, projectName(location()!.directory)].filter(Boolean).join(" · ") : undefined}
        actions={
          <>
            <Show when={!layout.narrow() && !allBoards()}>
              <GitHubSyncControl sync={githubSync} placement="header" onOpen={openSyncSettings} />
            </Show>
            <Show when={swarm()}>
              <ctx.ui.Menu label="Project" trigger="button" icon="folder" items={projectMenu()} />
            </Show>
            <ctx.ui.Button size="small" variant="ghost-muted" icon="speech-bubble" onClick={() => c.setScreen({ kind: "inbox" })}>
              {unreadCount() ? `Inbox (${unreadCount()})` : "Inbox"}
            </ctx.ui.Button>
            <ctx.ui.Tooltip value="Find card" keys={ctx.keybinds?.keybind?.(`${ctx.id}.find`) ?? []}>
              <ctx.ui.IconButton icon="magnifying-glass" label="Find card" size="small" onClick={() => openQuickFind(c, open)} />
            </ctx.ui.Tooltip>
            <ctx.ui.IconButton icon="settings-gear" label="Board settings" size="small" onClick={() => c.setScreen({ kind: "settings" })} />
            <ctx.ui.Button size="small" variant="contrast" icon="plus" onClick={() => openCreateDialog(c)}>
              New card
            </ctx.ui.Button>
          </>
        }
      />
      <TabStrip
        label="Board views"
        tabs={swarm() ? [...VIEWS, { id: "all" as const, label: "All boards" }] : VIEWS}
        active={allBoards() && swarm() ? "all" : c.view()}
        onSelect={(view) => { setAllBoards(view === "all"); if (view !== "all") c.setView(view) }}
        end={
          allBoards() ? undefined : (
            <>
              <div
                class="kb-search"
                style={{
                  width: tight() ? "100%" : "150px",
                  flex: tight() ? "1 1 100%" : "0 1 150px",
                  "max-width": tight() ? "none" : "150px",
                  "min-width": tight() ? 0 : "120px",
                }}
              >
                <ctx.ui.TextInput
                  class="kb-field"
                  type="search"
                  label="Search tasks"
                  placeholder="Search tasks..."
                  value={c.filters().query ?? ""}
                  onInput={(q: string) => c.setFilters((f) => ({ ...f, query: q }))}
                />
              </div>
              <ctx.ui.Menu label={filterCount() ? `Filter (${filterCount()})` : "Filter"} trigger="button" icon="sliders" items={filterItems()} />
              <Show when={c.view() === "board"}>
                <div
                  class="kb-groupby"
                  style={{
                    width: tight() ? "auto" : "140px",
                    flex: tight() ? "1 1 160px" : "0 1 140px",
                    "max-width": tight() ? "100%" : "140px",
                    "min-width": tight() ? 0 : "120px",
                  }}
                >
                  <ctx.ui.Select
                    label="Group tasks by"
                    value={swimlane()}
                    onChange={(v: Swimlane) => props.setPrefs((p) => ({ ...p, swimlane: v }))}
                    options={(Object.keys(SWIMLANE_LABEL) as Swimlane[]).map((s) => ({ value: s, label: SWIMLANE_LABEL[s] }))}
                  />
                </div>
                <ctx.ui.IconButton
                  icon="layout-left"
                  size="small"
                  label={compact() ? "Rich cards" : "Compact cards"}
                  pressed={compact()}
                  onClick={() => props.setPrefs((p) => ({ ...p, density: p.density === "compact" ? "rich" : "compact" }))}
                />
                <ctx.ui.IconButton
                  icon="checklist"
                  size="small"
                  label="Bulk edit"
                  pressed={bulk()}
                  onClick={() => {
                    setBulk(!bulk())
                    setSelected(new Set<string>())
                  }}
                />
              </Show>
              <Show when={layout.narrow()}>
                <GitHubSyncControl sync={githubSync} placement="toolbar" onOpen={openSyncSettings} />
              </Show>
            </>
          )
        }
      />
      <Switch>
        <Match when={allBoards() && swarm()}>
          <Show when={!refreshing()} fallback={<div role="status" style={{ padding: "12px" }}><ctx.ui.Loader /> Loading projects</div>}>
            <AllBoards ctx={ctx} projects={swarm()!.projects()} open={(project) => void selectProject(project)} />
          </Show>
        </Match>
        <Match when={c.view() === "board"}>
          <BoardView c={c} compact={compact} swimlane={swimlane} subtasks={() => props.prefs().subtasks} bulk={bulk} selected={selected} setSelected={setSelected} onOpen={open} />
        </Match>
        <Match when={c.view() === "list"}>
          <ListView
            c={c}
            sortKey={() => props.prefs().sortKey}
            sortDir={() => props.prefs().sortDir}
            onSort={(key, dir) => props.setPrefs((p) => ({ ...p, sortKey: key, sortDir: dir }))}
            onOpen={open}
          />
        </Match>
        <Match when={c.view() === "timeline"}>
          <TimelineView c={c} onOpen={open} />
        </Match>
      </Switch>
    </>
    )
  }

  return (
    <PanelLayoutProvider>
      <Styles />
      <Switch>
        <Match when={!location() || !c.sessionID()}>
          <EmptyState title="No project yet" body="The board belongs to a project. It appears once this session reports its directory." />
        </Match>
        <Match when={!c.ready()}>
          <div style={{ display: "flex", "align-items": "center", "justify-content": "center", gap: "8px", flex: 1, color: muted, ...font.body }}>
            <ctx.ui.Loader /> Loading board
          </div>
        </Match>
        <Match when={c.error()}>
          <HeaderBar ctx={ctx} title="Board" />
          <div style={{ padding: "12px" }}>
            <ErrorNotice ctx={ctx} message={c.error()!}>
              <div style={{ display: "flex", gap: "8px", "margin-top": "8px", "flex-wrap": "wrap" }}>
                <ctx.ui.Button size="small" onClick={() => void c.diagnose()}>
                  Diagnose
                </ctx.ui.Button>
                <Show when={c.raw()}>
                <ctx.ui.Button size="small" onClick={() => void exportRaw()}>
                  Export raw JSON
                </ctx.ui.Button>
                <ctx.ui.Button size="small" variant="danger" onClick={() => void resetBoard()}>
                  Start an empty board
                </ctx.ui.Button>
                </Show>
                <Show when={override()}>
                  <ctx.ui.Button size="small" onClick={() => selectBoard()}>Back to this chat's project</ctx.ui.Button>
                </Show>
              </div>
            </ErrorNotice>
          </div>
        </Match>
        <Match when={c.screen().kind === "detail"}>
          <CardDetail c={c} cardId={(c.screen() as { cardId: string }).cardId} onBack={back} onOpen={open} />
        </Match>
        <Match when={c.screen().kind === "settings"}>
          <SettingsView c={c} onBack={back} />
        </Match>
        <Match when={c.screen().kind === "inbox"}>
          <InboxView c={c} onBack={back} onOpen={open} />
        </Match>
        <Match when={true}>
          <Main />
        </Match>
      </Switch>
    </PanelLayoutProvider>
  )
}

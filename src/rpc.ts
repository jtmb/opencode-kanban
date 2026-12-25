import { Rpc } from "@opencode/plugin/rpc"
import { Schema as S } from "effect"
import { PanelOpSchema } from "./board-ops"
import { SYNC_STATES } from "./sync/status"
import { PreviewSchema, SyncConfigSchema } from "./sync/schemas"
import { ACCESS_CODES } from "./settings/access"

const pathObject = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
  additionalProperties: false,
} as const

const pingOutput = {
  type: "object",
  properties: { ok: { type: "boolean" }, version: { type: "string" }, build: { type: "string" } },
  required: ["ok", "version"],
  additionalProperties: false,
} as const

const session = { sessionID: S.String }
const project = { projectID: S.String }
const document = { doc: S.String, version: S.Int }
const stored = { ...document, legacyImported: S.optionalKey(S.Boolean) }
const panelResult = { ...stored, commentCounts: S.optionalKey(S.String), token: S.optionalKey(S.String) }
const standard = S.toStandardSchemaV1
const errors = { board_error: standard(S.Struct({})) }
const syncStatus = S.Struct({
  state: S.Literals(SYNC_STATES),
  lastCheckAt: S.NullOr(S.Number), nextRetryAt: S.NullOr(S.Number),
  pending: S.Int, conflicts: S.Int, message: S.optionalKey(S.String),
})
const statusResult = { input: standard(S.Struct(session)), output: standard(S.Struct({ ...project, status: syncStatus })), errors }
const layoutProjects = S.Array(S.Struct({
  id: S.String, name: S.String, file: S.String, present: S.Boolean, updatedAt: S.NullOr(S.String),
}))
const layoutView = S.Struct({
  branch: S.String, head: S.NullOr(S.String),
  index: S.Struct({ present: S.Boolean, projects: S.Int, archived: S.Int, retired: S.Int }),
  registered: S.Boolean, file: S.NullOr(S.String),
  projects: layoutProjects,
  archived: S.Array(S.Struct({ id: S.String, name: S.String, file: S.String, archive: S.String, present: S.Boolean,
    updatedAt: S.NullOr(S.String) })),
  unregistered: S.NullOr(S.Array(S.String)), legacy: S.Boolean, problems: S.Array(S.String),
})
const diagnoseOutput = standard(S.Struct({
  chat: S.Struct({ projectID: S.String, directory: S.String }),
  plugin: S.Struct({ projectID: S.String, directory: S.String }),
  chatProjectKey: S.String,
  pluginProjectKey: S.String,
  match: S.Boolean,
  matched: S.Literals(["project id", "directory", "none"]),
  failed: S.Array(S.String),
  registration: S.Struct({ status: S.Literals(["present", "missing", "unknown"]), found: S.Array(S.String) }),
  entries: S.Array(S.Struct({ package: S.String })),
  report: S.String,
}))

// GitHub Sync settings (OpenCode 2.6 moves them off the Electron main process). Every method takes the chat and the
// selected board's project key; the server checks both against its own session record and takes the checkout
// directory only from that record (settings/server-access.ts). A failed ownership check is `settings_refused` with
// the failing check's code; invalid input and storage failures are `board_error` with the stated reason.
const settingsScope = { ...session, ...project }
const accessRecord = S.Struct({
  owner: S.Boolean,
  code: S.Literals(ACCESS_CODES),
  reason: S.String,
  failed: S.optionalKey(S.String),
  detail: S.optionalKey(S.String),
})
const checkoutPreview = S.Struct({
  checkout: S.String, id: S.String, nameWithOwner: S.String,
  preparation: S.optionalKey(S.Struct({
    projectID: S.String, defaultBranch: S.String, exclude: S.Boolean, createBranch: S.Boolean,
  })),
})
const settingsErrors = { ...errors, settings_refused: standard(S.Struct({ code: S.Literals(ACCESS_CODES) })) }

export const KanbanRpc = Rpc.define({
  id: "opencode-kanban.server",
  methods: {
    expandPath: { input: pathObject, output: pathObject },
    ping: { input: { type: "object", properties: {}, additionalProperties: false } as const, output: pingOutput },
    read: {
      input: standard(S.Struct({ ...session, panel: S.optionalKey(S.Boolean), known: S.optionalKey(S.Int), history: S.optionalKey(S.String) })),
      output: standard(S.Union([S.Struct({ ...project, ...panelResult }), S.Struct({ ...project, doc: S.Null })])),
      errors,
    },
    mutate: {
      input: standard(S.Struct({ ...session, panel: S.optionalKey(S.Boolean), reversible: S.optionalKey(S.Boolean), op: S.Struct({ version: S.Int, actor: S.String, change: PanelOpSchema }) })),
      output: standard(S.Struct(panelResult)),
      errors,
    },
    hooks: {
      input: standard(S.Struct({ ...session, request: S.String })),
      output: standard(S.Struct({ result: S.String })),
      errors,
    },
    diagnose: {
      input: standard(S.Struct(session)),
      output: diagnoseOutput,
      errors,
    },
    // The agent names this server knows, for @mention suggestions in the 2.6 GUI (the legacy GUI asked the server's
    // client: `agent.list`, src/ui/session-link.tsx loadAgents). Read-only.
    agents: {
      input: standard(S.Struct(session)),
      output: standard(S.Struct({ agents: S.Array(S.String) })),
      errors,
    },
    // The Start session dialog's choices (src/session-start.ts) and the start itself: a chat in the calling chat's
    // directory, titled by the card, sent the prompt or the goal. The window then links it to the card.
    sessionChoices: {
      input: standard(S.Struct(session)),
      output: standard(S.Struct({
        agents: S.Array(S.Struct({ id: S.String, name: S.String, description: S.String, model: S.NullOr(S.Struct({ providerID: S.String, id: S.String })) })),
        models: S.Array(S.Struct({ providerID: S.String, id: S.String, name: S.String, variants: S.Array(S.String) })),
        defaultModel: S.NullOr(S.Struct({ providerID: S.String, id: S.String })),
        goal: S.Boolean,
      })),
      errors,
    },
    startSession: {
      input: standard(S.Struct({
        ...session, title: S.String, text: S.String, goal: S.Boolean,
        agent: S.optionalKey(S.String),
        model: S.optionalKey(S.Struct({ providerID: S.String, id: S.String, variant: S.optionalKey(S.String) })),
      })),
      output: standard(S.Struct({ sessionID: S.String, goalError: S.optionalKey(S.String) })),
      errors,
    },
    // Start session on another Swarm node or project (legacy NodePicker / ProjectPicker, session-link.tsx 475-484):
    // the same choices and start, in the project the call's location serves, so no chat of the board's project is
    // involved. `goal` runs the text as that chat's goal; the window sends the prompt itself, since that agent cannot
    // read this board's card.
    // Any authorised client of this server can already create a chat there; these add nothing it could not do.
    targetChoices: {
      input: standard(S.Struct({})),
      output: standard(S.Struct({
        agents: S.Array(S.Struct({ id: S.String, name: S.String, description: S.String, model: S.NullOr(S.Struct({ providerID: S.String, id: S.String })) })),
        models: S.Array(S.Struct({ providerID: S.String, id: S.String, name: S.String, variants: S.Array(S.String) })),
        defaultModel: S.NullOr(S.Struct({ providerID: S.String, id: S.String })),
        goal: S.Boolean,
      })),
      errors,
    },
    targetStart: {
      input: standard(S.Struct({
        title: S.String, text: S.String, goal: S.optionalKey(S.Boolean),
        agent: S.optionalKey(S.String),
        model: S.optionalKey(S.Struct({ providerID: S.String, id: S.String, variant: S.optionalKey(S.String) })),
      })),
      output: standard(S.Struct({ sessionID: S.String, goalError: S.optionalKey(S.String) })),
      errors,
    },
    // A board file the user picked outside the workspace, for Board settings' import (src/board-file.ts). Returns the
    // parsed board only, never the file's text.
    readBoardFile: {
      input: standard(S.Struct({ ...session, path: S.String })),
      output: standard(S.Struct({ doc: S.String, label: S.NullOr(S.String), exportedAt: S.NullOr(S.String) })),
      errors,
    },
    upload: {
      input: standard(S.Struct({ ...session, doc: S.String })),
      output: standard(S.Struct({ uploaded: S.Boolean, ...stored })),
      errors,
    },
    importLegacy: {
      input: standard(S.Struct({ ...session, doc: S.String })),
      output: standard(S.Struct({ imported: S.Int, ...document })),
      errors,
    },
    // A project move (Swarm card 06.5): the board of the project the call's location serves, as a board file, and a
    // board file into it. Kanban never calls Swarm; any authorised client of this server may use them.
    boardExport: {
      input: standard(S.Struct({})),
      output: standard(S.Struct({ ...project, doc: S.String, version: S.Int, cards: S.Int })),
      errors,
    },
    boardImport: {
      input: standard(S.Struct({
        doc: S.String,
        mode: S.optionalKey(S.Literals(["replace", "merge"])),
        sessionMap: S.optionalKey(S.Record(S.String, S.String)),
        server: S.optionalKey(S.String),
        expectedVersion: S.optionalKey(S.Int),
      })),
      output: standard(S.Union([
        S.Struct({ status: S.Literal("choose"), ...project, version: S.Int, existingCards: S.Int }),
        S.Struct({
          status: S.Literal("imported"), ...project, version: S.Int, mode: S.Literals(["replace", "merge"]),
          cards: S.Int, columns: S.Int, comments: S.Int, links: S.Int,
          remappedLinks: S.Int, remappedComments: S.Int, unattributed: S.Int,
        }),
      ])),
      errors,
    },
    syncStatus: statusResult,
    syncLayout: {
      input: standard(S.Struct(session)),
      output: standard(S.Struct({ ...project, layout: layoutView })),
      errors,
    },
    syncNow: statusResult,
    syncReload: statusResult,
    syncInfo: {
      input: standard(S.Struct(session)),
      output: standard(S.Struct({ ...project, config: S.optionalKey(SyncConfigSchema), bound: S.Boolean, retained: S.Boolean,
        approvedDataBranch: S.optionalKey(S.Literal("kanban/data")) })),
      errors,
    },
    syncPreview: {
      input: standard(S.Struct({ ...session, draft: S.optionalKey(S.Struct({
        repository: S.String, branch: S.String, boardId: S.optionalKey(S.String),
      })) })),
      output: standard(S.Struct({ ...project, preview: PreviewSchema })),
      errors,
    },
    syncBind: statusResult,
    syncDisconnect: statusResult,
    syncConflicts: {
      input: standard(S.Struct(session)),
      output: standard(S.Struct({ ...project, version: S.Int, conflicts: S.Array(S.Struct({
        id: S.String, entity: S.Struct({ kind: S.String, id: S.String }),
        field: S.String, kept: S.Unknown, attempted: S.Unknown, reason: S.String,
        actor: S.String, createdAt: S.String, canReapply: S.Boolean,
      })) })),
      errors,
    },
    /** Read-only: explains an ownership denial as a record instead of failing. */
    settingsAccess: { input: standard(S.Struct(settingsScope)), output: standard(accessRecord), errors },
    hookPermissions: {
      input: standard(S.Struct({ ...settingsScope, change: S.optionalKey(S.String) })),
      output: standard(S.Struct({ result: S.String })), errors,
    },
    settingsRead: {
      input: standard(S.Struct(settingsScope)),
      output: standard(S.Struct({ projects: S.Array(S.Struct({ projectID: S.String, name: S.String })) })),
      errors: settingsErrors,
    },
    settingsCheckout: {
      input: standard(S.Struct({
        ...settingsScope, repository: S.String, expected: S.optionalKey(checkoutPreview), prepare: S.optionalKey(S.Boolean),
      })),
      output: standard(checkoutPreview),
      errors: settingsErrors,
    },
    settingsWrite: {
      input: standard(S.Struct({ ...settingsScope, config: S.Unknown })),
      output: standard(S.Struct({ saved: S.Boolean })),
      errors: settingsErrors,
    },
    settingsRemove: {
      input: standard(S.Struct(settingsScope)),
      output: standard(S.Struct({ removed: S.Boolean })),
      errors: settingsErrors,
    },
    settingsBackup: {
      input: standard(S.Struct({ ...settingsScope, ...document })),
      output: standard(S.Struct({ backup: S.String })),
      errors: settingsErrors,
    },
  },
  events: {
    changed: { schema: standard(S.Struct({ ...project, version: S.Int })) },
    syncChanged: { schema: standard(S.Struct({ ...project, status: syncStatus })) },
  },
})

import { Schema as S } from "effect"
import * as B from "./board"
import { ISSUE_TYPES, PRIORITIES, FIELD_TYPES, type Board } from "./model"
import * as N from "./notifications"

const str = S.String
const opt = S.optionalKey
const nullable = S.NullOr
const num = S.Finite
const id = { id: str }
const text = { name: str }
const position = { index: opt(S.Int) }
const cardFields = {
  description: opt(str), columnId: opt(str), assignee: opt(str), priority: opt(S.Literals(PRIORITIES)),
  issueType: opt(S.Literals(ISSUE_TYPES)), parentId: opt(nullable(str)), startDate: opt(nullable(str)),
  dueDate: opt(nullable(str)), estimateMinutes: opt(nullable(num)), customFields: opt(S.Record(str, S.Unknown)),
}
const fieldDetails = { options: opt(S.Array(str)), formula: opt(str) }
const fieldType = S.Literals(FIELD_TYPES)
const op = <const K extends string, const F extends S.Struct.Fields>(kind: K, fields: F) =>
  S.Struct({ ...fields, kind: S.Literal(kind) })
export const PanelOpSchema = S.Union([
  op("create", { input: S.Struct({ title: str, ...cardFields }) }),
  op("update", { ...id, patch: S.Struct({
    title: opt(str), ...cardFields, spentMinutes: opt(num), remainingMinutes: opt(nullable(num)), completedAt: opt(nullable(str)),
  }) }),
  op("delete", id),
  op("move", { ...id, columnId: str, ...position }),
  op("bulk", { ids: S.Array(str), columnId: opt(str), assignee: opt(str), priority: opt(S.Literals(PRIORITIES)) }),
  op("linkSession", { ...id, link: S.Struct({ sessionID: str, server: str, title: str, createdAt: str }) }),
  op("addColumn", { ...text, ...position }),
  op("updateColumn", { ...id, patch: S.Struct({ name: opt(str), done: opt(S.Boolean), wipLimit: opt(nullable(num)) }) }),
  op("moveColumn", { ...id, index: S.Int }),
  op("deleteColumn", { ...id, targetId: str }),
  op("addField", { def: S.Struct({ ...text, type: fieldType, ...fieldDetails }) }),
  op("updateField", { ...id, patch: S.Struct({ name: opt(str), ...fieldDetails }) }),
  op("removeField", id),
  op("comment", { ...id, body: str, parentId: opt(nullable(str)) }),
  op("editComment", { ...id, body: str }),
  op("react", { ...id, glyph: str }),
  op("addLink", { ...id, linkedId: str, type: S.Literals(["blocks", "blocked_by", "relates_to"]) }),
  op("removeLink", id),
  op("markRead", id),
  op("markAllRead", {}),
  op("undo", { doc: str }),
  // Card 31: the panel's Import writes the whole merged or replacing board as an ordinary edit.
  op("import", { doc: str }),
  op("reset", {}),
  op("resolveSyncConflict", { ...id, action: S.Literals(["keep", "reapply"]) }),
])
export type PanelOp = typeof PanelOpSchema.Type

export function applyPanelOp(board: Board, change: Exclude<PanelOp, { kind: "undo" | "import" | "reset" | "resolveSyncConflict" }>, env: B.Env): Board {
  switch (change.kind) {
    case "create": {
      const result = B.createCard(board, change.input, env)
      return N.notifyForChange(result.board, undefined, result.card, env)
    }
    case "update": {
      const previous = B.getCard(board, change.id)
      const next = B.updateCard(board, change.id, change.patch, env)
      return N.notifyForChange(next, previous, B.getCard(next, change.id)!, env)
    }
    case "delete": return B.deleteCard(board, change.id)
    case "move": return B.moveCard(board, change.id, change.columnId, change.index, env)
    case "bulk": {
      let next = change.columnId ? B.bulkMove(board, change.ids, change.columnId, env) : board
      const { priority, assignee } = change
      if (priority !== undefined || assignee !== undefined) {
        next = B.bulkSet(next, change.ids, { ...(priority !== undefined && { priority }), ...(assignee !== undefined && { assignee }) }, env)
      }
      return next
    }
    case "linkSession": return B.linkSession(board, change.id, change.link, env)
    case "addColumn": return B.addColumn(board, change.name, change.index)
    case "updateColumn": return B.updateColumn(board, change.id, change.patch, env)
    case "moveColumn": return B.moveColumn(board, change.id, change.index)
    case "deleteColumn": return B.deleteColumn(board, change.id, change.targetId, env)
    case "addField": return B.addFieldDef(board, { ...change.def, options: change.def.options?.slice() }, env)
    case "updateField": {
      const { options, ...patch } = change.patch
      return B.updateFieldDef(board, change.id, { ...patch, ...(options && { options: options.slice() }) })
    }
    case "removeField": return B.removeFieldDef(board, change.id)
    case "comment": return N.notifyForComment(
      B.addComment(board, change.id, change.body, env, change.parentId).board, change.id, change.body, env,
    )
    case "editComment": {
      const next = B.editComment(board, change.id, change.body, env)
      // Panel edits do not carry an authenticated agent-session author.
      if (next !== board) delete next.comments.find((comment) => comment.id === change.id)?.sessionID
      return next
    }
    case "react": return B.toggleReaction(board, change.id, change.glyph, env.actor)
    case "addLink": return B.addLink(board, change.id, change.linkedId, change.type, env)
    case "removeLink": return B.removeLink(board, change.id, env)
    case "markRead": return N.markRead(board, change.id, env)
    case "markAllRead": return N.markAllRead(board, env)
  }
}

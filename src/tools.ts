import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { Tool, type Plugin } from "@opencode/plugin/effect"
import { Effect, Schema as S } from "effect"
import {
  activityFor, addComment, BoardError, children, columnCards, createCard, defaultEnv, getCard, linksFor, moveCard, reopenedCards, updateCard,
} from "./board"
import { ISSUE_TYPES, PRIORITIES, type Board, type Card, type Comment } from "./model"
import type { DeliveryGate, GateID } from "./delivery-pass"
import type { GateRun } from "./hooks-server"
import { notifyForChange, notifyForComment } from "./notifications"
import { boardIdentity, type BoardIdentity, type ServerBoard } from "./server-board"

type Host = Pick<Parameters<Plugin.Plugin["effect"]>[0], "session" | "permission">
export type SessionID = Parameters<Host["session"]["get"]>[0]["sessionID"]
type ToolHost = {
  session: Pick<Host["session"], "get">; permission: Pick<Host["permission"], "assert">
  /** The board key now, for a chat that still carries its project's earlier id (board-carry.ts). */
  currentKey?: (key: string, directory: string) => string
  /** Absent when this server has no delivery_check (planning is off): then the board does not ask for one. */
  delivery?: (cardID: string, sessionID: string, directory: string) => Promise<DeliveryGate>
  /** Whether this board starts a review for a card that enters Review. Then Done needs the Reviewer's ACCEPT. */
  reviews?: () => Promise<boolean>
  /** Records what a gate decided, for the run history of the Hooks page. */
  gate?: (row: GateRun) => Promise<void>
}
type ToolIdentity = BoardIdentity & { sessionID: SessionID; directory?: string }

/**
 * Card 36 (owner 2026-12-17): the Git repository that contains a directory, found by looking for `.git` (a folder,
 * or a file in a worktree or submodule) in it and its parents. File-system checks only: no `git` process, so no
 * console window and no assumed binary. Null outside a repository or for a relative or empty path.
 */
export function gitRoot(directory: string | undefined, exists: (path: string) => boolean = existsSync): string | null {
  if (!directory || !isAbsolute(directory)) return null
  let current = resolve(directory)
  for (let depth = 0; depth < 64; depth++) {
    if (exists(join(current, ".git"))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return null
}

const isDoneColumn = (column: { id: string; name: string; done: boolean }) =>
  column.done || column.id === "done" || column.name.trim().toLowerCase() === "done"

/** The reminder a move to Done returns in a Git repository. */
export const commitReminder = (cardID: string) =>
  `This project is a Git repository: commit this card's finished work now. Stage only the paths the work changed (never git add -A or another session's changes), put the card ID ${cardID} in the commit message, push only where approved, and report the commit hash on the card.`

export const message = (error: unknown) => error instanceof Error ? error.message : String(error)
export const promise = <T>(run: () => Promise<T>) => Effect.tryPromise({ try: run, catch: (error) => new Tool.Error({ message: message(error) }) })

function requireCard(board: Board, id: string) {
  const card = getCard(board, id)
  if (!card) throw new BoardError("That card is not in this project's board.")
  return card
}

/** Maps the tool's parentID to the board field. An empty string is a mistake, not a request to clear the parent. */
function parentField(parentID: string | null | undefined): { parentId?: string | null } {
  if (parentID === undefined) return {}
  if (parentID !== null && !parentID.trim()) throw new BoardError("parentID must be a card ID, or null on update to remove the parent.")
  return { parentId: parentID }
}

function resolveColumn(board: Board, column: string) {
  const found = board.columns.find((item) => item.id === column) ??
    board.columns.find((item) => item.name.toLowerCase() === column.trim().toLowerCase())
  if (!found) throw new BoardError("That column is not in this project's board.")
  return found
}

export function hasDeliveryReference(body: string) {
  return /\b[a-z][a-z\d+.-]*:\/\/[^\s<>)\]]+/i.test(body) ||
    /(?:^|[\s(`"'\[:])(?:(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~[\\/]|\/)[\w.@+-]+|(?:[\w.@+-]+[\\/])+[\w.@+-]+)/im.test(body) ||
    /(?:^|[\s(`"'\[])(?:[\w+-]+(?:\.[\w+-]+)*\.[a-z][a-z0-9]{1,11}|README|LICENSE|Makefile|Dockerfile)(?=$|[\s`"')\]:,;.!])/im.test(body)
}

/** Tells the agent which Done cards its change moved back to In Progress. */
function reopened(before: Board, after: Board, id: string) {
  const ids = reopenedCards(before, after, id)
  return ids.length ? { reopened: ids.map((item) => clip(item)) } : {}
}

const isReviewColumn = (column: { id: string; name: string }) => column.id === "review" || column.name.trim().toLowerCase() === "review"

/** A refusal of one of the board's own gates, so the run history can name it. */
export class GateError extends BoardError {
  constructor(readonly gate: GateID, text: string) { super(text) }
}

/**
 * Done needs the Reviewer's ACCEPT on the latest delivery (owner, 2026-12-31). The verdict is the reply the board itself
 * posted under that delivery (hooks-verdict.ts). An agent cannot write one: the comment tool never sets a parent.
 */
export function requireApproval(board: Board, id: string) {
  const delivery = board.comments.filter((c) => c.cardId === id && c.kind === "delivery").at(-1)
  const verdict = delivery && board.comments.filter((c) => c.cardId === id && c.parentId === delivery.id && c.author === "Reviewer" && c.sessionID).at(-1)
  const said = verdict?.body.split(/\r?\n/)[0]
  if (said === "ACCEPT") return
  throw new GateError("reviewer-approval", said === "CHANGES REQUESTED"
    ? "The Reviewer requested changes on this card's latest delivery. Move it to In Progress, fix them, and deliver it again."
    : "The Reviewer has not accepted this card's latest delivery yet. Move the card to Review if it is not there, then wait for the verdict on the card. If no review can start, the Hooks run history says why, and the owner can move the card.")
}

/** A pass counts for the delivery it was made for: once the card has left Review or Done, the next round needs its own. */
function requireCheck(board: Board, id: string, gate: DeliveryGate) {
  const call = `call delivery_check with this card in cards ("${id}")`
  if (!gate.pass) throw new GateError("delivery-check", `This card has no passing delivery_check. Run the project's check on the final files, ${call}, then move the card.`)
  const left = activityFor(board, id).filter((a) => a.type === "moved" && board.columns.some((c) =>
    c.id === a.payload.from && (isReviewColumn(c) || isDoneColumn(c)))).map((a) => Date.parse(a.at))
  if (left.some((at) => at > gate.pass!.at)) {
    throw new GateError("delivery-check", `The last passing delivery_check is older than this card's last review or Done. Check the new delivery: ${call}, then move the card.`)
  }
  if (gate.pending.length) {
    throw new GateError("delivery-check", `Code changed after the last passing delivery_check (${gate.pending.slice(0, 5).join(", ")}${gate.pending.length > 5 ? ", …" : ""}). Run the project's check again, ${call}, then move the card.`)
  }
}

function moveForAgent(board: Board, id: string, column: string, index: number | undefined, identity: ToolIdentity, repository: string | null, gate?: DeliveryGate, approval = false) {
  const card = requireCard(board, id)
  const target = resolveColumn(board, column)
  // Only entering Review starts a review. "Moved" here would let the agent wait for one that never comes.
  if (isReviewColumn(target) && card.columnId === target.id && index === undefined) {
    throw new BoardError("This card is already in Review, so no new review starts. For a new delivery, move it to In Progress first, then to Review.")
  }
  if (isDoneColumn(target) || isReviewColumn(target)) {
    const delivered = board.comments.some((comment) => comment.cardId === id && comment.sessionID === identity.sessionID &&
      comment.kind === "delivery" && hasDeliveryReference(comment.body))
    if (!delivered) throw new BoardError("Add a delivery comment with a file path or URL before moving this card to Review or Done.")
    // From Review to Done, code edited for another card does not count. A later edit to a file of this delivery does:
    // the Reviewer may not have seen it.
    const reviewed = board.columns.some((c) => c.id === card.columnId && isReviewColumn(c))
    if (gate && card.columnId !== target.id) requireCheck(board, id, reviewed ? { ...gate, pending: gate.reviewed } : gate)
    if (approval && isDoneColumn(target) && card.columnId !== target.id) requireApproval(board, id)
  }
  // Card 36: in a Git repository, a card or subtask reaching Done is the moment to commit its work.
  const remind = repository !== null && isDoneColumn(target)
  const next = moveCard(board, id, target.id, index, defaultEnv(identity.actor))
  return {
    board: next,
    result: { cardID: id, change: "moved", columnId: target.id, ...reopened(board, next, id), ...(remind && { commit: commitReminder(id) }) },
  }
}

const str = S.String
const opt = S.optionalKey
const type = opt(S.Literals(ISSUE_TYPES))
const editable = {
  description: opt(str), assignee: opt(str), priority: opt(S.Literals(PRIORITIES)), type,
}
const cardID = { cardID: str }
/**
 * The chat prints a tool call's `description` beside its name, then the other inputs, and nothing of the result
 * (Desktop 2.7). Without it, a call that takes only IDs reads as `cardID=mybg3t3z-10`. A whole sentence is cut off, so
 * it holds only the title. Tools never act on it.
 */
export const chatLine = { description: opt(str.annotate({ description:
  "The card's or hook's short title, at most 40 characters. The person reading the chat otherwise sees only its ID." })) }
const clip = (value: string, limit = 180) => value.length > limit ? `${value.slice(0, limit)}…` : value
const COMMENT_PREVIEW = 1000
const COMMENT_PAGE_BYTES = 48 * 1024
const COMMENT_ID_LIMIT = 512
// Hash the JSON string to preserve even unpaired UTF-16 code units in legacy IDs.
const commentHandle = (id: string) => createHash("sha256").update(JSON.stringify(id)).digest("hex")
const commentDetails = (c: Comment, body: string) => ({
  id: clip(c.id, COMMENT_ID_LIMIT), parentId: c.parentId && clip(c.parentId), author: clip(c.author), body, kind: c.kind, createdAt: clip(c.createdAt),
})

function commentBoundary(body: string, end: number) {
  const before = body.charCodeAt(end - 1)
  const after = body.charCodeAt(end)
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF ? end - 1 : end
}

function listedComment(comment: Comment) {
  const { body, id } = comment
  const handle = id.length > COMMENT_ID_LIMIT ? commentHandle(id) : undefined
  const reference = handle ? `commentHandle=${handle}` : `commentID=${id}`
  const preview = body.length <= COMMENT_PREVIEW ? body :
    `${body.slice(0, commentBoundary(body, COMMENT_PREVIEW))}…truncated; call kanban_get with ${reference} for the full body`
  return { ...commentDetails(comment, preview), ...(handle && { commentHandle: handle }) }
}

function commentPage(comment: Comment, start: number, selector: "commentID" | "commentHandle") {
  const { body } = comment
  if (start < 0 || start > body.length || commentBoundary(body, start) !== start) {
    throw new BoardError("Invalid commentOffset. Omit it for the start or use nextCommentOffset from the previous page.")
  }
  // Budget the JSON string as sent to the model, including escapes for newlines and quotes.
  let lo = start
  let hi = Math.min(body.length, start + COMMENT_PAGE_BYTES)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const text = body.slice(start, commentBoundary(body, mid))
    if (Buffer.byteLength(JSON.stringify(text)) <= COMMENT_PAGE_BYTES) lo = mid
    else hi = mid - 1
  }
  const end = commentBoundary(body, lo)
  const nextCommentOffset = end < body.length ? end : null
  return {
    comment: commentDetails(comment, body.slice(start, end)),
    nextCommentOffset,
    ...(nextCommentOffset !== null && {
      notice: `Comment body truncated for this page; call kanban_get again with the same cardID and ${selector} and commentOffset=${nextCommentOffset} for the rest.`,
    }),
  }
}

const moveActivity = (payload: Record<string, unknown>) => ({
  ...(typeof payload.from === "string" && { from: payload.from }),
  ...(typeof payload.to === "string" && { to: payload.to }),
  ...(typeof payload.fromName === "string" && { fromName: clip(payload.fromName) }),
  ...(typeof payload.toName === "string" && { toName: clip(payload.toName) }),
})
const offset = (value?: number) => Math.max(0, value ?? 0)
const summary = (card: Card) => ({
  cardID: clip(card.id), title: clip(card.title), columnId: clip(card.columnId), assignee: clip(card.assignee),
  priority: card.priority, type: card.issueType, parentID: card.parentId && clip(card.parentId),
})
const response = (output: Record<string, unknown>) => ({ content: JSON.stringify(output), output })

export function projectTool(host: ToolHost) {
  return function tool<F extends S.Struct.Fields>(
    name: string,
    fields: F,
    description: string,
    run: (input: S.Struct<F>["Type"], identity: ToolIdentity) => Promise<Record<string, unknown>>,
  ) {
    const action = `kanban.${name}`
    return {
      name, input: S.Struct(fields), output: S.Record(S.String, S.Unknown), description,
      options: { namespace: "kanban", codemode: false, permission: action },
      execute(input: S.Struct<F>["Type"], { sessionID }: { sessionID: SessionID }) {
        return host.session.get({ sessionID }).pipe(
          Effect.mapError((error) => new Tool.Error({ message: message(error) })),
          Effect.flatMap((session) => promise(async () => {
            const identity = boardIdentity(session, sessionID), directory = session.location?.directory
            return { ...identity, projectID: host.currentKey?.(identity.projectID, directory) ?? identity.projectID, directory }
          })),
          Effect.flatMap((identity) => host.permission.assert({
            sessionID, action, resources: [`project:${identity.projectID}`],
          }).pipe(Effect.flatMap(() => promise(() => run(input, { ...identity, sessionID }))))),
          Effect.map(response),
        )
      },
    } as const
  }

}

export function boardTools(host: ToolHost, board: ServerBoard, findRepository: (directory: string | undefined) => string | null = gitRoot) {
  const tool = projectTool(host)
  return [
    tool("list", { assignee: opt(str), column: opt(str), parentID: opt(str), offset: opt(S.Int), columnOffset: opt(S.Int) },
      "List project board columns and cards (up to 30 each). Filter by assignee, column name/ID, or parentID (the subtasks of that card); paginate with offsets.",
      async (input, identity) => {
        const data = await board.get(identity.projectID)
        if (input.parentID !== undefined) requireCard(data, input.parentID)
        const columns = input.column !== undefined ? [resolveColumn(data, input.column)] : data.columns
        const cards = columns.flatMap((column) => columnCards(data, column.id))
          .filter((card) => input.assignee === undefined || card.assignee === input.assignee)
          .filter((card) => input.parentID === undefined || card.parentId === input.parentID)
        const start = offset(input.offset)
        const colStart = offset(input.columnOffset)
        const limit = 30
        return {
          columns: columns.slice(colStart, colStart + limit).map(({ id, name, done }) => ({ id: clip(id), name: clip(name), done })),
          cards: cards.slice(start, start + limit).map(summary),
          nextOffset: cards.length > start + limit ? start + limit : null,
          nextColumnOffset: columns.length > colStart + limit ? colStart + limit : null,
        }
      }),
    tool("get", { ...chatLine, ...cardID, offset: opt(S.Int), commentID: opt(str), commentHandle: opt(str), commentOffset: opt(S.Int) },
      "Get a project card and up to 12 items each of child cards (subtasks), comments, links, and activity. Pass cardID and either commentID or the listed commentHandle to read one comment; use nextCommentOffset as commentOffset when more of its body remains.",
      async (input, identity) => {
        const data = await board.get(identity.projectID)
        const card = requireCard(data, input.cardID)
        const { commentID, commentHandle: handle, commentOffset } = input
        if (commentID !== undefined && handle !== undefined) throw new BoardError("Use either commentID or commentHandle, not both.")
        if (commentID !== undefined || handle !== undefined) {
          const selector = handle === undefined ? "commentID" : "commentHandle"
          const matches = data.comments.filter((c) => c.cardId === card.id && (handle === undefined
            ? c.id === commentID
            : c.id.length > COMMENT_ID_LIMIT && commentHandle(c.id) === handle))
          if (matches.length === 0) throw new BoardError(`That ${selector} is not on this card.`)
          if (matches.length > 1) throw new BoardError(`That ${selector} is ambiguous: it matches more than one comment on this card.`)
          return commentPage(matches[0]!, commentOffset ?? 0, selector)
        }
        if (commentOffset !== undefined) throw new BoardError("Use commentOffset with commentID or commentHandle.")
        const start = offset(input.offset)
        const end = start + 12
        const comments = data.comments.filter((c) => c.cardId === card.id).reverse()
        const links = linksFor(data, card.id)
        const activity = activityFor(data, card.id)
        const subtasks = children(data, card.id)
        return {
          card: { ...summary(card), description: clip(card.description, 4000), startDate: card.startDate && clip(card.startDate),
            dueDate: card.dueDate && clip(card.dueDate), parentId: card.parentId && clip(card.parentId),
            estimateMinutes: card.estimateMinutes, spentMinutes: card.spentMinutes, remainingMinutes: card.remainingMinutes },
          children: subtasks.slice(start, end).map(summary), childCount: subtasks.length,
          comments: comments.slice(start, end).map(listedComment),
          links: links.slice(start, end).map((l) => ({ id: clip(l.id), linkedId: clip(l.linkedId), type: l.type })),
          activity: activity.slice(start, end).map((a) => ({
            id: clip(a.id), actor: clip(a.actor), type: a.type, at: clip(a.at),
            ...(a.type === "moved" && moveActivity(a.payload)),
          })),
          nextOffset: Math.max(subtasks.length, comments.length, links.length, activity.length) > end ? end : null,
        }
      }),
    tool("create", { title: str, ...editable, column: opt(str), parentID: opt(str) },
      "Create a card in this project's board. Set parentID to put it under another card; if that card (or one above it) is Done, it moves back to In Progress and is listed in `reopened`.",
      (input, identity) => board.edit(identity, (data) => {
        const env = defaultEnv(identity.actor)
        const { type, column, parentID, ...fields } = input
        const target = column === undefined ? undefined : resolveColumn(data, column)
        // A new card has no delivery yet, so it cannot start where one is required.
        if (host.delivery && target && (isDoneColumn(target) || isReviewColumn(target))) {
          throw new BoardError("Create the card in an earlier column. Review and Done need a delivery comment and a passing delivery_check for it.")
        }
        const { card, board: next } = createCard(data, {
          ...fields, ...parentField(parentID), issueType: type, columnId: target?.id,
        }, env)
        return { board: notifyForChange(next, undefined, card, env), result: { cardID: card.id, change: "created", columnId: card.columnId, ...reopened(data, next, card.id) } }
      })),
    tool("update", { ...cardID, title: opt(str), ...editable, parentID: opt(S.NullOr(str)) },
      "Update a project card's fields. Set parentID to put it under another card, or null to remove its parent; an open card put under a Done card moves that card back to In Progress (`reopened`). Use kanban.move to change columns.",
      (input, identity) => board.edit(identity, (data) => {
        const { cardID, type, parentID, ...fields } = input
        const previous = requireCard(data, cardID)
        const env = defaultEnv(identity.actor)
        const next = updateCard(data, cardID, { ...fields, ...parentField(parentID), ...(type && { issueType: type }) }, env)
        return { board: notifyForChange(next, previous, requireCard(next, cardID), env), result: { cardID, change: "updated", ...reopened(data, next, cardID) } }
      })),
    tool("comment", { ...cardID, body: str, kind: opt(S.Literal("delivery")) }, "Comment on a card; set kind to delivery for a delivery note with a file path or URL.",
      (input, identity) => board.edit(identity, (data) => {
        const env = defaultEnv(identity.actor)
        const { cardID, body, kind } = input
        const { comment, board: next } = addComment(data, cardID, body, env, null, kind, identity.sessionID)
        return { board: notifyForComment(next, cardID, body, env), result: { cardID, change: "commented", commentID: comment.id, kind } }
      })),
    tool("move", { ...chatLine, ...cardID, column: str, index: opt(S.Int) }, "Move a project card to a column by name or ID. Review and Done require your delivery comment with a file path or URL, and a passing delivery_check that named this card. Done also requires the Reviewer's ACCEPT on that delivery, unless the board's Review gate hook is off, removed or not allowed to run. Move the finished subtasks of one epic or story to Review together: they share one Reviewer. When the project is a Git repository, moving a card or subtask to Done returns `commit`: commit that card's finished work then, with named paths and the card ID in the message.",
      async (input, identity) => {
        const repository = findRepository(identity.directory)
        const gate = await host.delivery?.(input.cardID, identity.sessionID, identity.directory ?? "")
        const approval = await host.reviews?.() ?? false
        const started = new Date().toISOString()
        const record = (hookId: GateID, status: GateRun["status"], reason?: string) =>
          host.gate?.({ hookId, cardId: input.cardID, started, status, ...(reason && { reason: clip(reason, 400) }) })
            .catch(() => console.warn("[kanban] Gate result not recorded"))
        let entered: { done: boolean } | undefined
        try {
          const result = await board.edit(identity, (data) => {
            const from = getCard(data, input.cardID)?.columnId
            const moved = moveForAgent(data, input.cardID, input.column, input.index, identity, repository, gate, approval)
            const target = resolveColumn(data, input.column)
            entered = from !== target.id && (isDoneColumn(target) || isReviewColumn(target)) ? { done: isDoneColumn(target) } : undefined
            return moved
          })
          if (entered && gate) await record("delivery-check", "passed")
          if (entered?.done && approval) await record("reviewer-approval", "passed")
          return result
        } catch (error) {
          if (error instanceof GateError) await record(error.gate, "blocked", error.message)
          throw error
        }
      }),
  ] as const
}

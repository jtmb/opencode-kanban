import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { addressIds, bringBoard } from "./board-carry"
import { createCard, defaultEnv } from "./board"
import { emptyBoard, encodeBoard } from "./model"
import { exclusive, read } from "./server-store"

const sha = (value: string) => createHash("sha1").update(value).digest("hex")
const ROOT = "a".repeat(40), OTHER_ROOT = "b".repeat(40), DIR = "/work/62R3D"
const UPPER = sha("git-remote:github.com/jtmb/62R3D"), LOWER = sha("git-remote:github.com/jtmb/62r3d")

function setup() {
  const data = new Map<string, unknown>()
  const store = {
    get: async (key: string) => structuredClone(data.get(key)),
    set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)) },
  }
  const board = (id: string, ...titles: string[]) => {
    let next = emptyBoard()
    for (const title of titles) next = createCard(next, { title, columnId: "todo" }, defaultEnv()).board
    data.set(`board.${id}`, { doc: encodeBoard(next), version: 7 })
  }
  const titles = async (id: string) => (await read(store, id))?.board.cards.map((card) => card.title).sort()
  return { data, store, board, titles }
}
const repo = (remote: string | null, root: string | null = ROOT) => async (args: readonly string[]) => {
  const answer = args[0] === "rev-list" ? root : remote
  return { code: answer ? 0 : 128, stdout: answer ? `${answer}\n` : "", stderr: "" }
}
const remote = "https://github.com/jtmb/62R3D.git"

test("the ids match the ones OpenCode made before and after 2.7.0", () => {
  expect(addressIds(remote)).toEqual([
    "779eff8c657366d250cf2de66e7bbc87a73d92b8", "f18e621a6b856a1287d003cb8a062f88cc9a0499",
  ])
  for (const same of ["git@github.com:jtmb/62R3D.git", "ssh://git@GitHub.com/jtmb/62R3D", "https://user:x@github.com/jtmb/62R3D/"]) {
    expect(addressIds(same)).toEqual([UPPER, LOWER])
  }
  for (const none of ["", "file:///srv/repo.git", "../repo", "https://github.com/"]) expect(addressIds(none)).toEqual([])
})

test("a board under the address with capitals opens under the lowercase id, with its hooks", async () => {
  const { data, store, board, titles } = setup()
  board(UPPER, "one", "two")
  const old = structuredClone(data.get(`board.${UPPER}`))
  data.set(`hooks:${UPPER}`, { revision: 3, hooks: [], grants: [] })
  expect(await bringBoard(store, LOWER, DIR, repo(remote))).toEqual([UPPER])
  expect(await titles(LOWER)).toEqual(["one", "two"])
  expect(data.get(`hooks:${LOWER}`)).toEqual({ revision: 3, hooks: [], grants: [] })
  expect(data.get(`board.${UPPER}`)).toEqual(old)
})

test("cards made on the new board stay, the old ones join once, and a deleted card does not return", async () => {
  const { store, data, board, titles } = setup()
  board(UPPER, "old")
  board(LOWER, "new")
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["new", "old"])
  const saved = (await read(store, LOWER))!
  expect(saved.version).toBeGreaterThan(7)
  data.set(`board.${LOWER}`, {
    doc: encodeBoard({ ...saved.board, cards: saved.board.cards.filter((card) => card.title !== "old") }), version: saved.version + 1,
  })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["new"])
})

test("a board from before the remote was added joins, but only one project takes it", async () => {
  const { store, board, titles } = setup()
  board(ROOT, "first")
  expect(await bringBoard(store, LOWER, DIR, repo(remote))).toEqual([UPPER, ROOT])
  expect(await titles(LOWER)).toEqual(["first"])
  const fork = sha("git-remote:github.com/else/fork")
  expect(await bringBoard(store, fork, "/work/fork", repo("https://github.com/else/fork"))).toEqual([])
  expect(await titles(fork)).toBeUndefined()
})

test("a copy does not take the board of a repository still used without a remote", async () => {
  const { store, board, titles } = setup()
  board(ROOT, "mine")
  await bringBoard(store, ROOT, "/work/local", repo(null))
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toBeUndefined()
  // That repository gets a remote later: its board follows.
  const next = sha("git-remote:github.com/jtmb/local")
  await bringBoard(store, next, "/work/local", repo("https://github.com/jtmb/local"))
  expect(await titles(next)).toEqual(["mine"])
})

test("a renamed remote brings the board, and going back brings the newest one", async () => {
  const { store, data, board, titles } = setup()
  const renamed = sha("git-remote:github.com/jtmb/renamed")
  board(LOWER, "one")
  await bringBoard(store, LOWER, DIR, repo(remote))
  await bringBoard(store, renamed, DIR, repo("https://github.com/jtmb/renamed"))
  expect(await titles(renamed)).toEqual(["one"])
  const saved = (await read(store, renamed))!
  const more = createCard(saved.board, { title: "two", columnId: "todo" }, defaultEnv()).board
  data.set(`board.${renamed}`, { doc: encodeBoard(more), version: saved.version + 1 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["one", "two"])
})

test("another repository in the same folder does not get the board", async () => {
  const { store, board, titles } = setup()
  board(LOWER, "one")
  await bringBoard(store, LOWER, DIR, repo(remote))
  const other = sha("git-remote:github.com/jtmb/other")
  expect(await bringBoard(store, other, DIR, repo("https://github.com/jtmb/other", OTHER_ROOT))).toEqual([])
  expect(await titles(other)).toBeUndefined()
})

test("a board shared through GitHub Sync, an unreadable one and a missing Git change nothing", async () => {
  const { store, data, board } = setup()
  board(UPPER, "old")
  board(LOWER, "shared")
  data.set(`board.${LOWER}`, { ...(data.get(`board.${LOWER}`) as object), sync: { config: { owner: "x" }, pending: [], conflicts: [], recovery: [], privateBackups: [] } })
  const shared = structuredClone(data.get(`board.${LOWER}`))
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.get(`board.${LOWER}`)).toEqual(shared)
  data.set(`board.${LOWER}`, { doc: "broken", version: 2 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.get(`board.${LOWER}`)).toEqual({ doc: "broken", version: 2 })
  data.delete(`board.${LOWER}`)
  expect(await bringBoard(store, LOWER, DIR, async () => { throw Error("no git") })).toEqual([])
  expect(data.has(`board.${LOWER}`)).toBe(false)
})

test("boards that share some cards: the missing old cards still join", async () => {
  const { store, data, board, titles } = setup()
  board(UPPER, "shared", "only old")
  const old = (await read(store, UPPER))!.board
  const partial = createCard({ ...old, cards: old.cards.filter((card) => card.title === "shared") }, { title: "new", columnId: "todo" }, defaultEnv()).board
  data.set(`board.${LOWER}`, { doc: encodeBoard(partial), version: 3 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["new", "only old", "shared"])
})

test("a webhook already sent for the old board is not sent again: its receipt comes along", async () => {
  const { store, data, board } = setup()
  board(UPPER, "one")
  data.set(`hookWebhook:${UPPER}`, { id: "job", outcome: "sent" })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.get(`hookWebhook:${LOWER}`)).toEqual({ id: "job", outcome: "sent" })
})

test("a start that stopped before it noted the folder's new id does not undo edits made since", async () => {
  const { store, data, board, titles } = setup()
  board(UPPER, "one")
  data.set(`place:${DIR}`, { id: UPPER, root: ROOT })
  await bringBoard(store, LOWER, DIR, repo(remote))
  const saved = (await read(store, LOWER))!
  const more = createCard(saved.board, { title: "two", columnId: "todo" }, defaultEnv()).board
  data.set(`board.${LOWER}`, { doc: encodeBoard(more), version: saved.version + 1 })
  data.set(`place:${DIR}`, { id: UPPER, root: ROOT })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["one", "two"])
})

test("a chat with the earlier id belongs to this board also when there was no board yet", async () => {
  const { store } = setup()
  expect(await bringBoard(store, LOWER, DIR, repo(remote))).toEqual([UPPER])
})

test("an old board without cards still brings its hook settings and webhook receipt, also after a second start", async () => {
  for (const there of [false, true]) {
    const { store, data, board, titles } = setup()
    board(UPPER)
    if (there) board(LOWER, "new")
    const hooks = { revision: 3, hooks: [], grants: [], destinations: ["https://example.org/hook"] }
    data.set(`hooks:${UPPER}`, hooks)
    data.set(`hookWebhook:${UPPER}`, { id: "job", outcome: "sent" })
    for (let start = 0; start < 2; start++) {
      await bringBoard(store, LOWER, DIR, repo(remote))
      expect(data.get(`hooks:${LOWER}`)).toEqual(hooks)
      expect(data.get(`hookWebhook:${LOWER}`)).toEqual({ id: "job", outcome: "sent" })
      expect(await titles(LOWER)).toEqual(there ? ["new"] : [])
    }
  }
})

test("hook settings come along when there was never a board, and never replace newer ones", async () => {
  const { store, data } = setup()
  data.set(`hooks:${UPPER}`, { revision: 3 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.get(`hooks:${LOWER}`)).toEqual({ revision: 3 })
  data.set(`hooks:${LOWER}`, { revision: 4 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.get(`hooks:${LOWER}`)).toEqual({ revision: 4 })
})

test("a project that could not take the first-commit board does not claim it", async () => {
  const { store, data, board, titles } = setup()
  board(ROOT, "first")
  data.set(`board.${LOWER}`, { doc: "broken", version: 2 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(data.has(`firstCommit:${ROOT}`)).toBe(false)
  data.delete(`board.${LOWER}`)
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["first"])
  expect(data.get(`firstCommit:${ROOT}`)).toBe(LOWER)
})

test("a refused board is tried again later, whichever id it is under, also after another id change", async () => {
  const unknown = "c".repeat(40), renamed = sha("git-remote:github.com/jtmb/renamed")
  for (const from of [ROOT, unknown]) for (const again of [LOWER, renamed]) {
    const { store, data, board, titles } = setup()
    board(from, "first")
    data.set(`place:${DIR}`, { id: from, root: ROOT })
    data.set(`board.${LOWER}`, { doc: "broken", version: 2 })
    await bringBoard(store, LOWER, DIR, repo(remote))
    expect(data.has(`firstCommit:${ROOT}`)).toBe(false)
    board(LOWER, "since")
    await bringBoard(store, again, DIR, repo(again === LOWER ? remote : "https://github.com/jtmb/renamed"))
    expect(await titles(again)).toEqual(["first", "since"])
    if (from === ROOT) expect(data.get(`firstCommit:${ROOT}`)).toBe(again)
    // Taken now, so nothing waits and a deleted card stays deleted.
    expect(data.get(`place:${DIR}`)).toEqual({ id: again, root: ROOT })
  }
})

test("going back to an earlier id while the newer board is unreadable gets its cards once it can be read", async () => {
  const { store, data, board, titles } = setup()
  const renamed = sha("git-remote:github.com/jtmb/renamed"), other = repo("https://github.com/jtmb/renamed")
  board(LOWER, "one")
  await bringBoard(store, LOWER, DIR, repo(remote))
  await bringBoard(store, renamed, DIR, other)
  const saved = (await read(store, renamed))!
  const more = createCard(saved.board, { title: "two", columnId: "todo" }, defaultEnv()).board
  data.set(`board.${renamed}`, { doc: "broken", version: 20 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["one"])
  data.set(`board.${renamed}`, { doc: encodeBoard(more), version: 21 })
  await bringBoard(store, LOWER, DIR, repo(remote))
  expect(await titles(LOWER)).toEqual(["one", "two"])
})

test("hook settings saved while the old ones are copied win", async () => {
  const { store, data } = setup()
  data.set(`hooks:${UPPER}`, { revision: 3 })
  let save: Promise<unknown> | undefined
  const get = async (key: string) => {
    const value = await store.get(key)
    if (key === `hooks:${LOWER}` && !save) {
      save = exclusive(LOWER, () => store.set(key, { revision: 9 }))
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    return value
  }
  await bringBoard({ ...store, get }, LOWER, DIR, repo(remote))
  await save
  expect(data.get(`hooks:${LOWER}`)).toEqual({ revision: 9 })
})

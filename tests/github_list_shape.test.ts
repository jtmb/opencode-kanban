// GitHubTransport.list against GitHub's real directory response shapes.
// With `Accept: application/vnd.github.object+json` GitHub answers a directory
// as `{ type: "dir", entries: [...] }`, not a bare array. Before the fix every
// real listing failed as "unsafe", so the nested-layout guard could never name
// the `.kanban/` paths (it failed closed with a generic error instead).
import { expect, test } from "bun:test"
import { createGitHubTransport, GitHubError, type CommandRunner } from "../src/sync/github"

const repo = { id: "12345", nameWithOwner: "owner/board-repo" }
const branch = "main"
const at = "a".repeat(40)

const http = (body: string): Awaited<ReturnType<CommandRunner>> =>
  ({ code: 0, stdout: `HTTP/2.0 200 Fixture\r\n\r\n${body}`, stderr: "" })
const json = (value: unknown) => http(JSON.stringify(value))
const metadata = json({ id: 12345, full_name: repo.nameWithOwner, private: true,
  visibility: "private", default_branch: branch, node_id: "R_fixture" })

function scripted(listing: unknown) {
  const calls: string[][] = []
  const replies = [metadata, json(listing)]
  const transport = createGitHubTransport(async (args) => {
    const reply = replies[calls.push([...args]) - 1]
    if (!reply) throw new Error("Unexpected synthetic runner call")
    return reply
  })
  return { transport, calls }
}

const entry = (path: string, type: string) => ({ name: path.split("/").pop(), path, type, sha: "b".repeat(40) })

test("an object+json directory answer is listed: files and dirs kept, symlinks and submodules skipped", async () => {
  const { transport, calls } = scripted({
    type: "dir", path: ".kanban", name: ".kanban", sha: "c".repeat(40),
    entries: [entry(".kanban/board.json", "file"), entry(".kanban/boards", "dir"), entry(".kanban/receipts", "dir"),
      entry(".kanban/link", "symlink"), entry(".kanban/module", "submodule")],
  })
  const result = await transport.list!(repo, branch, ".kanban", at)
  expect(result.commit).toBe(at)
  expect(result.entries).toEqual([
    { path: ".kanban/board.json", type: "file" },
    { path: ".kanban/boards", type: "dir" },
    { path: ".kanban/receipts", type: "dir" },
  ])
  // The listing still asks for the object media type at the exact commit.
  expect(calls[1]).toContain("Accept: application/vnd.github.object+json")
  expect(calls[1].some((arg) => arg.endsWith(`/contents/.kanban?ref=${at}`))).toBe(true)
})

test("a bare array answer is still accepted", async () => {
  const { transport } = scripted([entry(".kanban/boards", "dir")])
  expect((await transport.list!(repo, branch, ".kanban", at)).entries).toEqual([{ path: ".kanban/boards", type: "dir" }])
})

test("an empty object+json directory is an empty listing", async () => {
  const { transport } = scripted({ type: "dir", path: ".kanban", entries: [] })
  expect((await transport.list!(repo, branch, ".kanban", at)).entries).toEqual([])
})

for (const [label, body] of [
  ["a file answer at the directory path", { type: "file", path: ".kanban", size: 2, sha: "d".repeat(40) }],
  ["a dir object without an entries array", { type: "dir", path: ".kanban" }],
  ["a dir object whose entries is not an array", { type: "dir", path: ".kanban", entries: {} }],
  ["an entry outside the listed directory", { type: "dir", path: ".kanban", entries: [entry("elsewhere/x.json", "file")] }],
  ["a nested entry path", { type: "dir", path: ".kanban", entries: [entry(".kanban/boards/index.json", "file")] }],
  ["a non-object entry", { type: "dir", path: ".kanban", entries: ["boards"] }],
] as const) {
  test(`fails closed as unsafe: ${label}`, async () => {
    const { transport } = scripted(body)
    const error = await transport.list!(repo, branch, ".kanban", at).then(() => undefined, (e) => e)
    expect(error).toBeInstanceOf(GitHubError)
    expect((error as GitHubError).code).toBe("unsafe")
  })
}

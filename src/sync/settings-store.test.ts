import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ownershipKey, type SyncConfig } from "./config"
import { readConfigFile, removeProject, writeProject } from "./settings-store"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function settingsFile() {
  const root = await mkdtemp(join(tmpdir(), "kanban-settings-store-"))
  roots.push(root)
  return join(root, "sync.json")
}

const config = (overrides: Partial<SyncConfig> = {}): SyncConfig => ({
  version: 1,
  boardId: "board-shared-0001",
  repo: { id: "R_shared", nameWithOwner: "owner/shared" },
  branch: "main",
  path: "boards/shared.json",
  intervalMs: 30_000,
  paused: false,
  mode: "join",
  replica: { name: "Desktop" },
  ...overrides,
})

const alreadyBound = /already bound to another project/

describe("owner settings bindings", () => {
  test("a new project cannot bind a target another project already owns", async () => {
    const file = await settingsFile()
    await writeProject(file, "project-one", config())
    const before = await readFile(file, "utf8")
    // The effective identity is board, repository and branch. Setup fields and
    // the configured path do not make the same board a different connection.
    for (const change of [
      { replica: { name: "Another Desktop" } },
      { paused: true },
      { mode: "seed" as const },
      { intervalMs: 60_000 as const },
      { path: "boards/legacy-other.json" },
    ]) {
      await expect(writeProject(file, "project-two", config(change))).rejects.toThrow(alreadyBound)
    }
    expect(await readFile(file, "utf8")).toBe(before)
    expect(Object.keys(await readConfigFile(file))).toEqual(["project-one"])
  })

  test("same-key edits, sibling projects and unrelated entries stay writable", async () => {
    const file = await settingsFile()
    await writeProject(file, "project-one", config())
    // Same key, same target: ordinary pause/interval edits are not a new binding.
    await writeProject(file, "project-one", config({ intervalMs: 60_000, paused: true }))
    // Siblings are actually distinct board IDs, not one board under another path.
    await writeProject(file, "project-board", config({ boardId: "board-other-0002" }))
    await writeProject(file, "project-branch", config({ boardId: "board-branch-0003", branch: "release/1" }))
    // Same board ID and branch under a different repository is also distinct.
    await writeProject(file, "project-repo", config({ boardId: "board-repo-0004", repo: { id: "R_other", nameWithOwner: "owner/other" } }))
    // One board cannot be saved twice under two configured paths.
    await expect(writeProject(file, "project-path", config({ path: "boards/other.json" }))).rejects.toThrow(alreadyBound)
    // An unrelated entry already in the file is preserved byte for byte.
    const unrelated = config({ boardId: "board-unrelated-1", repo: { id: "R_unrelated", nameWithOwner: "owner/unrelated" } })
    await writeProject(file, "project-unrelated", unrelated)
    await writeProject(file, "project-last", config({ boardId: "board-last-0003" }))

    const projects = await readConfigFile(file)
    expect(Object.keys(projects).sort()).toEqual([
      "project-board", "project-branch", "project-last", "project-one",
      "project-repo", "project-unrelated",
    ])
    expect(projects["project-one"]).toMatchObject({ intervalMs: 60_000, paused: true })
    expect(projects["project-unrelated"]).toEqual(unrelated)
    expect(new Set(Object.values(projects).map(ownershipKey)).size).toBe(Object.keys(projects).length)
  })

  test("pre-existing duplicate bindings stay readable, editable and removable", async () => {
    const file = await settingsFile()
    const work = config({ replica: { name: "Work" } })
    // Same board, repository and branch as `work`, only the configured path differs.
    const core = config({ path: "boards/other.json", replica: { name: "veyra-core" }, paused: true })
    await writeFile(file, `${JSON.stringify({ version: 1, projects: { "project-work": work, "project-core": core } }, null, 2)}\n`)

    // Reading never rejects an existing duplicate.
    expect(await readConfigFile(file)).toEqual({ "project-work": work, "project-core": core })

    // Editing one duplicate is a same-key edit: the guard neither rewrites nor removes the other.
    await writeProject(file, "project-core", { ...core, intervalMs: 60_000 })
    expect(await readConfigFile(file)).toEqual({
      "project-work": work,
      "project-core": { ...core, intervalMs: 60_000 },
    })

    // A third new binding to the same effective board is still refused.
    await expect(writeProject(file, "project-third", config({ path: "boards/third.json" }))).rejects.toThrow(alreadyBound)
    expect(Object.keys(await readConfigFile(file)).sort()).toEqual(["project-core", "project-work"])

    // Removing one duplicate leaves the other untouched.
    await removeProject(file, "project-work")
    expect(await readConfigFile(file)).toEqual({ "project-core": { ...core, intervalMs: 60_000 } })
  })

  test("concurrent new bindings of one board under two paths leave exactly one project bound", async () => {
    const file = await settingsFile()
    const results = await Promise.allSettled([
      writeProject(file, "project-a", config()),
      writeProject(file, "project-b", config({ path: "boards/other.json" })),
    ])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    const projects = await readConfigFile(file)
    expect(Object.keys(projects)).toHaveLength(1)
    expect(new Set(Object.values(projects).map(ownershipKey)).size).toBe(1)
    await expect(writeProject(file, "project-c", config({ path: "boards/third.json" }))).rejects.toThrow(alreadyBound)
  })
})

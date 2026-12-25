import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deserialize, serialize } from "node:v8"
import { settingsHandlers } from "../src/settings/handlers"
import { backupBoard, readConfigFile } from "../src/sync/settings-store"
import { existingIdentityStore, identityStore } from "../src/sync/identity"

export async function withProfiles(report, run) {
  const root = await mkdtemp(join(tmpdir(), "kanban-profiles-"))
  try {
    await run(root)
  } finally {
    try {
      let bytes = 0
      for (const path of await readdir(root, { recursive: true })) {
        const entry = await stat(join(root, path))
        if (entry.isFile()) bytes += entry.size
      }
      report(`Disposable profiles: ${bytes} bytes`)
    } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
  }
}

export function profile(root, name, projectID) {
  const home = join(root, name), file = join(home, "sync.json")
  const scope = { server: "sidecar", sessionID: "ses_a", projectID }
  const caller = { window: 1, signal: new AbortController().signal }
  const handlers = settingsHandlers(async input => {
    assert.deepEqual(input, scope)
    return { owner: true, code: "owner", reason: "Test profile owns this project" }
  }, { home, file })
  const readProjects = () => readConfigFile(file)
  const readConfig = async () => (await readProjects())[projectID]
  const backup = async ({ doc, version }) => {
    const filename = await handlers.backup({ ...scope, doc, version }, caller)
    assert.ok(filename.includes(`-v${version}-`))
    assert.equal(await readFile(join(home, "backups", filename), "utf8"), doc)
    return filename
  }
  return {
    readProjects, readConfig, backup, identity: identityStore(projectID, home),
    async ownerFiles() {
      const names = (await readdir(home)).filter(n => n !== "backups").sort()
      return Promise.all(names.map(async n => [n, await readFile(join(home, n), "utf8")]))
    },
    serverBackup: (doc, version) => backupBoard(home, doc, version),
    existingIdentity: boundId => existingIdentityStore(projectID, home)({ boundId }),
    read: () => handlers.read(scope, caller),
    save: value => handlers.writeProject(value, caller),
    remove: value => handlers.removeProject(value, caller),
    // The host's Board KV store is simulated; snapshot it only after shutdown.
    snapshot: entries => writeFile(join(home, "store.bin"), serialize(entries), { flag: "wx" }),
    async reopen() {
      const snapshot = join(home, "store.bin")
      const entries = deserialize(await readFile(snapshot))
      await rm(snapshot)
      return entries
    },
    async evidence(expectedCards = name === "A" ? 286 : 0, expectedBackups = 2) {
      const dir = join(home, "backups")
      const names = (await readdir(dir)).sort()
      assert.equal(names.length, expectedBackups)
      const docs = await Promise.all(names.map(n => readFile(join(dir, n), "utf8")))
      for (const doc of docs) assert.equal(doc, docs[0])
      assert.equal(JSON.parse(docs[0]).cards.length, expectedCards)
      return { names, docs, settings: await readFile(file, "utf8") }
    },
  }
}

import assert from "node:assert/strict"
import { addComment, createCard, updateCard } from "../src/board"
import { testEnv } from "../src/testkit"
import { emptyBoard } from "../src/model"
import { read, setConfig, write } from "../src/server-store"
import { bindingActions } from "../src/sync/bind"
import { profile, withProfiles } from "./board-profiles.mjs"
import { encodeRemote, GitHubError, validateRemote } from "../src/sync/github"
import { layoutTransport } from "../src/sync/layout-remote"
import { encodeIndex, parseIndex } from "../src/sync/layout"
import { repoLocalBranchPolicy } from "../src/sync/library"
import { projectBoard } from "../src/sync/projection"
import { KANBAN_DATA_BRANCH as branch, movedLayoutTransport, repoLocalTransport } from "../src/sync/repo-local-remote"
import { startWorker, workerStore } from "../src/sync/worker"
import { withBoardGit } from "./board-git.mjs"

const repo = { id: "12345", nameWithOwner: "fixture/boards" }
const boardId = "board-gui-1", projectID = "a", path = "board.json"
const columns = ["todo", "in_progress", "review", "done"]

// Linear, exact-head GitHub substitute. Only the seed and actual workers write.
function memoryRemote() {
  const history = new Map()
  const head = () => history.size.toString(16).padStart(40, "0")
  history.set("1".padStart(40, "0"), new Map())
  const transport = {
    async repo() { return { id: repo.id, private: true, defaultBranch: "main" } },
    async head() { return head() },
    async read(_, ref, file, commit = head()) {
      assert.equal(ref, branch)
      const text = history.get(commit)?.get(file)
      if (text === undefined) throw new GitHubError("missing")
      return { text, commit, blob: `blob:${file}` }
    },
    async assertDescendant(_, prev, next) {
      assert.ok(history.has(prev) && history.has(next) && next >= prev)
    },
    async commit(_, request) {
      assert.equal(request.branch, branch)
      if (request.expectedHead !== head()) throw new GitHubError("conflict")
      const files = new Map(history.get(head()))
      for (const file of request.files ?? [request]) {
        assert.ok(file.path.startsWith(".kanban/"))
        files.set(file.path, file.text)
      }
      const next = (history.size + 1).toString(16).padStart(40, "0")
      history.set(next, files)
      return { head: next }
    },
  }
  return { head, connect: () => transport }
}

async function remoteBoard({ head, connect, migrate, rollback, onboarding }) {
  const board = fixtureBoard()
  if (onboarding) {
    const ref = onboarding.checkout ? branch : "main"
    const client = name => onboarding.checkout
      ? repoLocalTransport({ repo, branch, defaultBranch: "main", transport: connect(name) }) : connect(name)
    const transport = client("observer")
    const branchPolicy = onboarding.checkout ? await repoLocalBranchPolicy({ transport, repo, branch }) : undefined
    const layout = layoutTransport({ transport, repo, branch: ref, projectId: boardId, legacyPath: path, branchPolicy })
    return { branch: ref, client, head, layout, onboarding, join: { board } }
  }
  if (migrate) return movedBoard(board, head, connect, migrate, rollback)
  const client = name => repoLocalTransport({ repo, branch, defaultBranch: "main", transport: connect(name) })
  const transport = client("seed")
  const branchPolicy = await repoLocalBranchPolicy({ transport, repo, branch })
  const layout = layoutTransport({ transport, repo, branch, projectId: boardId,
    name: "GUI peers", legacyPath: path, branchPolicy })
  await layout.commit(repo, { branch, expectedHead: head(), path,
    text: encodeRemote(boardId, board, {}, []), message: "Seed fixture" })
  return { branch, client, head, layout, join: { board, head: head(), accepted: {} } }
}

async function movedBoard(board, head, connect, migrate, rollback) {
  const branch = "main"
  const target = { repo, branch, defaultBranch: branch, projectId: boardId, legacyPath: path }
  const legacy = () => layoutTransport({ ...target, name: "GUI peers", transport: connect("seed") })
  const root = legacy()
  const sealed = { "prior-client": { ids: Array.from({ length: 2000 }, (_, i) => `prior-client:${i + 1}`) } }
  const accepted = { "prior-client": { ids: ["prior-client:2001"] } }
  await root.commit(repo, { branch, expectedHead: head(), path,
    text: encodeRemote(boardId, board, sealed, []), message: "Original root fixture" })
  await root.commit(repo, { branch, expectedHead: head(), path,
    text: encodeRemote(boardId, board, accepted, []), message: "Archive first receipt" },
    [{ replica: "prior-client", ids: sealed["prior-client"].ids }])
  const prior = head()
  const before = await root.read(repo, branch, path, prior)
  const approval = { boardId, repo, branch, migrationCommit: migrate() }
  let enabled = true
  const client = name => movedLayoutTransport(connect(name), approval, async () => {
    if (!enabled) throw new GitHubError("unsafe")
  })
  const layout = layoutTransport({ ...target, transport: client("seed") })
  const after = await layout.read(repo, branch, path, head())
  assert.equal(after.text, before.text)
  assert.deepEqual(after.sealed, sealed)
  return { branch, client, head, layout, join: { board, head: prior, accepted },
    async restore() {
      const latest = await layout.read(repo, branch, path, head())
      enabled = false
      const restored = await legacy().read(repo, branch, path, rollback())
      assert.equal(restored.text, latest.text)
      assert.deepEqual(restored.sealed, sealed)
      assert.equal((await legacy().read(repo, branch, path, prior)).text, before.text)
      this.client = connect
      this.layout = legacy()
      return sealed
    } }
}

function fixtureBoard() {
  // Match the original 286-card split, including finished children whose
  // column is different from their parent's. No actual board data is used.
  const env = testEnv()
  let seed = emptyBoard()
  const ids = []
  for (let i = 0; i < 154; i++) {
    const result = createCard(seed, { title: `Ticket ${i}`, columnId: i ? "done" : "todo" }, env)
    ids.push(result.card.id)
    seed = result.board
  }
  for (let i = 0; i < 132; i++) {
    seed = createCard(seed, { title: `Part ${i}`, parentId: ids[i], issueType: "subtask",
      columnId: i < 130 ? "done" : "todo" }, env).board
  }
  seed = addComment(seed, ids[0], "Preserve this discussion", env).board
  return projectBoard(seed).board
}

// Keep the baseline outside the simulated host so a restart cannot silently
// adopt a changed queue, regenerated identity or overwritten configuration.
async function protectOtherProject({ root, baselines }, name, store, resume) {
  const key = "unrelated"
  const other = profile(root, name, key)
  if (!resume) {
    const config = { version: 1, boardId: "other-board", repo: { id: "98765", nameWithOwner: "fixture/unrelated" },
      branch: "main", path, intervalMs: 30000, paused: true, mode: "seed", replica: { name: `Other ${name}` } }
    await other.save({ server: "sidecar", sessionID: "ses_a", projectID: key, config })
    await setConfig(store, key, await other.readConfig(), undefined, other.identity)
    const env = testEnv()
    const initial = await read(store, key)
    const created = createCard(initial.board, { title: `Private ${name}` }, env).board
    await write(store, key, created, initial.version)
    const current = await read(store, key)
    const title = `Unsent edit ${name}`
    await write(store, key, updateCard(current.board, current.board.cards[0].id, { title }, env), current.version)
    const saved = await read(store, key)
    assert.equal(saved.board.cards[0].title, title)
    assert.ok(saved.sync.pending.length > current.sync.pending.length)
    assert.equal(saved.sync.config.paused, true)
    const boundId = saved.sync.config.replica.id
    baselines.set(name, { boundId, identity: await other.existingIdentity(boundId),
      settings: await other.readConfig(), record: await store.get(`board.${key}`) })
  }
  const baseline = baselines.get(name)
  assert.ok(baseline.record && baseline.settings.paused)
  return async () => {
    assert.deepEqual(await other.readConfig(), baseline.settings)
    assert.deepEqual(await other.existingIdentity(baseline.boundId), baseline.identity)
    assert.deepEqual(await store.get(`board.${key}`), baseline.record)
    const active = await read(store, projectID)
    if (active?.sync?.config) assert.notEqual(active.sync.config.replica.id, baseline.boundId)
  }
}

async function launch(remote, name, mount, resume = false) {
  const selecting = remote.onboarding?.selectBeta
  const targetId = selecting ? "beta-board" : boardId
  const disk = remote.onboarding && profile(remote.onboarding.root, name, projectID)
  const entries = resume ? await disk.reopen() : new Map()
  const store = {
    get: async key => structuredClone(entries.get(key)),
    set: async (key, value) => { entries.set(key, structuredClone(value)) },
  }
  const checkOther = disk && await protectOtherProject(remote.onboarding, name, store, resume)
  await checkOther?.()
  const identity = disk?.identity ?? (async () => ({ version: 1, replicaId: `replica-${name}`, name, createdAt: "2026-01-01T00:00:00.000Z" }))
  let config, worker
  let now = 0
  const sleepers = new Map()
  const peer = { entries, store, disk, writes: [], keepMounted: name === "B", wake: () => worker.localWrite() }
  const start = () => startWorker({
    store: workerStore(store, projectID, identity), transport: remote.client(name),
    readConfig: disk?.readConfig ?? (async () => config), now: () => now,
    sleep: (ms, signal) => new Promise(resolve => {
      const wake = () => { signal.removeEventListener("abort", wake); sleepers.delete(wake); resolve() }
      sleepers.set(wake, now + ms)
      if (signal.aborted) wake()
      else signal.addEventListener("abort", wake, { once: true })
    }),
    changed: version => peer.changed({ projectID, version }), emit() {}, log() {},
  })
  try {
    if (resume) {
      const saved = await disk.readConfig()
      assert.equal(saved.boardId, targetId)
      assert.equal(saved.branch, remote.branch)
      assert.deepEqual(saved.repo, repo)
      assert.equal(Boolean(saved.repoLocal), remote.onboarding.checkout)
      assert.equal(saved.paused, false)
      assert.deepEqual(await disk.read(), [{ projectID, name: saved.replica.name }])
    } else if (remote.onboarding) {
      assert.deepEqual(await disk.read(), [])
      if (!selecting && (name === "A" || remote.onboarding.refuse)) await write(store, projectID, remote.join.board, 0)
      const checkout = remote.onboarding.checkout
      const binding = authority => bindingActions({
        transport: remote.client(name), store: workerStore(store, projectID, identity),
        readConfig: disk.readConfig, readProjects: disk.readProjects,
        projectKey: projectID, projectName: "GUI peers", makeBoardId: () => name === "A" ? boardId : "unused-id",
        changed: version => peer.changed({ projectID, version }), backup: disk.serverBackup,
        repoLocal: authority ? { mode: "scoped", authority } : { mode: "default" },
      })
      let actions = checkout ? undefined : binding()
      peer.setup = {
        repo,
        approve(target) {
          assert.ok(checkout && !actions)
          assert.equal(target.id, repo.id)
          assert.equal(target.nameWithOwner, repo.nameWithOwner)
          actions = binding({ project: projectID, repo, branch, checkout: target.checkout })
        },
        preview: draft => actions.preview(draft),
        async bind() {
          await checkOther()
          await remote.onboarding.beforeBind?.(disk)
          await actions.bind()
          await checkOther()
          worker = start()
        },
      }
    } else {
      config = { version: 1, boardId, repo, branch: remote.branch, path, ...(!remote.restore && { repoLocal: true }),
        intervalMs: 30000, paused: false, mode: "join", replica: { name } }
      await setConfig(store, projectID, config, { expectedVersion: 0, join: structuredClone(remote.join) }, identity)
      worker = start()
    }
    const gui = mount(peer)
    if (remote.onboarding?.refuse) {
      try {
        const records = structuredClone(entries)
        let files = await disk.ownerFiles()
        if (remote.onboarding.moveAfterSave) {
          remote.onboarding.beforeBind = async saved => {
            const config = await saved.readConfig()
            assert.equal(config.mode, "join")
            assert.equal(config.boardId, "beta-board")
            assert.equal(config.approval.head, remote.head())
            const local = await read(store, projectID)
            assert.equal(config.approval.version, local.version)
            assert.equal(local.board.cards.length, 286)
            files = await saved.ownerFiles()
            await remote.onboarding.moveAfterSave()
          }
        }
        await remote.onboarding.refuse(gui, repo, async (removed = false) => {
          assert.equal(worker, undefined)
          assert.deepEqual(entries, records)
          if (removed) {
            assert.equal(await disk.readConfig(), undefined)
            remote.onboarding.beforeBind = undefined
          } else assert.deepEqual(await disk.ownerFiles(), files)
          await checkOther()
        })
      } finally { if (!worker) gui.close() }
      if (!remote.onboarding.moveAfterSave) return
      if (remote.onboarding.identityDestination) {
        assert.equal(worker, undefined, "changed destination identity must refuse before any worker starts")
        return
      }
      assert.ok(worker)
      const config = await disk.readConfig()
      assert.equal(config.approval.head, remote.head())
      assert.equal(config.boardId, "beta-board")
      assert.equal(config.mode, "join")
    }
    else if (resume) worker = start()
    else if (remote.onboarding) {
      const before = remote.head()
      await remote.onboarding.setup(gui, name, repo, remote.onboarding.checkout)
      assert.ok(worker)
      const config = await disk.readConfig()
      assert.equal(config.mode, name === "A" && !selecting ? "seed" : "join")
      assert.equal(config.boardId, targetId)
      assert.equal(config.branch, remote.branch)
      assert.equal(config.approval.head, before)
      assert.equal(config.intervalMs, 60000)
      assert.equal(remote.head() === before, name === "B" || !!selecting)
    }
    await checkOther?.()
    return { name, gui, store, disk, checkOther, get worker() { return worker }, writes: peer.writes,
      restart() {
        assert.equal(sleepers.size, 0)
        worker = start()
      }, async advance(ms, state = "connected") {
      now += ms
      for (const [wake, due] of sleepers) if (due <= now) wake()
      await worker.idle()
      assert.equal(worker.status().state, state, JSON.stringify(worker.status()))
      await checkOther?.()
    } }
  } catch (error) { await worker?.stop(); throw error }
}

const summary = cards => cards.map(({ id, title, parentId, columnId, issueType }) =>
  [id, title, parentId, columnId, issueType]).sort()

export async function runBoardPeers(mount, flush, report, drive, realGit = false) {
  const run = backend => exercise(mount, flush, report, drive, backend)
  if (realGit.setup) return withProfiles(report, root =>
    withBoardGit(realGit.checkout ? branch : "main", report, run, { ...realGit, root, baselines: new Map() }))
  return realGit ? withBoardGit(realGit === "main" ? "main" : branch, report, run) : run(memoryRemote())
}

async function registerBoards(remote, beta) {
  const transport = remote.client("seed")
  const branchPolicy = remote.onboarding.checkout ? await repoLocalBranchPolicy({ transport, repo, branch }) : undefined
  const alpha = createCard(emptyBoard(), { title: "Only on Alpha" }, testEnv()).board
  const layouts = {}
  for (const [id, name, board] of [["alpha-board", "Alpha", alpha], ["beta-board", "Beta", beta]]) {
    const layout = layoutTransport({ transport, repo, branch: remote.branch, projectId: id, name, legacyPath: path, branchPolicy })
    await layout.commit(repo, { branch: remote.branch, expectedHead: remote.head(), path,
      text: encodeRemote(id, projectBoard(board).board, {}, []), message: `Register ${name}` })
    layouts[name] = layout
  }
  return layouts
}

export async function refusedTargets(mount, report, checkout, drive, joinPeer, controls, identityDestination = false) {
  const ref = checkout ? branch : "main"
  await withProfiles(report, root => withBoardGit(ref, report, async backend => {
    let isPrivate = true, attempts = 0
    // Same-name destination identity: the repository name never changes, only
    // the numeric ID behind it (a recreated/transferred remote). Starts equal
    // to the approved identity; moveIdentity flips it before binding.
    let destinationId = repo.id
    const submitted = []
    // Inject below repoLocalTransport so its verified scope stays intact.
    const remote = await remoteBoard({ ...backend, connect(name) {
      const client = backend.connect(name)
      if (name !== "B" && name !== "A") return client
      return { ...client,
        locate: async name => {
          const found = await client.locate(name)
          return destinationId === repo.id ? found
            : { repo: { id: destinationId, nameWithOwner: found.repo.nameWithOwner }, defaultBranch: found.defaultBranch }
        },
        repo: async target => ({ ...await client.repo(target), id: destinationId }),
        check: async target => ({ ...await client.check(target), private: isPrivate }),
        commit: (target, request) => {
          attempts++
          submitted.push((request.files ?? [request]).map(file => file.path))
          return client.commit(target, request)
        },
      }
    } })
    const pair = await registerBoards(remote, emptyBoard())
    let tip = remote.head()
    // The fixture author, not the joining client, moves the registration.
    // Keep the old file readable so a missing document cannot explain refusal.
    async function moveBeta() {
      assert.equal(remote.head(), tip)
      const author = backend.connect("seed")
      const prefix = checkout ? ".kanban/" : ""
      const indexPath = `${prefix}boards/index.json`
      const readAt = (file, head) => author.read(repo, ref, file, head)
      const { value: index } = parseIndex((await readAt(indexPath, tip)).text)
      const beta = index.projects.find(p => p.id === "beta-board")
      assert.equal(beta.file, "boards/beta.json")
      const old = `${prefix}${beta.file}`
      const original = await readAt(old, tip)
      const alpha = (await pair.Alpha.read(repo, ref, path, tip)).text
      index.retired.push(beta.file)
      beta.file = "boards/beta-moved.json"
      const moved = `${prefix}${beta.file}`
      const result = await author.commit(repo, { branch: ref, expectedHead: tip, message: "Move Beta registration",
        files: [{ path: indexPath, text: encodeIndex(index) }, { path: moved, text: original.text }] })
      assert.notEqual(result.head, tip)
      tip = result.head
      assert.equal((await readAt(old, tip)).blob, original.blob)
      assert.equal((await readAt(moved, tip)).blob, original.blob)
      assert.equal((await pair.Alpha.read(repo, ref, path, tip)).text, alpha)
      report(`Fixture moved ${old} to ${moved} at ${tip}; same Beta bytes, Alpha unchanged`)
    }
    // Flip only the numeric identity behind the same repository name. The Git
    // head, Alpha and Beta bytes stay put, so nothing but destination identity
    // can explain a refusal: approved preview and saved approval name the old
    // ID, the destination now answers with the new one.
    async function moveIdentity() {
      assert.equal(destinationId, repo.id)
      assert.equal(remote.head(), tip)
      const from = destinationId
      destinationId = "99999"
      assert.equal(remote.head(), tip)
      report(`Fixture destination identity for same-name ${repo.nameWithOwner}: ${from} -> ${destinationId} after saved approval, before bind; head unchanged ${tip}`)
    }
    const initialTip = tip
    if (joinPeer) remote.onboarding.moveAfterSave = moveBeta
    if (identityDestination) {
      remote.onboarding.moveAfterSave = moveIdentity
      remote.onboarding.identityDestination = true
    }
    remote.onboarding.refuse = async (gui, target, unchanged) => {
      await drive(gui, target, checkout, value => { isPrivate = value }, async label => {
        await unchanged()
        if (joinPeer) assert.notEqual(tip, initialTip)
        assert.equal(remote.head(), tip)
        assert.equal(attempts, 0)
        report(`${label}: settings, identities, pending work, Boards and Git unchanged; zero publication attempts`)
      }, moveBeta, async () => {
        await unchanged(true)
        assert.equal(remote.head(), tip)
        assert.equal(attempts, 0)
      })
    }
    const b = await launch(remote, "B", mount)
    if (!joinPeer) return
    const active = new Set([b])
    try {
      assert.equal(attempts, 0)
      assert.equal(remote.head(), tip)
      Object.assign(remote.onboarding, { refuse: undefined, selectBeta: true, setup: joinPeer })
      const a = await launch(remote, "A", mount)
      active.add(a)
      for (const peer of [a, b]) await peer.advance(0)
      assert.equal(remote.head(), tip)
      assert.equal((await read(b.store, projectID)).board.cards.length, 0)
      const heads = [tip]
      const env = testEnv()
      for (const [from, to] of [[a, b], [b, a], [a, b], [b, a]]) {
        const local = await read(from.store, projectID)
        const title = `Recovered Beta ${heads.length}`
        const next = local.board.cards.length
          ? updateCard(local.board, local.board.cards[0].id, { title }, env)
          : createCard(local.board, { title }, env).board
        await write(from.store, projectID, next, local.version)
        assert.ok((await read(from.store, projectID)).sync.pending.length)
        from.worker.localWrite()
        await from.advance(60000)
        await to.advance(60000)
        heads.push(remote.head())
        for (const peer of [from, to]) {
          const current = await read(peer.store, projectID)
          assert.equal(current.board.cards[0].title, title)
          assert.equal(current.sync.pending.length, 0)
          assert.equal(current.sync.receipt.head, remote.head())
          assert.equal(peer.gui.syncRequests.length, 0)
        }
      }
      backend.verifySelection(heads, "boards/beta-moved.json")
      await b.disk.evidence(286, 3)
      await backend.connect("seed").assertDescendant(repo, initialTip, tip)
      report(`Removed stale setup, rejoined moved Beta; four automatic A/B/A/B commits on ${ref}, exact parents, paused edits intact, fsck clean`)
      await restartMovedBeta(active, remote, backend, pair.Beta, env, mount, report, controls)
      const file = checkout ? ".kanban/boards/beta-moved.json" : "boards/beta-moved.json"
      assert.deepEqual(submitted, Array.from({ length: 14 }, () => [file]))
      report(`All fourteen publication attempts targeted ${file} only`)
    } finally {
      for (const peer of active) { await peer.worker.stop(); peer.gui.close() }
    }
  }, { checkout, root, baselines: new Map() }))
}

async function restartMovedBeta(active, remote, backend, beta, env, mount, report, { flush, drive }) {
  const original = [...active].sort((a, b) => a.name.localeCompare(b.name))
  const heads = [remote.head()]
  const wire = async () => {
    const { text } = await beta.read(repo, remote.branch, path, remote.head())
    return validateRemote(text, { boardId: "beta-board" }).value
  }
  const accepted = (await wire()).accepted
  const saved = async peer => {
    const { sync } = await read(peer.store, projectID)
    const identity = await peer.disk.existingIdentity(sync.config.replica.id)
    const files = peer.name === "A" ? await peer.disk.evidence(0) : await peer.disk.evidence(286, 3)
    return { files, identity }
  }
  const queued = [], peers = []
  for (const peer of original) backend.offline.add(peer.name)
  for (const peer of original) {
    const local = await read(peer.store, projectID)
    const title = `${peer.name} offline on moved Beta`
    await write(peer.store, projectID, createCard(local.board, { title }, env).board, local.version)
    peer.worker.localWrite()
    await peer.worker.idle()
    await peer.advance(60000, "needs-attention")
    const { sync, board } = await read(peer.store, projectID)
    assert.ok(sync.pending.length)
    assert.equal(sync.receipt.head, heads[0])
    queued.push({ sync, board, title, saved: await saved(peer) })
    await peer.worker.stop()
    await peer.disk.snapshot(peer.gui.server.entries)
    peer.gui.close()
    active.delete(peer)
  }
  try {
    for (const name of ["A", "B"]) peers.push(await launch(remote, name, mount, true))
    const roots = peers.map(peer => peer.gui.mount)
    assert.notEqual(roots[0], roots[1])
    const expected = structuredClone((await wire()).board.cards)
    const recovered = queued.map(q => q.board.cards.find(card => card.title === q.title))
    async function rendered(label) {
      await flush()
      for (const [i, peer] of peers.entries()) {
        assert.equal(peer.gui.mount, roots[i])
        assertMounted(roots[i], expected)
        const { board, sync } = await read(peer.store, projectID)
        assert.deepEqual(summary(board.cards), summary(expected))
        assert.equal(sync.pending.length, 0)
        assert.equal(sync.conflicts.length, 0)
        assert.equal(sync.receipt.head, remote.head())
      }
      report(`${label}: both mounted Boards rendered ${expected.length} ${expected.length === 1 ? "card" : "cards"}; counts ${columns.map(col => expected.filter(c => c.columnId === col).length).join("/")}`)
    }
    for (const [i, peer] of peers.entries()) {
      await peer.advance(0, "needs-attention")
      const { sync, board } = await read(peer.store, projectID)
      assert.deepEqual(board, queued[i].board)
      assert.deepEqual(sync.pending, queued[i].sync.pending)
      assert.deepEqual(sync.receipt, queued[i].sync.receipt)
      assert.deepEqual(await saved(peer), queued[i].saved)
      await flush()
      assertMounted(roots[i], [...expected, recovered[i]])
    }
    assert.equal(remote.head(), heads[0])
    report(`Moved Beta offline restart: A/B queues ${queued.map(q => q.sync.pending.length).join("/")}, settings, identities, backups and receipts unchanged`)
    for (const [i, peer] of peers.entries()) {
      backend.offline.delete(peer.name)
      await peer.advance(60000)
      heads.push(remote.head())
      const replica = queued[i].saved.identity.replicaId
      accepted[replica].ids.push(...queued[i].sync.pending.map(op => op.id))
      assert.deepEqual((await wire()).accepted, accepted)
    }
    for (const peer of peers) {
      await peer.advance(60000)
      const { board } = await read(peer.store, projectID)
      for (const q of queued) assert.equal(board.cards.filter(c => c.title === q.title).length, 1)
    }
    expected.push(...structuredClone(recovered))
    await rendered("Recovered both offline cards")
    for (const [i, from] of peers.entries()) {
      const local = await read(from.store, projectID)
      const id = local.board.cards.find(c => c.title === queued[i].title).id
      const title = `${from.name} edited after restart`
      await drive(from.gui, { kind: "update", id, patch: { title } })
      expected.find(card => card.id === id).title = title
      await from.advance(60000)
      await peers[1 - i].advance(60000)
      heads.push(remote.head())
      await rendered(title)
    }
    backend.verifySelection(heads, "boards/beta-moved.json")
    const family = [remote.head()]
    const [parent, child] = recovered.map(card => card.id)
    const changes = [
      [child, { parentId: parent }, "Linked recovered subtask"],
      [parent, { title: "Recovered parent renamed" }, "Renamed parent"],
      [child, { title: "Recovered child renamed" }, "Renamed subtask"],
      [child, { columnId: "done" }, "Moved subtask to Done"],
    ]
    for (const [i, [id, patch, label]] of changes.entries()) {
      const from = peers[i % 2], to = peers[1 - (i % 2)]
      const passive = to.writes.length
      await drive(from.gui, patch.columnId ? { kind: "move", id, columnId: patch.columnId } : { kind: "update", id, patch })
      Object.assign(expected.find(card => card.id === id), patch)
      await from.advance(60000)
      await to.advance(60000)
      family.push(remote.head())
      assert.equal(to.writes.length, passive)
      await rendered(label)
    }
    backend.verifySelection(family, "boards/beta-moved.json")
    const cleanup = [remote.head()]
    const history = [summary(expected)]
    for (const [i, id] of [child, parent].entries()) {
      const from = peers[i], to = peers[1 - i]
      const passive = to.writes.length
      await drive(from.gui, { kind: "delete", id })
      const index = expected.findIndex(card => card.id === id)
      assert.notEqual(index, -1)
      expected.splice(index, 1)
      await from.advance(60000)
      await to.advance(60000)
      assert.equal(to.writes.length, passive)
      cleanup.push(remote.head())
      history.push(summary(expected))
      await rendered(`${from.name} deleted ${i === 0 ? "subtask" : "parent"}`)
    }
    for (const [i, peer] of peers.entries()) {
      await peer.advance(60000)
      assert.deepEqual(peer.gui.settingsCalls, [])
      assert.deepEqual(peer.gui.syncRequests, [])
      assert.deepEqual(await saved(peer), queued[i].saved)
    }
    await rendered("Settled")
    for (const peer of peers) assert.deepEqual(peer.writes, ["update", "update", "update", "delete"])
    backend.verifySelection(cleanup, "boards/beta-moved.json", ["A", "B"])
    // Reopen all three revisions after cleanup, including the deleted family.
    for (const [i, head] of cleanup.entries()) {
      const { text } = await beta.read(repo, remote.branch, path, head)
      const revision = validateRemote(text, { boardId: "beta-board" }).value
      assert.deepEqual(summary(revision.board.cards), history[i])
    }
    report(`${remote.branch}: two queues recovered once, eight GUI changes, ten moved-file-only commits after restart, historical 3/2/1 cards verified, no setup or manual sync, fsck clean`)
  } finally {
    for (const peer of peers) { await peer.worker.stop(); peer.gui.close() }
  }
}

function assertMounted(root, expected) {
  assert.ok(root.isConnected)
  const nodes = [...root.querySelectorAll("[data-kb-card], [data-kb-subtask]")]
  assert.equal(nodes.length, expected.length)
  for (const card of expected) {
    const key = card.parentId ? "kbSubtask" : "kbCard"
    const node = nodes.find(el => el.dataset[key] === card.id)
    assert.ok(node?.textContent.includes(card.title), `missing ${card.title}`)
    if (!card.parentId) {
      assert.ok(node.getAttribute("aria-label").startsWith(`${card.title}.`))
      assert.equal(node.closest("[data-kb-column]").dataset.kbColumn, card.columnId)
    } else {
      assert.equal(node.closest("[data-kb-card]")?.dataset.kbCard, card.parentId)
      assert.ok(node.getAttribute("aria-label").startsWith(`${card.title},`))
      assert.ok(node.getAttribute("aria-label").includes(card.columnId === "done" ? ", Done" : ", Todo"))
    }
  }
  for (const col of columns) {
    const count = expected.filter(c => c.columnId === col).length
    const badge = root.querySelector(`[data-kb-column="${col}"] [aria-label$=" cards"]`)
    assert.equal(parseInt(badge?.getAttribute("aria-label")), count, col)
    assert.equal(parseInt(badge.textContent), count, `${col} displayed count`)
  }
}

async function exercise(mount, flush, report, drive, backend) {
  const remote = await remoteBoard(backend)
  const { branch } = remote
  const selecting = remote.onboarding?.selectBeta
  const pair = selecting && await registerBoards(remote, remote.join.board)
  if (pair) remote.layout = pair.Beta
  const alpha = pair && (await pair.Alpha.read(repo, branch, path, remote.head())).text
  const interval = remote.onboarding ? 60000 : 30000
  const peers = [], expected = structuredClone(remote.join.board.cards)
  assert.equal(expected.length, 286)
  let lastHead = remote.head()
  const revisions = new Map()
  const initial = remote.join.board
  assert.equal(initial.comments.length, 1)
  assert.ok(initial.activity.length >= 286)
  const retained = new Set(initial.cards.map(card => card.id))
  function checkHistory(board) {
    assert.deepEqual(board.comments, initial.comments)
    assert.deepEqual(board.activity.filter(item => retained.has(item.cardId)), initial.activity)
  }
  async function verify(label) {
    await flush()
    if (pair) assert.equal((await pair.Alpha.read(repo, branch, path, remote.head())).text, alpha)
    const { text } = await remote.layout.read(repo, branch, path, remote.head())
    revisions.set(remote.head(), text)
    const wire = validateRemote(text, { boardId: selecting ? "beta-board" : boardId })
    assert.ok(!("error" in wire), wire.error)
    if (remote.restore) assert.deepEqual(wire.value.accepted["prior-client"].ids, ["prior-client:2001"])
    checkHistory(wire.value.board)
    assert.deepEqual(summary(wire.value.board.cards), summary(expected))
    const counts = columns.map(col => expected.filter(c => c.columnId === col).length)
    for (const { gui, store } of peers) {
      const current = await read(store, projectID)
      assert.equal(current.sync.receipt.head, remote.head())
      assert.equal(current.sync.pending.length, 0)
      assert.equal(current.sync.conflicts.length, 0)
      checkHistory(projectBoard(current.board).board)
      assert.deepEqual(summary(current.board.cards), summary(expected))
      assert.equal(gui.syncRequests.length, 0)
      assertMounted(gui.mount, expected)
    }
    report(`${label}: both ${counts.join("/")} total=${expected.length} head=${remote.head()} pending=0`)
  }
  try {
    for (const name of ["A", "B"]) peers.push(await launch(remote, name, mount))
    if (remote.onboarding) {
      lastHead = remote.head()
      report(`Settings: ${selecting ? "both confirmed Beta Join" : "A Seed, B Join"}; ${branch}, default 60000 ms; Join did not publish`)
    }
    for (const peer of peers) await peer.advance(0)
    await verify("initial")
    if (remote.onboarding?.discussion) {
      // Focused discussion branch: real mounted controls only, on the card
      // that already carries the seed comment. Both panels open the same
      // discussion before either submits, so the receiving panel must update
      // live from the automatic transport without being reopened or read.
      assert.ok(drive, "onboarding discussion branch needs the mounted-controls driver")
      assert.ok(backend.offline, "onboarding discussion branch needs the disposable Git offline switch")
      const [a, b] = peers
      const seed = initial.comments[0]
      const cardId = seed.cardId
      const aBody = "Discussion A: confirm the preserved seed"
      const bBody = "Discussion B: threaded reply to A"
      const initialHead = remote.head()
      const onCard = board => board.comments.filter(comment => comment.cardId === cardId)
      const linkage = ({ id, cardId: cid, parentId, body }) => ({ id, cardId: cid, parentId: parentId ?? null, body })
      const seedLinkage = linkage(seed)
      const settingsCalls = peers.map(peer => peer.gui.settingsCalls.length)
      function assertState(board, expectedLinks, label) {
        assert.deepEqual(summary(board.cards), summary(expected), `${label}: cards unchanged`)
        const rawComments = onCard(board)
        assert.equal(rawComments.length, expectedLinks.length, `${label}: raw comment count on ${cardId} (catches duplicate-ID records)`)
        const found = new Map(rawComments.map(comment => [comment.id, linkage(comment)]))
        assert.equal(found.size, expectedLinks.length, `${label}: exact comment count on ${cardId}`)
        for (const link of expectedLinks)
          assert.deepEqual(found.get(link.id), link, `${label}: ${link.body}`)
        const preserved = onCard(board).find(comment => comment.id === seed.id)
        assert.ok(preserved, `${label}: seed comment preserved`)
        assert.equal(preserved.author, seed.author, `${label}: seed author`)
        assert.equal(preserved.createdAt, seed.createdAt, `${label}: seed timestamp`)
        assert.deepEqual(preserved.reactions, seed.reactions, `${label}: seed reactions`)
        for (const item of initial.activity.filter(entry => retained.has(entry.cardId)))
          assert.deepEqual(board.activity.find(entry => entry.id === item.id), item, `${label}: activity ${item.id}`)
      }
      async function settled(label, expectedLinks, acceptedOps) {
        await flush()
        const headNow = remote.head()
        assert.notEqual(headNow, lastHead, `${label}: automatic transport published`)
        lastHead = headNow
        const { text } = await remote.layout.read(repo, branch, path, headNow)
        revisions.set(headNow, text)
        const wire = validateRemote(text, { boardId })
        assert.ok(!("error" in wire), wire.error)
        assertState(wire.value.board, expectedLinks, `${label} Git`)
        for (const [peer, ops] of acceptedOps) {
          const replica = (await read(peer.store, projectID)).sync.config.replica.id
          const ids = wire.value.accepted[replica]?.ids ?? []
          for (const opId of ops)
            assert.equal(ids.filter(id => id === opId).length, 1, `${label}: ${peer.name} op ${opId} accepted once`)
        }
        for (const peer of peers) {
          const current = await read(peer.store, projectID)
          assert.equal(current.sync.receipt.head, headNow, `${label}: ${peer.name} receipt`)
          assert.equal(current.sync.pending.length, 0, `${label}: ${peer.name} pending`)
          assert.equal(current.sync.conflicts.length, 0, `${label}: ${peer.name} conflicts`)
          assertState(projectBoard(current.board).board, expectedLinks, `${label} ${peer.name} store`)
          assert.equal(peer.gui.syncRequests.length, 0, `${label}: ${peer.name} manual sync`)
        }
        report(`${label}: exact ids/thread in both stores and Git ${headNow}; seed and cards preserved`)
        return headNow
      }
      for (const peer of peers) await drive(peer.gui, { kind: "openDiscussion", id: cardId })
      await flush()
      for (const peer of peers) {
        await drive(peer.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body] })
        assert.deepEqual(peer.writes, [], `${peer.name}: opening a discussion submits nothing`)
      }
      assert.equal(remote.head(), initialHead)
      // A posts the first new comment through its mounted discussion.
      const bVersionBeforeA = (await read(b.store, projectID)).version
      await drive(a.gui, { kind: "comment", id: cardId, body: aBody })
      assert.deepEqual(a.writes, ["comment"])
      assert.deepEqual(b.writes, [], "B submits nothing while A comments")
      assert.equal((await read(b.store, projectID)).version, bVersionBeforeA)
      assert.equal(remote.head(), initialHead)
      await a.worker.idle()
      const aSent = await read(a.store, projectID)
      const aOps = aSent.sync.pending.map(op => op.id)
      assert.ok(aOps.length, "A comment queued for automatic transport")
      const aNew = onCard(projectBoard(aSent.board).board).filter(comment => comment.id !== seed.id)
      assert.equal(aNew.length, 1)
      const aLinkage = linkage(aNew[0])
      assert.equal(aLinkage.cardId, cardId)
      assert.equal(aLinkage.parentId, null)
      assert.equal(aLinkage.body, aBody)
      assert.ok(aLinkage.id && aLinkage.id !== seed.id)
      await a.advance(interval)
      await b.advance(interval)
      await flush()
      // B's already-open discussion shows A's comment with no reopen or read.
      await drive(b.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody] })
      await drive(a.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody] })
      const aHead = await settled("A comment via mounted controls", [seedLinkage, aLinkage], [[a, aOps]])
      // B replies in thread while offline: queued locally, never transported.
      backend.offline.add("B")
      const aVersionBeforeReply = (await read(a.store, projectID)).version
      await drive(b.gui, { kind: "comment", id: cardId, body: bBody, parentId: aLinkage.id })
      assert.deepEqual(b.writes, ["comment"])
      assert.deepEqual(a.writes, ["comment"], "A submits nothing while B replies")
      assert.equal((await read(a.store, projectID)).version, aVersionBeforeReply)
      assert.equal(remote.head(), aHead)
      await b.worker.idle()
      await b.advance(interval, "needs-attention")
      const bQueued = await read(b.store, projectID)
      assert.ok(bQueued.sync.pending.length, "B reply queued offline")
      assert.equal(bQueued.sync.receipt.head, aHead)
      assert.equal(b.worker.status().pending, bQueued.sync.pending.length)
      assert.ok(b.worker.status().nextRetryAt > 0, "automatic retry scheduled")
      const bOps = bQueued.sync.pending.map(op => op.id)
      const bNew = onCard(projectBoard(bQueued.board).board)
        .filter(comment => comment.id !== seed.id && comment.id !== aLinkage.id)
      assert.equal(bNew.length, 1)
      const bLinkage = linkage(bNew[0])
      assert.equal(bLinkage.cardId, cardId)
      assert.equal(bLinkage.parentId, aLinkage.id, "B reply threads under A's exact comment id")
      assert.equal(bLinkage.body, bBody)
      assertState(projectBoard(bQueued.board).board, [seedLinkage, aLinkage, bLinkage], "B queued store")
      assertState(projectBoard((await read(a.store, projectID)).board).board, [seedLinkage, aLinkage], "A store while B offline")
      await flush()
      await drive(b.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody, bBody] })
      await drive(a.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody], absentBodies: [bBody] })
      await a.advance(interval)
      assert.equal(remote.head(), aHead, "A polling cannot transport B's queued reply")
      assert.equal((await read(a.store, projectID)).sync.receipt.head, aHead)
      await drive(a.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody], absentBodies: [bBody] })
      report(`B threaded reply queued offline on ${aLinkage.id}: ${bOps.length} op(s) pending, Git and A unchanged, retry scheduled`)
      // Reconnecting alone retries: no new drive, write or manual sync request.
      backend.offline.delete("B")
      await b.advance(interval)
      assert.notEqual(remote.head(), aHead, "scheduled retry published B's reply")
      assert.deepEqual(b.writes, ["comment"], "retry submits no new GUI write")
      assert.deepEqual(b.gui.syncRequests, [])
      await a.advance(interval)
      await flush()
      await drive(a.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody, bBody] })
      await drive(b.gui, { kind: "assertDiscussion", id: cardId, bodies: [seed.body, aBody, bBody] })
      const bHead = await settled("B threaded reply after automatic retry",
        [seedLinkage, aLinkage, bLinkage], [[a, aOps], [b, bOps]])
      // Every Git snapshot stays byte-identical and thread-exact when reopened.
      const expectedByHead = new Map([
        [initialHead, [seedLinkage]],
        [aHead, [seedLinkage, aLinkage]],
        [bHead, [seedLinkage, aLinkage, bLinkage]],
      ])
      for (const [head, links] of expectedByHead) {
        const { text } = await remote.layout.read(repo, branch, path, head)
        assert.equal(text, revisions.get(head), `snapshot ${head} unchanged`)
        const wire = validateRemote(text, { boardId })
        assert.ok(!("error" in wire), wire.error)
        assertState(wire.value.board, links, `Git snapshot ${head}`)
      }
      assert.deepEqual(peers.map(peer => peer.writes), [["comment"], ["comment"]])
      assert.deepEqual(peers.map(peer => peer.gui.settingsCalls.length), settingsCalls)
      for (const peer of peers) await peer.checkOther?.()
      report(`Discussion on ${branch}: both opened ${cardId} first; A ${aLinkage.id} then B threaded ${bLinkage.id} via mounted controls, automatic transport and offline retry; seed ${seed.id} preserved in both stores and Git snapshots ${[...expectedByHead.keys()].join(", ")}`)
      return
    }
    const evidence = []
    async function persisted(peer) {
      const boundId = (await read(peer.store, projectID)).sync.config.replica.id
      return { files: await peer.disk.evidence(selecting ? 0 : undefined), identity: await peer.disk.existingIdentity(boundId) }
    }
    if (remote.onboarding) {
      for (const peer of peers) {
        await peer.worker.stop()
        peer.gui.close()
        evidence.push(await persisted(peer))
        await peer.disk.snapshot(peer.gui.server.entries)
      }
      peers.length = 0
      assert.notEqual(evidence[0].identity.replicaId, evidence[1].identity.replicaId)
      for (const name of ["A", "B"]) peers.push(await launch(remote, name, mount, true))
      for (const peer of peers) await peer.advance(0)
      assert.equal(remote.head(), lastHead)
      await verify("both panels and workers recreated from disk")
    }
    function sender(from, to) {
      return async function change(op, role) {
        let id
        const passiveWrites = to.writes.length
        if (drive) {
          const before = from.writes.length
          const receiverVersion = (await read(to.store, projectID)).version
          id = await drive(from.gui, op)
          assert.deepEqual(from.writes.slice(before), [op.kind === "move" ? "update" : op.kind])
          assert.equal((await read(to.store, projectID)).version, receiverVersion)
          assert.equal(remote.head(), lastHead)
        } else {
          const { board } = from.gui.server
          const before = await board.read(projectID)
          const result = await board.mutate({ projectID, actor: from.name }, op, before.version)
          if (op.kind === "create") id = JSON.parse(result.doc).cards.find(c => c.title === op.input.title).id
        }
        if (op.kind === "create") {
          expected.push({ id, title: op.input.title, parentId: op.input.parentId ?? null,
            issueType: op.input.issueType ?? "task", columnId: "todo" })
        } else if (op.kind === "delete") expected.splice(expected.findIndex(c => c.id === op.id), 1)
        else Object.assign(expected.find(c => c.id === op.id), op.patch ?? { columnId: op.columnId })
        await from.worker.idle()
        if (backend.offline && op.kind === "update" && role === "parent") {
          backend.offline.add(from.name)
          // verifyRemote treats an unverified read as reconciliation required.
          await from.advance(interval, "needs-attention")
          const queued = (await read(from.store, projectID)).sync.pending
          assert.ok(queued.length > 0)
          assert.equal(from.worker.status().pending, queued.length)
          assert.ok(from.worker.status().nextRetryAt > 0)
          assert.ok(from.gui.mount.textContent.includes(op.patch.title))
          assert.equal(remote.head(), lastHead)
          await to.advance(interval)
          assert.equal((await read(to.store, projectID)).sync.receipt.head, lastHead)
          assert.ok(!to.gui.mount.textContent.includes(op.patch.title))
          backend.offline.delete(from.name)
          report(`${from.name} offline: title queued, remote unchanged, receiver still on previous version`)
        }
        await from.advance(interval)
        await to.advance(interval)
        const next = remote.head()
        if (backend.verify) assert.notEqual(next, lastHead)
        else assert.equal(parseInt(next, 16), parseInt(lastHead, 16) + 1)
        lastHead = next
        await verify(`${from.name}->${to.name} ${op.kind} ${role}`)
        assert.equal(to.writes.length, passiveWrites, "receiver must not submit any mutation")
      }
    }
    if (pair) {
      const [a, b] = peers
      const sendA = sender(a, b), sendB = sender(b, a)
      await sendA({ kind: "create", input: { title: "Beta after restart" } }, "Beta ticket")
      const id = expected.at(-1).id
      await sendB({ kind: "update", id, patch: { title: "Beta edited" } }, "Beta ticket")
      await sendA({ kind: "move", id, columnId: "in_progress", index: 0 }, "Beta ticket")
      await sendB({ kind: "delete", id }, "Beta ticket")
      for (const [i, peer] of peers.entries()) {
        await peer.advance(interval)
        assert.deepEqual(peer.gui.settingsCalls, [])
        assert.deepEqual(await persisted(peer), evidence[i])
        await peer.checkOther()
      }
      assert.equal(remote.head(), lastHead)
      await verify("Beta settled")
      const catalog = await pair.Beta.catalog(lastHead)
      assert.deepEqual(catalog.projects.map(p => p.id).sort(), ["alpha-board", "beta-board"])
      backend.verifySelection([...revisions.keys()], catalog.projects.find(p => p.id === "beta-board").file)
      report("Four Beta-only commits after restart; Alpha, index and both paused projects unchanged; fsck clean")
      return
    }
    for (const [from, to] of [peers, [...peers].reverse()]) {
      if (remote.onboarding && from.name === "B") {
        await Promise.all(peers.map(peer => peer.worker.stop()))
        for (const peer of peers) peer.restart()
        for (const peer of peers) await peer.advance(0)
        assert.equal(remote.head(), lastHead)
        await verify("Settings workers restarted before B sends")
      }
      const change = sender(from, to)
      await change({ kind: "create", input: { title: `${from.name} ticket` } }, "parent")
      const parent = expected.at(-1).id
      await change({ kind: "create", input: { title: `${from.name} part`, parentId: drive ? null : parent, issueType: "subtask" } }, "child")
      const child = expected.at(-1).id
      if (drive) await change({ kind: "update", id: child, patch: { parentId: parent } }, "child parent link")
      await change({ kind: "update", id: parent, patch: { title: `${from.name} revised ticket` } }, "parent")
      await change({ kind: "update", id: child, patch: { title: `${from.name} revised part` } }, "child")
      await change({ kind: "move", id: parent, columnId: "in_progress", index: 0 }, "parent")
      await change({ kind: "move", id: child, columnId: "done", index: 0 }, "child")
      await change({ kind: "delete", id: child }, "child")
      await change({ kind: "delete", id: parent }, "parent")
    }
    for (const peer of peers) await peer.advance(interval)
    assert.equal(remote.head(), lastHead)
    await verify("settled")
    if (remote.onboarding) {
      for (const [i, peer] of peers.entries()) {
        assert.deepEqual(await persisted(peer), evidence[i])
        assert.deepEqual(peer.gui.settingsCalls, [])
      }
      report("Two unchanged sync.json files, distinct retained identities, four exact pre-bind backups, no repeated setup")
    }
    if (drive) {
      assert.deepEqual(peers.map(peer => peer.writes.length), [9, 9])
      report("GUI submissions: A=9 B=9, passive receiver submissions=0")
    }
    assert.equal(revisions.size, drive ? 19 : 17)
    for (const concurrent of remote.onboarding ? [false, true] : []) {
      const before = validateRemote(revisions.get(lastHead), { boardId }).value
      const queued = []
      for (const peer of peers) backend.offline.add(peer.name)
      for (const peer of peers) {
        const title = `${peer.name} saved offline ${concurrent ? "concurrent" : "ordered"}`
        const writes = peer.writes.length
        const id = await drive(peer.gui, { kind: "create", input: { title } })
        assert.deepEqual(peer.writes.slice(writes), ["create"])
        assert.deepEqual(peer.gui.syncRequests, [])
        await peer.worker.idle()
        await peer.advance(interval, "needs-attention")
        const { sync } = await read(peer.store, projectID)
        assert.ok(sync.pending.length > 0)
        assert.equal(sync.receipt.head, lastHead)
        queued.push({ id, title, sync })
        expected.push({ id, title, parentId: null, issueType: "task", columnId: "todo" })
      }
      assert.notEqual(queued[0].id, queued[1].id)
      for (const peer of peers) {
        await peer.worker.stop()
        peer.gui.close()
        await peer.disk.snapshot(peer.gui.server.entries)
      }
      peers.length = 0
      for (const name of ["A", "B"]) peers.push(await launch(remote, name, mount, true))
      for (const [i, peer] of peers.entries()) {
        await peer.advance(0, "needs-attention")
        await flush()
        const { sync } = await read(peer.store, projectID)
        const prior = queued[i].sync
        assert.deepEqual(sync.pending, prior.pending)
        assert.deepEqual(sync.receipt, prior.receipt)
        assert.deepEqual(sync.accepted, prior.accepted)
        assert.deepEqual(await persisted(peer), evidence[i])
        assert.ok(peer.gui.mount.textContent.includes(queued[i].title))
        assert.ok(!peer.gui.mount.textContent.includes(queued[1 - i].title))
      }
      assert.equal(remote.head(), lastHead)
      report(`Offline restart: A/B queues ${queued.map(q => q.sync.pending.length).join("/")}, receipts and identities intact, Git unchanged`)

      // In both cases inspect the intermediate revision, not just the tip.
      const heads = concurrent && await backend.compete(lastHead, async () => {
        backend.offline.clear()
        const results = await Promise.allSettled(peers.map(peer => peer.advance(interval)))
        for (const result of results) if (result.status === "rejected") throw result.reason
      })
      const accepted = structuredClone(before.accepted)
      for (const [i, peer] of peers.entries()) {
        if (!concurrent) {
          backend.offline.delete(peer.name)
          await peer.advance(interval)
        }
        const next = concurrent ? heads[i] : remote.head()
        assert.notEqual(next, lastHead)
        lastHead = next
        const { text } = await remote.layout.read(repo, branch, path, next)
        revisions.set(next, text)
        const wire = validateRemote(text, { boardId }).value
        const ids = queued[i].sync.pending.map(op => op.id)
        const replica = evidence[i].identity.replicaId
        accepted[replica].ids.push(...ids)
        assert.equal(new Set(accepted[replica].ids).size, accepted[replica].ids.length)
        assert.deepEqual(wire.accepted, accepted)
        for (const [j, card] of queued.entries()) {
          assert.equal(wire.board.cards.filter(c => c.id === card.id).length, Number(j <= i))
        }
        report(`${peer.name}: ${ids.length} queued operations accepted once at ${next}`)
      }
      for (const peer of peers) await peer.advance(interval)
      assert.equal(remote.head(), lastHead)
      await verify("both offline tickets recovered")
      for (const peer of peers) {
        assert.deepEqual((await read(peer.store, projectID)).sync.accepted, accepted)
        assert.deepEqual(peer.writes, [])
      }
      for (const [i, peer] of peers.entries()) {
        await sender(peer, peers[1 - i])({ kind: "delete", id: queued[i].id }, "recovered ticket")
      }
      for (const [i, peer] of peers.entries()) {
        await peer.advance(interval)
        assert.deepEqual(peer.writes, ["delete"])
        assert.deepEqual(peer.gui.settingsCalls, [])
        assert.deepEqual(await persisted(peer), evidence[i])
      }
      assert.equal(remote.head(), lastHead)
      await verify("offline restart settled")
      const final = validateRemote(revisions.get(lastHead), { boardId }).value
      for (const [replica, { ids }] of Object.entries(accepted)) {
        assert.deepEqual(final.accepted[replica].ids.slice(0, ids.length), ids)
      }
      assert.equal(revisions.size, concurrent ? 27 : 23)
      for (const peer of peers) await peer.checkOther()
      report(`${concurrent ? "Concurrent" : "Ordered"}: both unrelated projects retained paused settings, identity, pending queue and full Board record`)
    }
    for (const [head, text] of revisions) {
      assert.equal((await remote.layout.read(repo, branch, path, head)).text, text, `revision ${head}`)
    }
    report(`history: ${revisions.size} unchanged revisions, ${initial.activity.length} original activities, ${initial.comments.length} comment`)
    backend.verify?.(revisions)
    if (remote.restore) {
      const nested = revisions.get(lastHead)
      await Promise.all(peers.map(peer => peer.worker.stop()))
      const sealed = await remote.restore()
      for (const peer of peers) {
        assert.equal((await read(peer.store, projectID)).sync.receipt.head, lastHead)
        peer.restart()
      }
      lastHead = remote.head()
      revisions.clear()
      for (const peer of peers) await peer.advance(0)
      await verify("restarted")
      assert.equal(revisions.get(lastHead), nested)
      const a = sender(peers[0], peers[1]), b = sender(peers[1], peers[0])
      await a({ kind: "create", input: { title: "Restored ticket" } }, "after rollback")
      const id = expected.at(-1).id
      await b({ kind: "update", id, patch: { title: "Restored edit" } }, "after rollback")
      await a({ kind: "move", id, columnId: "done", index: 0 }, "after rollback")
      await b({ kind: "delete", id }, "after rollback")
      for (const peer of peers) await peer.advance(30000)
      assert.equal(remote.head(), lastHead)
      await verify("restart settled")
      assert.deepEqual(peers.map(peer => peer.writes.length), [11, 11])
      let previous
      for (const [head, text] of revisions) {
        const saved = await remote.layout.read(repo, branch, path, head)
        assert.equal(saved.text, text)
        assert.deepEqual(saved.sealed, sealed)
        const accepted = validateRemote(text, { boardId }).value.accepted
        if (previous) {
          for (const [replica, { ids }] of Object.entries(previous)) {
            assert.deepEqual(accepted[replica].ids.slice(0, ids.length), ids)
          }
        }
        previous = accepted
      }
      report("Restart: five root revisions replayed, prior active receipts and 2000 archived IDs preserved")
      backend.verifyRestart([...revisions.keys()])
    }
  } finally { await Promise.all(peers.map(peer => peer.worker.stop())) }
}

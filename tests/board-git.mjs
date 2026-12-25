import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitHubError } from "../src/sync/github"

// Replace only the GitHub API boundary. Never inherit an owner's Git routing,
// identity, hooks or index. There is no checkout, remote or network operation.
export async function withBoardGit(branch, report, run, onboarding) {
  const root = mkdtempSync(join(tmpdir(), "kanban-board-git-"))
  try {
    const ref = `refs/heads/${branch}`
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    const as = name => (args, input) => execFileSync("git", args, {
      cwd: root, input, windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8", stdio: "pipe", env: {
        ...env, GIT_CONFIG_GLOBAL: join(root, "no-config"), GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: join(root, `index-${name}`),
        GIT_AUTHOR_NAME: `Fixture ${name}`, GIT_COMMITTER_NAME: `Fixture ${name}`,
        GIT_AUTHOR_EMAIL: `${name}@example.invalid`, GIT_COMMITTER_EMAIL: `${name}@example.invalid`,
      } })
    const git = as("seed")
    git(["init", "-q", "--bare", "--template=", "--object-format=sha1", "-b", "main"])
    const blob = git(["hash-object", "-w", "--stdin"], "Keep this file\n").trim()
    const tree = git(["mktree"], `100644 blob ${blob}\tREADME.md\n`).trim()
    const base = git(["commit-tree", tree, "-m", "Unrelated project history"]).trim()
    git(["update-ref", "refs/heads/main", base])
    const main = branch === "main"
    if (!main) git(["update-ref", ref, base])
    const head = () => git(["rev-parse", ref]).trim()
    let prior, migration, restored
    const manifest = at => git(["ls-tree", "-r", at]).trim().split("\n")
    // Build a new tree using only existing objects. Compare modes and blob
    // IDs for the entire repository before advancing main by one commit.
    function relocate(reverse) {
      const parent = head()
      const before = manifest(parent)
      const after = before.map(line => {
        const [metadata, path] = line.split("\t")
        if (path === "README.md") return line
        const logical = reverse ? path.slice(".kanban/".length) : path
        if (reverse) assert.ok(path.startsWith(".kanban/"))
        assert.match(logical, /^(boards|receipts)\//)
        return `${metadata}\t${reverse ? logical : `.kanban/${path}`}`
      })
      assert.ok(before.some(line => line.includes("/epoch-1.json")))
      git(["read-tree", "--empty"])
      git(["update-index", "--index-info"], after.join("\n") + "\n")
      const tree = git(["write-tree"]).trim()
      const next = git(["commit-tree", tree, "-p", parent, "-m", reverse ? "Restore current layout to root" : "Move under .kanban"]).trim()
      assert.deepEqual(manifest(next).sort(), after.sort())
      assert.equal(git(["show", "-s", "--format=%P", next]).trim(), parent)
      git(["update-ref", ref, next, parent])
      report(`${reverse ? "Rollback" : "Migration"}: ${parent} -> ${next}; ${after.length - 1} files moved, identical modes and blobs`)
      return next
    }
    function migrate() {
      prior = head()
      assert.equal(git(["rev-list", "--count", `${base}..${prior}`]).trim(), "2")
      migration = relocate(false)
      return migration
    }
    const offline = new Set()
    let race
    async function compete(parent, resume) {
      const ready = Promise.withResolvers(), published = Promise.withResolvers()
      const timer = setTimeout(() => { ready.resolve(); published.resolve() }, 15000)
      race = { parent, ready, published, attempts: [] }
      try {
        await resume()
        const { attempts, winner, rejected } = race
        assert.deepEqual(attempts.sort(), [`A:${parent}`, `B:${parent}`, `B:${winner}`].sort())
        assert.ok(rejected)
        assert.notEqual(head(), winner)
        report(`Same parent ${parent}: A published ${winner}, Git rejected stale B ${rejected}, B retried at ${head()}`)
        return [winner, head()]
      } finally {
        clearTimeout(timer)
        ready.resolve()
        published.resolve()
        race = undefined
      }
    }
    const connect = name => {
      const local = as(name)
      const online = () => { if (offline.has(name)) throw new GitHubError("timeout") }
      return {
        async locate(name) {
          online()
          assert.equal(name, "fixture/boards")
          return { repo: { id: "12345", nameWithOwner: name }, defaultBranch: "main" }
        },
        async check(target) {
          online()
          assert.equal(target.id, "12345")
          return { account: name, connected: true, private: true, writeAccess: "verified" }
        },
        async proveAbsent(_, path, at) {
          online()
          if (local(["ls-tree", at, "--", path])) throw new GitHubError("unsafe")
        },
        async proveRootsAbsent(_, roots, at) {
          online()
          if (local(["ls-tree", at, "--", ...roots])) throw new GitHubError("unsafe")
        },
        async repo(target) { online(); return { id: target.id, private: true, defaultBranch: "main" } },
        async head(_, requested) { online(); assert.equal(requested, branch); return head() },
        async read(_, requested, path, commit = head()) {
          online()
          assert.equal(requested, branch)
          assert.match(commit, /^[0-9a-f]{40}$/)
          const oid = local(["ls-tree", "--format=%(objectname)", commit, "--", path]).trim()
          if (!oid) throw new GitHubError("missing")
          return { text: local(["cat-file", "blob", oid]), commit, blob: oid }
        },
        async assertDescendant(_, previous, next) {
          online()
          local(["merge-base", "--is-ancestor", previous, next])
        },
        async commit(_, request) {
          online()
          assert.equal(request.branch, branch)
          const parent = request.expectedHead
          if (head() !== parent) throw new GitHubError("conflict")
          local(["read-tree", parent])
          for (const file of request.files ?? [request]) {
            assert.match(file.path, main && (!migration || restored) ? /^(boards|receipts)\// : /^\.kanban\//)
            const oid = local(["hash-object", "-w", "--stdin"], file.text).trim()
            local(["update-index", "--add", "--cacheinfo", "100644", oid, file.path])
          }
          const tree = local(["write-tree"]).trim()
          const next = local(["commit-tree", tree, "-p", parent, "-m", request.message]).trim()
          // Hold both real candidate commits before either can advance the ref.
          race?.attempts.push(`${name}:${parent}`)
          if (race && parent === race.parent) {
            if (name === "A") {
              await race.ready.promise
              assert.equal(race.attempts.length, 2)
            } else {
              race.ready.resolve()
              await race.published.promise
              assert.equal(head(), race.winner)
              assert.throws(() => local(["update-ref", ref, next, parent]), error =>
                error.status === 128 && error.stderr.includes(parent) && error.stderr.includes(race.winner))
              assert.equal(head(), race.winner)
              race.rejected = next
              throw new GitHubError("conflict")
            }
          }
          local(["update-ref", ref, next, parent])
          if (race && parent === race.parent) {
            race.winner = next
            race.published.resolve()
          }
          return { head: next }
        },
      }
    }
    const verify = revisions => {
      const log = git(["log", "--reverse", "--format=%H %P %ae %ce", `${prior ?? base}..${ref}`]).trim().split("\n")
      const recovery = onboarding ? ["A", "B", "A", "B", "A", "B", "A", "B"] : []
      assert.equal(log.length, 19 + recovery.length)
      assert.equal(revisions.size, log.length)
      let parent = prior ?? base
      for (const [i, commit] of [...revisions.keys()].entries()) {
        const author = recovery[i - 19] ?? (i === 0 && !onboarding ? "seed" : i <= 9 ? "A" : "B")
        const email = `${author}@example.invalid`
        assert.equal(log[i], `${commit} ${parent} ${email} ${email}`)
        const files = git(["diff-tree", "--no-commit-id", "-r", "--name-only", parent, commit]).trim().split("\n")
        if (main && onboarding) assert.ok(files.every(path => path.startsWith("boards/")))
        else if (main && !i) assert.equal(commit, migration)
        else assert.ok(files.every(path => path.startsWith(".kanban/")))
        parent = commit
      }
      assert.equal(head(), parent)
      if (!main) assert.equal(git(["rev-parse", "refs/heads/main"]).trim(), base)
      assert.equal(git(["rev-parse", `${ref}:README.md`]).trim(), blob)
      assert.equal(git(["remote"]).trim(), "")
      git(["fsck", "--full", "--strict", "--no-dangling"])
      const setup = onboarding ? "Settings Seed by A" : main ? "migration" : `main=${base} unchanged; seed`
      report(`Git: ${setup} + A:9 + B:9${onboarding ? " + ordered and concurrent recovery with cleanup" : ""}; ${branch}=${parent}; exact parents; fsck clean`)
    }
    function rollback() {
      restored = relocate(true)
      assert.equal(git(["rev-list", "--count", `${base}..${ref}`]).trim(), "22")
      assert.equal(git(["for-each-ref", "--format=%(refname)"]).trim(), ref)
      git(["fsck", "--full", "--strict", "--no-dangling"])
      report("After rollback: 22 commits after base, only main, fsck clean")
      return restored
    }
    function verifyRestart(heads) {
      assert.equal(heads.length, 5)
      assert.equal(heads[0], restored)
      const log = git(["log", "--reverse", "--format=%H %P %ae %ce", `${restored}..${ref}`]).trim().split("\n")
      assert.equal(log.length, 4)
      for (const [i, author] of ["A", "B", "A", "B"].entries()) {
        const email = `${author}@example.invalid`
        assert.equal(log[i], `${heads[i + 1]} ${heads[i]} ${email} ${email}`)
        const files = git(["diff", "--name-only", heads[i], heads[i + 1]]).trim().split("\n")
        assert.equal(files.length, 1)
        assert.match(files[0], /^boards\/(?!index\.json$).+\.json$/)
      }
      assert.equal(head(), heads.at(-1))
      assert.equal(git(["rev-list", "--count", `${base}..${ref}`]).trim(), "26")
      assert.equal(git(["for-each-ref", "--format=%(refname)"]).trim(), ref)
      git(["fsck", "--full", "--strict", "--no-dangling"])
      report("Restart: A/B/A/B, four root Board commits, 26 commits after base, only main, fsck clean")
    }
    function verifySelection(heads, file, authors = ["A", "B", "A", "B"]) {
      assert.equal(heads.length, authors.length + 1)
      for (const [i, author] of authors.entries()) {
        const next = heads[i + 1]
        assert.equal(git(["show", "-s", "--format=%P %ae", next]).trim(), `${heads[i]} ${author}@example.invalid`)
        assert.equal(git(["diff", "--name-only", heads[i], next]).trim(), main ? file : `.kanban/${file}`)
      }
      assert.equal(head(), heads.at(-1))
      if (!main) assert.equal(git(["rev-parse", "refs/heads/main"]).trim(), base)
      git(["fsck", "--full", "--strict", "--no-dangling"])
    }
    await run({ head, connect, offline, compete, verify, verifySelection, onboarding, ...(main && !onboarding && { migrate, rollback, verifyRestart }) })
  } finally {
    try {
      const bytes = readdirSync(root, { recursive: true }).reduce((n, file) => n + statSync(join(root, file)).size, 0)
      report(`Disposable Git repository: ${bytes} bytes`)
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
  }
}

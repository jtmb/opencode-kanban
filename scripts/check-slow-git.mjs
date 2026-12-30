// Run the package test script in a private fixture; never modify production Git.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import assert from "node:assert/strict"

const root = mkdtempSync(join(tmpdir(), "kanban-slow-"))
const cwd = join(root, "package")
const temp = join(root, "temp")
const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8")
function put(file, text) {
  mkdirSync(dirname(join(cwd, file)), {recursive:true})
  writeFileSync(join(cwd, file), text)
}
const test = "src/sync/repo-local.test.ts"
const source = "src/sync/repo-local.ts"
function run(pattern, code, proof) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|pathext|comspec|programfiles|systemdrive)$/i.test(key)))
  Object.assign(env, {HOME:root, USERPROFILE:root, TMPDIR:temp, TEMP:temp, TMP:temp,
    GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:join(root,"empty"), GIT_CEILING_DIRECTORIES:root,
    BUN_NO_INSTALL:"1", NO_COLOR:"1"})
  const r = spawnSync(process.env.AUDIT_BUN || "bun", ["run","test",test,"-t",pattern],
    {cwd,env,windowsHide:true,encoding:"utf8",timeout:90000})
  const output = r.stdout + r.stderr
  console.log(pattern, r.status, output.replaceAll(root,"<fixture>"))
  assert.equal(r.status,code)
  assert.match(output,proof)
  assert.deepEqual(readdirSync(temp).filter(name => name.startsWith("kanban-")), [])
  return output
}
try {
  mkdirSync(temp)
  for (const file of ["package.json",test,"src/model.ts","src/board.ts",
    ...["github","changes","projection","config","receipts","epochs","layout","verified-gh"].map(n=>`src/sync/${n}.ts`)]) put(file,read(file))
  put(source,read(source).replace("export const runGit: GitRunner = (args, cwd) =>",`
    const delayed = new Set()
    export const runGit: GitRunner = async (args, cwd) => {
      if (!delayed.has(cwd)) { delayed.add(cwd); await Bun.sleep(5200) }
      return actual(args, cwd)
    }
    const actual: GitRunner = (args, cwd) =>`))
  run("does not create or adopt",0,/1 pass/)
  run("serializes concurrent writes",0,/1 pass/)
  put(source,read(source))
  put(test,read(test).replace("board: boards.at(-1)", "board: boards.at(0)"))
  run("serializes concurrent writes",1,/Round 0/)
  // Keep stdin open so even fast Git waits. Reject only after the child closes.
  put(test,read(test).replace('  if (ignore !== null)',`
  await new Promise((resolve, reject) => {
    const git = require("node:child_process").spawn("git", ["hash-object","--stdin"], {
      cwd:root, windowsHide:true, stdio:"pipe"
    })
    const timer = setTimeout(() => git.kill(), 250)
    git.on("close", () => {
      clearTimeout(timer)
      reject(new Error("Git timeout drained pid=" + git.pid))
    })
  })
  if (ignore !== null)`))
  const output = run("does not create or adopt",1,/Git timeout drained pid=\d+/)
  const pid = Number(output.match(/Git timeout drained pid=(\d+)/)[1])
  assert.throws(() => process.kill(pid,0), {code:"ESRCH"})
  console.log("Git exited; fixture directories removed")
} finally {
  rmSync(root,{recursive:true,force:true,maxRetries:3})
}

import { createHash } from "node:crypto"
import fs from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MARKER = /veyra-build:([a-f0-9]{64})/g
const BLANK = "0".repeat(64)

export function sourceFiles(root) {
  const out = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && !/\.test\./.test(entry.name)) out.push(path)
    }
  }
  walk(join(root, "src"))
  return out.map((path) => relative(root, path).replaceAll("\\", "/")).sort()
}

export function fingerprint(root) {
  const hash = createHash("sha256")
  for (const rel of sourceFiles(root)) {
    let text = fs.readFileSync(join(root, rel), "utf8").replace(/\r\n/g, "\n")
    if (rel === "src/build-id.ts") text = text.replace(MARKER, `veyra-build:${BLANK}`)
    hash.update(rel); hash.update("\0"); hash.update(text); hash.update("\0")
  }
  return hash.digest("hex")
}

export function currentId(root) {
  const text = fs.readFileSync(join(root, "src/build-id.ts"), "utf8")
  const matches = [...text.matchAll(MARKER)]
  return matches.length === 1 ? matches[0][1] : undefined
}

export function stamp(root) {
  const file = join(root, "src/build-id.ts")
  const text = fs.readFileSync(file, "utf8")
  if (!/veyra-build:[a-f0-9]{64}/.test(text)) throw new Error("build-id.ts has no veyra-build marker")
  const id = fingerprint(root)
  fs.writeFileSync(file, text.replace(/veyra-build:[a-f0-9]{64}/, `veyra-build:${id}`))
  return id
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] && fs.realpathSync(resolve(process.argv[1])) === fs.realpathSync(self)) {
  const root = dirname(dirname(self))
  if (process.argv.includes("--check")) {
    const expected = fingerprint(root), actual = currentId(root)
    console.log(`expected ${expected}`)
    console.log(`actual   ${actual ?? "(none)"}`)
    process.exit(actual === expected && actual !== BLANK ? 0 : 1)
  }
  console.log(`stamped ${stamp(root)}`)
}

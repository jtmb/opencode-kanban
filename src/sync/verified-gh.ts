import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat } from "node:fs/promises"
import { homedir } from "node:os"
import { posix } from "node:path"

// The official GitHub CLI release for Linux ARM64, staged by the owner and
// verified independently before use. The pin covers the whole file, so any
// replaced or rebuilt binary is rejected rather than executed.
export const VERIFIED_GH = {
  version: "2.107.0",
  platform: "linux",
  arch: "arm64",
  size: 38_731_936,
  sha256: "5570224fa0dd3c12f2a4cd32118d5321674f4418c618c2438881a1154bf7bcb4",
} as const

const DIRECTORY = `gh-${VERIFIED_GH.version}-${VERIFIED_GH.platform}-${VERIFIED_GH.arch}`
const CHAIN = [".config", "opencode", "verified-tools", DIRECTORY, "bin"] as const

/** The one pinned location. No caller, project or dedicated environment override selects it. */
export function verifiedGhPath(home: string): string {
  return posix.join(home, ...CHAIN, "gh")
}

/** The metadata needed to verify one entry; node:fs Stats satisfies it. */
export type VerifiedGhEntry = {
  dev: number
  ino: number
  mode: number
  size: number
  uid: number
  mtimeMs: number
  ctimeMs: number
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

/**
 * Test seams only. Production calls `resolveVerifiedGh()` with no options, so
 * the home directory always comes from `os.homedir()` and the path never comes
 * from a project or a caller.
 */
export type VerifiedGhOptions = {
  platform?: NodeJS.Platform
  arch?: string
  home?: string
  uid?: number
  lstat?: (path: string) => Promise<VerifiedGhEntry>
  hash?: (path: string) => Promise<string>
  cache?: Map<string, string>
}

// A successful verification is keyed by the kernel's identity metadata for the
// inode. Any rewrite, chmod or replacement changes at least ctime, so the 39 MB
// file is read once while it stays exact and re-read as soon as it does not.
const verified = new Map<string, string>()
const identity = (entry: VerifiedGhEntry) =>
  [entry.dev, entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs, entry.mode, entry.uid].join(":")
const protectedDirectory = (entry: VerifiedGhEntry, uid: number) =>
  !entry.isSymbolicLink() && entry.isDirectory() && entry.uid === uid && (entry.mode & 0o022) === 0
const protectedBinary = (entry: VerifiedGhEntry, uid: number) =>
  !entry.isSymbolicLink() && entry.isFile() && entry.uid === uid &&
  entry.size === VERIFIED_GH.size &&
  (entry.mode & 0o022) === 0 && (entry.mode & 0o100) !== 0 && (entry.mode & 0o6000) === 0
const lstatEntry = (path: string): Promise<VerifiedGhEntry> => lstat(path)
/** Streamed so the 39 MB helper is never held in memory; exported for its small-file fixture. */
export async function sha256File(file: string): Promise<string> {
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer)
  return digest.digest("hex")
}

/**
 * Returns the pinned helper path only when it is Linux ARM64 and the exact
 * binary, file mode, owner and directory chain all verify; otherwise null.
 * Never throws, so a missing or tampered helper simply keeps the ordinary
 * PATH result (a generic GitHub error for gh's ENOENT).
 */
export async function resolveVerifiedGh(options: VerifiedGhOptions = {}): Promise<string | null> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  // Every other platform keeps using gh from PATH and never touches this tree.
  if (platform !== VERIFIED_GH.platform || arch !== VERIFIED_GH.arch) return null
  const uid = options.uid ?? process.getuid?.()
  if (uid === undefined) return null
  const home = options.home ?? homedir()
  const inspect = options.lstat ?? lstatEntry
  const cache = options.cache ?? verified
  const file = verifiedGhPath(home)
  try {
    if (!protectedDirectory(await inspect(home), uid)) {
      cache.delete(file)
      return null
    }
    let directory = home
    for (const part of CHAIN) {
      directory = posix.join(directory, part)
      if (!protectedDirectory(await inspect(directory), uid)) {
        cache.delete(file)
        return null
      }
    }
    const binary = await inspect(file)
    if (!protectedBinary(binary, uid)) {
      cache.delete(file)
      return null
    }
    const current = identity(binary)
    if (cache.get(file) === current) return file
    if (await (options.hash ?? sha256File)(file) !== VERIFIED_GH.sha256) {
      cache.delete(file)
      return null
    }
    cache.set(file, current)
    return file
  } catch {
    cache.delete(file)
    return null
  }
}

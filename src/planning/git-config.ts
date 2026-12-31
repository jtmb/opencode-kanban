// Line-ending settings that come from outside the repository. Reads files only; no process is started.
import { homedir } from "node:os"
import path from "node:path"

export type Autocrlf = "true" | "input" | "false" | null

export function autocrlfOf(value: string): Autocrlf {
  if (value === "true" || value === "yes" || value === "1") return "true"
  if (value === "input") return "input"
  return value === "false" || value === "no" || value === "0" ? "false" : null
}

/**
 * `core.autocrlf` when the repository does not set it: the user's own Git config, else what Git ships with. Git for
 * Windows keeps `true` in its install folder, which cannot be found without running Git. Without this every file whose
 * line endings Git converted counted as changed there, and the scan ran out of time before the real changes.
 */
export function inheritedAutocrlf(read: (file: string) => string | null): Autocrlf {
  let found: Autocrlf | undefined
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config")
  for (const file of [path.join(base, "git", "config"), path.join(homedir(), ".gitconfig")]) {
    let inCore = false
    for (const raw of (read(file) ?? "").split(/\r?\n/)) {
      const section = /^\s*\[([^\]]+)\]/.exec(raw)
      if (section) inCore = section[1].trim().toLowerCase() === "core"
      const setting = inCore && /^\s*autocrlf\s*=\s*(.*?)\s*(?:[#;].*)?$/i.exec(raw)
      if (setting) found = autocrlfOf(setting[1].trim().toLowerCase())
    }
  }
  return found === undefined ? (process.platform === "win32" ? "true" : "false") : found
}

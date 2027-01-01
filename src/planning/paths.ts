/** File and path helpers for the delivery check: reading, and deciding whether a path stays inside a folder. */
import fs from "node:fs"
import path from "node:path"

export function toPosix(value: string): string {
  return value.replace(/\\/g, "/")
}

export function normalizeRelative(value: string): string {
  let candidate = toPosix(String(value ?? "").trim())
  while (candidate.startsWith("./")) candidate = candidate.slice(2)
  candidate = candidate.replace(/\/+$/, "")
  return candidate
}

/** The file's path relative to the project root, or the absolute path when it is outside it. */
export function projectRelative(root: string, file: string): string {
  const value = String(file ?? "").trim()
  if (!value) return ""
  const base = path.resolve(root)
  const full = path.resolve(base, value)
  const relative = toPosix(path.relative(base, full))
  if (relative === "") return "."
  if (relative.startsWith("..") || path.isAbsolute(relative)) return toPosix(full)
  return normalizeRelative(relative)
}

/** A normalized path that has already been resolved against `root`. */
export function isProjectRelative(file: string): boolean {
  return Boolean(file) && file !== "." && !path.isAbsolute(file) && file !== ".." && !file.startsWith("../")
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

export function readJson(file: string): any {
  const text = readText(file)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

export function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory()
  } catch {
    return false
  }
}

export function isWithinPath(directory: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate))
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/**
 * Resolve an existing candidate, or the nearest existing parent when the leaf
 * was deleted, and rebuild its missing suffix under that real parent.
 */
export function realPathOrNearest(candidate: string): string | null {
  try {
    let current = path.resolve(candidate)
    const missing: string[] = []
    for (;;) {
      try {
        const realCurrent = fs.realpathSync.native(current)
        return path.resolve(realCurrent, ...missing)
      } catch {
        // A link that exists but cannot be resolved (for example, a broken
        // junction) is not a missing leaf. Fail closed instead of rebuilding a
        // plausible in-boundary path through it.
        try {
          fs.lstatSync(current)
          return null
        } catch (error: any) {
          if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return null
        }
        const parent = path.dirname(current)
        if (parent === current) return null
        missing.unshift(path.basename(current))
        current = parent
      }
    }
  } catch {
    return null
  }
}

/** Resolve through links and missing leaves before deciding whether ownership stays inside. */
export function realPathWithin(candidate: string, boundary: string): boolean {
  try {
    const lexicalBoundary = path.resolve(boundary)
    const lexicalCandidate = path.resolve(candidate)
    if (!isWithinPath(lexicalBoundary, lexicalCandidate)) return false
    const realBoundary = fs.realpathSync.native(boundary)
    const realCandidate = realPathOrNearest(candidate)
    return realCandidate !== null && isWithinPath(realBoundary, realCandidate)
  } catch {
    return false
  }
}

/** A component root must resolve to its own lexical location, not a sibling junction. */
export function componentRootInside(root: string, component: string): string | null {
  const project = path.resolve(root)
  const directory = path.resolve(project, component)
  try {
    const realProject = fs.realpathSync.native(project)
    const realDirectory = fs.realpathSync.native(directory)
    const expected = path.resolve(realProject, path.relative(project, directory))
    return isWithinPath(realProject, realDirectory) && isWithinPath(realDirectory, expected) && isWithinPath(expected, realDirectory)
      ? directory
      : null
  } catch {
    return null
  }
}

export function isFileWithin(file: string, boundary: string): boolean {
  return isFile(file) && realPathWithin(file, boundary)
}

/** Extract the file paths a built-in edit, write or patch call touched. */
export function changedPaths(tool: string, input: unknown): string[] {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const files: string[] = []
  const single = value.filePath ?? value.path ?? value.file
  if (typeof single === "string" && single.trim()) files.push(single.trim())
  const many = value.filePaths ?? value.paths
  if (Array.isArray(many)) {
    for (const entry of many) if (typeof entry === "string" && entry.trim()) files.push(entry.trim())
  }
  if (tool === "patch") {
    const text = typeof value.patchText === "string" ? value.patchText : typeof value.patch === "string" ? value.patch : ""
    for (const line of text.split(/\r?\n/)) {
      const match = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line.trim())
      if (match) files.push(match[1].trim())
      const move = /^\*\*\* Move to:\s*(.+)$/.exec(line.trim())
      if (move) files.push(move[1].trim())
    }
  }
  return Array.from(new Set(files))
}

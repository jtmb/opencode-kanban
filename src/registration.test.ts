import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import {
  configPath, diagnostic, displayPath, entryBlock, packageRoot, refusalText, registrationEntries,
  registrationStatus, sameDirectory, siblingEntry, type PluginInfo,
} from "./registration"

const entries = [{ package: "C:/work/plugins/kanban" }, { package: "C:/work/plugins/orchestration-plugin" }]
const root = packageRoot(import.meta.url)
const other = { projectID: "project-crazy-racer", directory: "C:\\work\\crazy-racer" }

describe("project-config registration guidance", () => {
  test("the refusal names both package entries, the project's opencode.jsonc and the reload", () => {
    const text = refusalText({ chat: other, bound: { projectID: "project-opencode", directory: "/work/opencode" }, entries })
    expect(text).toContain('project "crazy-racer"')
    expect(text).toContain("C:/work/crazy-racer")
    expect(text).toContain('project "opencode"')
    expect(text).toContain("C:/work/crazy-racer/opencode.jsonc")
    expect(text).toContain('  { "package": "C:/work/plugins/kanban" }')
    expect(text).toContain('  { "package": "C:/work/plugins/orchestration-plugin" }')
    expect(text).toMatch(/"plugins": \[/)
    expect(text).toContain("reload OpenCode")
    expect(text).toContain("Diagnose")
    expect(text).not.toContain("Reopen this chat")
  })

  test("the entry block is valid JSON with exactly the two package entries", () => {
    const parsed = JSON.parse(`{${entryBlock(entries)}}`)
    expect(parsed).toEqual({ plugins: entries })
    expect(JSON.parse(`{${entryBlock([entries[0]!])}}`).plugins).toHaveLength(1)
  })

  test("the target config file is the chat's project directory, with a portable display path", () => {
    expect(configPath("C:\\work\\crazy-racer")).toBe("C:/work/crazy-racer/opencode.jsonc")
    expect(configPath("C:/work/crazy-racer/")).toBe("C:/work/crazy-racer/opencode.jsonc")
    expect(displayPath("\\\\server\\share\\repo\\")).toBe("//server/share/repo")
  })

  test("a host listing supplies the configured entries; a missing sibling falls back to its package name", () => {
    const listed: PluginInfo[] = [
      { id: "opencode-kanban", source: { type: "local", path: "C:\\work\\opencode\\plugins\\kanban" } },
      { id: "orchestration-plugin", source: { type: "package", target: "orchestration-plugin@1.2.3" } },
      { id: "unrelated", source: { type: "builtin" } },
    ]
    expect(registrationEntries(listed, "/work/kanban")).toEqual([
      { package: "C:/work/opencode/plugins/kanban" },
      { package: "orchestration-plugin@1.2.3" },
    ])
    const sibling = siblingEntry(root, "orchestration-plugin", "orchestration-plugin")
    // This repository keeps the sibling, so the entry is its real absolute directory; a standalone install keeps the name.
    expect(existsSync(sibling) || sibling === "orchestration-plugin").toBe(true)
    expect(registrationEntries([], root)[0]!.package).toBe(displayPath(root))
    expect(root).toBe(dirname(fileURLToPath(new URL("../package.json", import.meta.url))))
  })
})

describe("identity diagnostic", () => {
  test("a different directory with different ids reports both failed comparisons", () => {
    const value = diagnostic({
      chat: other,
      bound: { projectID: "project-opencode", directory: "C:\\work\\opencode" },
      entries,
      registration: { status: "missing", found: ["opencode-kanban"] },
    })
    expect(value.match).toBe(false)
    expect(value.matched).toBe("none")
    expect(value.failed).toEqual(["projectKey", "directory"])
    expect(value.chat).toEqual({ projectID: "project-crazy-racer", directory: "C:/work/crazy-racer" })
    expect(value.plugin).toEqual({ projectID: "project-opencode", directory: "C:/work/opencode" })
    expect(value.report).toContain('chat:    project "project-crazy-racer" (C:/work/crazy-racer)')
    expect(value.report).toContain('plugin:  project "project-opencode" (C:/work/opencode)')
    expect(value.report).toContain('failed:  project key and directory — chat "project-crazy-racer"')
    expect(value.report).toContain("missing orchestration-plugin")
    expect(value.report).not.toMatch(/token|secret|password/i)
  })

  test("two ids for one canonical directory are a directory match", () => {
    const value = diagnostic({
      chat: other,
      bound: { projectID: "project-opencode", directory: "C:\\work\\crazy-racer\\" },
      entries,
      registration: { status: "present", found: ["opencode-kanban", "orchestration-plugin"] },
    })
    expect(value.match).toBe(true)
    expect(value.matched).toBe("directory")
    expect(value.failed).toEqual([])
    expect(value.report).toContain("matched: directory — same canonical directory, different project id")
  })

  test("a same-project chat is a project-id match with no failed comparison", () => {
    const value = diagnostic({
      chat: other,
      bound: { projectID: "project-crazy-racer", directory: "C:/work/crazy-racer" },
      entries,
      registration: { status: "present", found: ["opencode-kanban", "orchestration-plugin"] },
    })
    expect(value.match).toBe(true)
    expect(value.matched).toBe("project id")
    expect(value.failed).toEqual([])
    expect(value.report).toContain("matched: project id — same project id and directory")
    expect(value.report).toContain("both entries registered")
  })

  test("Windows paths compare case-insensitively and separators are normalised", () => {
    expect(sameDirectory("C:\\Work\\Repo\\App", "c:/work/repo/app/")).toBe(true)
    expect(sameDirectory("C:\\Work\\Repo\\App", "C:\\Work\\Repo\\Other")).toBe(false)
    expect(sameDirectory("/work/repo", "/work/repo/")).toBe(true)
    expect(sameDirectory("/work/repo", "/Work/repo")).toBe(false)
  })

  test("a failed host listing is unknown, never missing", () => {
    expect(registrationStatus(undefined)).toEqual({ status: "unknown", found: [] })
    expect(registrationStatus([])).toEqual({ status: "missing", found: [] })
    expect(registrationStatus([{ id: "opencode-kanban" }, { id: "orchestration-plugin" }]))
      .toEqual({ status: "present", found: ["opencode-kanban", "orchestration-plugin"] })
  })
})

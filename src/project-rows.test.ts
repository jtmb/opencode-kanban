import { describe, expect, test } from "bun:test"
import { analyzeProjectRows, pathKey } from "./project-rows"

const canonical = "C:/Work/Workspace/repos/demo-board"
const row = (id: string, created: number, listed = canonical) => ({
  id, canonical: listed, time: { created, updated: created, active: created },
})

describe("host project rows in the diagnostic", () => {
  test("two or more rows for one canonical directory are reported as a duplicate id", () => {
    const value = analyzeProjectRows([
      row("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1000),
      row("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 2000),
      { id: "unrelated", canonical: "C:/work/other", time: { created: 1 } },
    ], canonical, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    expect(value.duplicate).toBe(true)
    expect(value.rows.map((item) => item.id)).toEqual([
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ])
    expect(value.text).toContain("project rows for C:/Work/Workspace/repos/demo-board: 2 (2 distinct ids)")
    expect(value.text).toContain("no unique worktree key")
    expect(value.text).toContain("the chat's id is aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    expect(value.text).toContain("the instance's id is bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    expect(value.text).toContain("1970-01-01T00:00:01.000Z")
    expect(value.text).not.toMatch(/token|secret|password/i)
  })

  test("one row is not a duplicate, and no rows says so instead of guessing", () => {
    expect(analyzeProjectRows([row("one", 10)], canonical).duplicate).toBe(false)
    expect(analyzeProjectRows([row("one", 10)], canonical).text).toContain("the host lists one project row")
    const missing = analyzeProjectRows([], canonical)
    expect(missing.duplicate).toBe(false)
    expect(missing.text).toContain("none returned by the host")
    expect(analyzeProjectRows(undefined, canonical).text).toContain("none returned by the host")
  })

  test("case and separator differences match, other directories do not", () => {
    const rows = [row("a", 1, "c:\\work\\workspace\\repos\\demo-board\\")]
    expect(analyzeProjectRows(rows, canonical).rows).toHaveLength(1)
    expect(analyzeProjectRows(rows, "C:/work/other").rows).toHaveLength(0)
    expect(pathKey("C:\\Work\\Repo")).toBe("c:/work/repo")
    expect(pathKey("/Work/Repo")).toBe("/Work/Repo")
  })
})

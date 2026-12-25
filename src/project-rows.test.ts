import { describe, expect, test } from "bun:test"
import { analyzeProjectRows, pathKey } from "./project-rows"

const canonical = "C:/Work/OneDrive/repos/crazy-racer"
const row = (id: string, created: number, listed = canonical) => ({
  id, canonical: listed, time: { created, updated: created, active: created },
})

describe("host project rows in the diagnostic", () => {
  test("two or more rows for one canonical directory are reported as a duplicate id", () => {
    const value = analyzeProjectRows([
      row("402ea59fd9c5e409eb08e030ddbf8d9625621998", 1795813122771),
      row("d3a0a3a9f59d03c3f148a471dae255b9138fa26d", 1795880077288),
      { id: "unrelated", canonical: "C:/work/other", time: { created: 1 } },
    ], canonical, "402ea59fd9c5e409eb08e030ddbf8d9625621998", "d3a0a3a9f59d03c3f148a471dae255b9138fa26d")
    expect(value.duplicate).toBe(true)
    expect(value.rows.map((item) => item.id)).toEqual([
      "402ea59fd9c5e409eb08e030ddbf8d9625621998",
      "d3a0a3a9f59d03c3f148a471dae255b9138fa26d",
    ])
    expect(value.text).toContain("project rows for C:/Work/OneDrive/repos/crazy-racer: 2 (2 distinct ids)")
    expect(value.text).toContain("no unique worktree key")
    expect(value.text).toContain("the chat's id is 402ea59fd9c5e409eb08e030ddbf8d9625621998")
    expect(value.text).toContain("the instance's id is d3a0a3a9f59d03c3f148a471dae255b9138fa26d")
    expect(value.text).toContain("2026-11-27T20:58:42.771Z")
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
    const rows = [row("a", 1, "c:\\work\\onedrive\\repos\\crazy-racer\\")]
    expect(analyzeProjectRows(rows, canonical).rows).toHaveLength(1)
    expect(analyzeProjectRows(rows, "C:/work/other").rows).toHaveLength(0)
    expect(pathKey("C:\\Work\\Repo")).toBe("c:/work/repo")
    expect(pathKey("/Work/Repo")).toBe("/Work/Repo")
  })
})

import { expect, test } from "bun:test"
import { formatSettingsDiagnostic } from "./settings-diagnostic"

test("settings diagnostic retains a known DOM failure and only stack coordinates", () => {
  const error = {
    name: "NotFoundError",
    message: "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
    stack: "NotFoundError: private card text\n    at privateCard (file:///private/file:13:27)\n    at other (https://example.invalid/private:49:2)",
  }
  expect(formatSettingsDiagnostic(error)).toBe(
    `[kanban] GitHub Sync settings render failed: NotFoundError: ${error.message}; stack line:column 13:27 <- 49:2`,
  )
})

test("settings diagnostic withholds arbitrary messages, names and stack content; output is bounded", () => {
  const marker = "synthetic private board text"
  const diagnostic = formatSettingsDiagnostic({
    name: marker, message: marker.repeat(1000),
    stack: `Error: ${marker}\n` + Array(300).fill(`    at ${marker} (private:3333333:7777777)`).join("\n"),
  })
  expect(diagnostic).not.toContain(marker)
  expect(diagnostic).toContain("Error: [message withheld]")
  expect(diagnostic.match(/3333333:7777777/g)).toHaveLength(4)
  expect(diagnostic.length).toBeLessThan(360)
  expect(formatSettingsDiagnostic({ name: "TypeError", message: marker })).not.toContain(marker)
})

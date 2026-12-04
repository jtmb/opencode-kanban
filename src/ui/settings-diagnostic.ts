// Only emit known runtime text. Arbitrary errors can include board content or secrets.
const safeNames = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "DOMException", "AbortError", "NotFoundError", "HierarchyRequestError", "InvalidStateError",
  "InvalidCharacterError", "SecurityError", "NotSupportedError"])
const safeMessages = new Set([
  "The node to be removed is not a child of this node.",
  "The node before which the new node is to be inserted is not a child of this node.",
  "The node to be replaced is not a child of this node.",
  "This operation was aborted",
  "The operation was aborted.",
])
const nativePrefix = /^Failed to execute '(?:insertBefore|removeChild|replaceChild)' on 'Node': /

export function formatSettingsDiagnostic(error: unknown) {
  const detail = error as { name?: unknown; message?: unknown; stack?: unknown } | undefined
  const name = typeof detail?.name === "string" && safeNames.has(detail.name) ? detail.name : "Error"
  const raw = typeof detail?.message === "string" && detail.message.length <= 240 ? detail.message : ""
  const message = safeMessages.has(raw.replace(nativePrefix, "")) ? raw : "[message withheld]"
  // Do not emit paths, URLs, frame names, first-line messages, or arbitrary stack text.
  const stack = typeof detail?.stack === "string" ? detail.stack.slice(0, 4096).split("\n").slice(1, 13) : []
  const frames = stack.flatMap((line) => {
    const location = /^\s*at\s+.+:(\d{1,7}):(\d{1,7})\)?\s*$/.exec(line)
    return location ? [`${location[1]}:${location[2]}`] : []
  }).slice(0, 4)
  return `[kanban] GitHub Sync settings render failed: ${name}: ${message}; stack line:column ${frames.join(" <- ") || "[unavailable]"}`
}

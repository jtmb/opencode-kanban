// Only change this request's catalog, never registrations or permissions.
const actions = ["get", "create", "update", "enable", "delete", "test", "runs"]
type Definition = { description: string; input: unknown }

export function discoverHooks<T extends Definition>(request: {
  tools: Record<string, T>
  messages: readonly { role: string; content: unknown }[]
  agent: string
}) {
  try {
    // Restrict optimization to Build. Custom agents may have a fixed tool contract.
    if (request.agent !== "build" || !Array.isArray(request.messages)) return
    const tools = request.tools
    const prefix = ["kanban_hooks_", "kanban.hooks_"].find(p => Object.hasOwn(tools, p + "list"))
    if (!prefix || !actions.every(a => Object.hasOwn(tools, prefix + a))) return
    for (const message of request.messages) {
      if (message.role !== "assistant" && message.role !== "tool") continue
      if (!Array.isArray(message.content)) return
      for (const part of message.content) {
        if (part.type !== "tool-result" && part.type !== "tool-call") continue
        if (/^kanban[._]hooks_/.test(part.name) || (part.namespace === "kanban" && part.name.startsWith("hooks_"))) return
      }
    }
    const next = { ...tools }
    const list = prefix + "list"
    next[list] = { ...tools[list], description: tools[list].description +
      " Call first to reveal hook get/create/update/enable/delete/test/runs on the next step." }
    for (const action of actions) delete next[prefix + action]
    request.tools = next
  } catch {
    // Unknown host shapes and frozen requests keep the full catalog.
  }
}

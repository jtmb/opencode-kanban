// Card 12.2 K5: the choices for the 2.6 GUI's Start session dialog, from the server's own registries (the legacy GUI
// asked its client: agent.list, model.list, model.default, command.list; src/ui/session-link.tsx 241-327). Pure:
// index.ts passes the registries' answers, which arrive as a list or as `{ data: list }`.

export type ModelPick = { providerID: string; id: string }
export type SessionChoices = {
  /** Primary agents a chat can start with: not hidden, not subagent-only (session-link.tsx 121). */
  agents: { id: string; name: string; description: string; model: ModelPick | null }[]
  models: { providerID: string; id: string; name: string; variants: string[] }[]
  defaultModel: ModelPick | null
  /** Whether the host has a `goal` command, so "Start with goal" can be offered. */
  goal: boolean
}

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : Array.isArray((value as { data?: unknown } | null)?.data) ? (value as { data: unknown[] }).data : []
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")
const pick = (value: unknown): ModelPick | null => {
  const row = value as { providerID?: unknown; id?: unknown; modelID?: unknown } | null
  const providerID = text(row?.providerID)
  const id = text(row?.id) || text(row?.modelID)
  return providerID && id ? { providerID, id } : null
}

export function sessionChoices(agents: unknown, models: unknown, defaultModel: unknown, commands: unknown): SessionChoices {
  const agentRows = listOf(agents).flatMap((value) => {
    const row = value as { id?: unknown; name?: unknown; description?: unknown; mode?: unknown; hidden?: unknown; model?: unknown } | null
    const id = text(row?.id)
    if (!id || row?.hidden === true || row?.mode === "subagent") return []
    return [{ id, name: text(row?.name) || id, description: text(row?.description), model: pick(row?.model) }]
  })
  const modelRows = listOf(models).flatMap((value) => {
    const row = value as { name?: unknown; variants?: unknown; enabled?: unknown } | null
    const ref = pick(row)
    // A disabled model is never offered (session-link.tsx 74).
    if (!ref || row?.enabled === false) return []
    // "default" is the host's own effort, offered as the Default entry, never as a variant (session-link.tsx 64-68).
    const variants = listOf(row?.variants).map((variant) => text((variant as { id?: unknown } | null)?.id))
      .filter((id) => id && id !== "default")
    return [{ ...ref, name: text(row?.name) || ref.id, variants }]
  })
  const fallback = (defaultModel as { data?: unknown } | null)?.data !== undefined ? (defaultModel as { data?: unknown }).data : defaultModel
  return {
    agents: agentRows,
    models: modelRows,
    defaultModel: pick(fallback),
    goal: listOf(commands).some((value) => text((value as { name?: unknown } | null)?.name) === "goal"),
  }
}

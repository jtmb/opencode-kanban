// Owner, 2026-12-31: every tool must read well in the chat. Desktop 2.7 prints a direct tool call as its name, the
// input's `description` as a sentence, and the other simple inputs. A plugin cannot draw anything else there.
import { expect, test } from "bun:test"
import { hookTools } from "./hooks-tools"
import { boardTools } from "./tools"

/** Tools whose own inputs already read well, and what the person sees. */
const READS_WELL: Record<string, string> = {
  list: "no IDs: the filters are the whole call",
  create: "the card's title and description",
  update: "the card's new title or description",
  comment: "the comment itself",
  hooks_list: "no inputs",
}

test("every Kanban tool has a line a person can read in the chat", () => {
  const tools = [...boardTools({} as never, {} as never), ...hookTools({} as never, "p1", {} as never, {} as never)]
  expect(tools.length).toBeGreaterThan(12)
  for (const tool of tools) {
    const chatLine = tool.name !== "create" && tool.name !== "update" && "description" in tool.input.fields
    expect([tool.name, chatLine || tool.name in READS_WELL]).toEqual([tool.name, true])
    expect([tool.name, chatLine && tool.name in READS_WELL]).toEqual([tool.name, false])
    expect(tool.description.length).toBeGreaterThan(20)
  }
})

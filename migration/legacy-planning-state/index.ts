import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { exportLegacyState } from "../../src/planning/legacy-state"

// Load explicitly for a one-time export. No agent, tool or permission changes.
export default Plugin.define({
  id: "plan-accountability",
  effect: (ctx) => exportLegacyState(ctx.storage, ctx.options.exportTo).pipe(
    Effect.flatMap((rows) => Effect.logInfo("legacy planning state exported", { rows })),
    Effect.catchCause(() => Effect.logWarning("legacy planning state export unavailable or already exists")),
  ),
})

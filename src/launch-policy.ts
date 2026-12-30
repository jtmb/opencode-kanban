import { sameDirectory } from "./registration"

/**
 * Optional link with the Subagents plugin (orchestration-plugin), inside one
 * server process. A board starts an agent by creating its chat, so that
 * plugin's hook on the `subagent` tool never sees it. It leaves its decision
 * on globalThis per folder, and the board asks for it here. Without that plugin
 * there is no entry and the host chooses the model, as before.
 */
export const LAUNCH_POLICIES = Symbol.for("opencode-orchestration.launch-policies.v1")

export type AgentModel = { providerID: string; id: string; variant?: string }
export type LaunchDecision = { ok: true; model?: AgentModel } | { ok: false; message: string }
type LaunchPolicy = { directory: string; decide(request: { agent: string; sessionID?: string }): Promise<LaunchDecision> }

/** The newest entry wins: during a reload the old one can still be there. */
function policyFor(directory: string) {
  const policies = (globalThis as unknown as { [LAUNCH_POLICIES]?: Iterable<LaunchPolicy> })[LAUNCH_POLICIES]
  return policies ? [...policies].filter(p => sameDirectory(p.directory, directory)).at(-1) : undefined
}

/**
 * `readyBy`: plugins of one folder load side by side, and a board with waiting
 * work acts at once. Until that time an absent policy may only be late, so wait.
 */
export async function launchDecision(directory: string, agent: string, sessionID: string | undefined, readyBy: number,
  pause = 250): Promise<LaunchDecision> {
  let policy = policyFor(directory)
  while (!policy && Date.now() < readyBy) {
    await new Promise(done => setTimeout(done, pause))
    policy = policyFor(directory)
  }
  if (!policy) return { ok: true }
  try {
    return await policy.decide({ agent, ...(sessionID && { sessionID }) })
  } catch (error) {
    // The owner may have chosen a model. Starting on another one is the fault this file exists to prevent.
    return { ok: false, message: `The Subagents settings could not be read (${error instanceof Error ? error.message : String(error)}).` }
  }
}

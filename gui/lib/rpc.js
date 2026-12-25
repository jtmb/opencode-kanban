// Calls the server half's KanbanRpc (src/rpc.ts) through `Server.RpcAsync`, and turns the protocol's answer into a
// value or an Error. Host-free: the window half passes its Server service in.
//
// `POST /api/rpc/<id>/<method>` answers `{ output }` on success. A failure is an RpcError body
// (`{ _tag, type, message, data }`, @opencode/protocol errors.js), or no body when nothing answered.

const RPC_ID = "opencode-kanban.server"

/** An Error naming the server's reason: the RpcError message, the host's error, the body text, or the status. */
function failure(response) {
  const json = response && response.json
  const body = json && typeof json === "object" ? json : {}
  const status = response ? response.status : 0
  const message = (typeof body.message === "string" && body.message) ||
    (response && typeof response.error === "string" && response.error) ||
    (response && typeof response.text === "string" && response.text.trim()) ||
    (status ? `The board server answered ${status}.` : "The board server did not answer.")
  const error = new Error(message)
  error.name = (typeof body.type === "string" && body.type) || (typeof body._tag === "string" && body._tag) || "Error"
  error.status = status
  return error
}

/**
 * `call(method, input, options)` resolves to the method's output. `options.directory` scopes the request to the
 * chat's directory; `options.timeout` is in seconds (the host clamps it to 1..300).
 */
function createRpc(Server, rpcId) {
  const id = rpcId || RPC_ID
  return async function call(method, input, options) {
    const opts = {}
    if (options && options.directory) opts.directory = options.directory
    // Another connected server (the GitHub Sync page targets the chosen project's server).
    if (options && options.server) opts.server = options.server
    if (options && options.timeout) opts.timeout = options.timeout
    const response = await Server.RpcAsync(id, method, input, opts)
    if (!response || !response.ok) throw failure(response)
    const json = response.json
    return json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output") ? json.output : json
  }
}

/** The legacy controller's wording (src/ui/controller.ts errorText): `Name: message`. */
function errorText(error) {
  const detail = error || {}
  if (typeof detail.message !== "string") return String(error)
  const name = typeof detail.name === "string" && detail.name ? detail.name : "Error"
  return detail.message ? `${name}: ${detail.message}` : name
}

/** Card 11 vision review: a server status refusal reads as a sentence, other errors keep errorText. */
function saveFailureText(error) {
  const detail = error || {}
  const status = /UnexpectedStatus:\s*(\d{3})/.exec(errorText(error))
  const http = detail.status
  const bareStatus = Number.isInteger(http) && detail.message === `The board server answered ${http}.`
  const code = status ? status[1] : bareStatus ? String(http) : ""
  return code ? `The server refused the change (HTTP ${code}). The board shows what was last saved.` : errorText(error)
}

module.exports = { RPC_ID, createRpc, errorText, saveFailureText, failure }

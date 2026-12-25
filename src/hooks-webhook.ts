import type { BoardEvent } from "./hooks-events"

export function validDestination(value: string) {
  if (value.length > 2048 || /[\s\\?#]/.test(value) || !value.startsWith("https://")) return false
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !value.split("/")[2]?.includes("@") &&
      !!url.hostname && url.href === value
  } catch { return false }
}

// The approved destinations come from owner settings, never the hook body.
export async function sendWebhook(destination: string, approved: readonly string[], event: BoardEvent,
  deliveryID: string, send: (url: string, init: RequestInit) => Promise<Response>) {
  if (!validDestination(destination)) return "invalid destination"
  if (!approved.includes(destination)) return "not approved"
  const body = JSON.stringify({ event: event.type, cardID: event.cardId, deliveryID })
  if (new TextEncoder().encode(body).length > 4096) return "payload too large"
  try {
    const response = await send(destination, {
      method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" }, body,
    })
    void response.body?.cancel().catch(() => {})
    return response.ok ? "sent" : "rejected"
  } catch { return "unconfirmed" }
}

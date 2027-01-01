/** What a passing `delivery_check` leaves behind for each card it named. The board's tools and the Reviewer read it. */
export interface DeliveryPass {
  at: number
  sessionID: string
  behaviour: string
  /** The files the check counted as this delivery's own, and the command it was told about. Both can be empty. */
  changed: string[]
  check: string
  docs: string[]
  docsReason: string
  decisions: string[]
  decisionsReason: string
  /** Why the main HANDOFF.md was left as it is. Missing in passes from before 2027. */
  handoffReason?: string
}

/** The board's own gates. They are always on and listed on the Hooks page beside the hooks. */
export type GateID = "delivery-check" | "reviewer-approval"

export const passKey = (cardID: string) => `delivery-pass.${cardID}`

/** A stored value is only a pass when it says when. */
export const deliveryPass = (value: unknown): DeliveryPass | undefined =>
  value && typeof value === "object" && Number.isFinite((value as DeliveryPass).at) ? value as DeliveryPass : undefined

/**
 * The board's answer for one move: the card's last pass, and the code files this chat edited after its own last pass.
 * `reviewed` are those of them that belong to the card's own checked delivery.
 */
export interface DeliveryGate {
  pass?: DeliveryPass
  pending: string[]
  reviewed: string[]
}
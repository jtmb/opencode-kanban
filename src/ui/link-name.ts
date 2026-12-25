import type { Card } from "../model"

/**
 * A linked card's name for its link button in the card detail: never empty, so the button always shows a name (card 05,
 * design-check rule 18). An unknown ID is a deleted card; a card whose title is blank is "Untitled card".
 */
export const linkedName = (card: Pick<Card, "title"> | undefined): string => (card ? card.title.trim() || "Untitled card" : "Deleted card")

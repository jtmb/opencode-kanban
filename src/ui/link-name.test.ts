// Card 05 review round 3: the link button's name is never empty.
import { expect, test } from "bun:test"

import { linkedName } from "./link-name"

test("a linked card's name: its title, 'Untitled card' when blank, 'Deleted card' when gone", () => {
  expect(linkedName({ title: "Spring sale" })).toBe("Spring sale")
  expect(linkedName({ title: "  " })).toBe("Untitled card")
  expect(linkedName(undefined)).toBe("Deleted card")
})

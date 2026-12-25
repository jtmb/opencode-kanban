// Card 12.2 K5 review: the server reads a picked board file for the 2.6 GUI's import. Synthetic files under the OS temp
// directory, removed afterwards.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addColumn, createCard } from "./board"
import { readBoardFileAt } from "./board-file"
import { BOARD_FILE_MAX_BYTES, exportBoard } from "./board-transfer"
import { decodeBoard, emptyBoard } from "./model"
import { testEnv } from "./testkit"

let dir = ""
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "kanban-board-file-")) })
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

test("a board file anywhere on disk comes back as the parsed board with its label", async () => {
  const env = testEnv("alex")
  let board = addColumn(emptyBoard(), "Blocked", 2)
  board = createCard(board, { title: "From another machine", columnId: "todo" }, env).board
  const file = join(dir, "Kanban Export (1).JSON")
  await writeFile(file, exportBoard(board, { label: "elsewhere" }))
  const read = await readBoardFileAt(file)
  expect(read.label).toBe("elsewhere")
  expect(typeof read.exportedAt).toBe("string")
  expect(decodeBoard(read.doc).board.cards.map((card) => card.title)).toEqual(["From another machine"])
})

test("only an absolute path to a .json file within the size limit is read, and errors never quote the file", async () => {
  const secret = join(dir, "notes.json")
  await writeFile(secret, "TOP-SECRET-TOKEN not json")
  await expect(readBoardFileAt(secret)).rejects.toThrow(/^The file is not valid JSON\.$/)
  await expect(readBoardFileAt(secret)).rejects.not.toThrow(/TOP-SECRET-TOKEN/)
  const other = join(dir, "other.json")
  await writeFile(other, JSON.stringify({ hello: "TOP-SECRET-TOKEN" }))
  await expect(readBoardFileAt(other)).rejects.toThrow(/^The file is not a Kanban board export/)
  await expect(readBoardFileAt(other)).rejects.not.toThrow(/TOP-SECRET-TOKEN/)
  const text = join(dir, "board.txt")
  await writeFile(text, "{}")
  await expect(readBoardFileAt(text)).rejects.toThrow("A board file is a .json file.")
  await expect(readBoardFileAt("relative/board.json")).rejects.toThrow("Choose a board file to import.")
  const folder = join(dir, "folder.json")
  await mkdir(folder)
  await expect(readBoardFileAt(folder)).rejects.toThrow("A board file is a .json file.")
  await expect(readBoardFileAt(join(dir, "missing.json"))).rejects.toThrow("The file could not be read.")
  const large = join(dir, "large.json")
  await writeFile(large, "")
  await truncate(large, BOARD_FILE_MAX_BYTES + 1)
  await expect(readBoardFileAt(large)).rejects.toThrow(`The file is larger than ${BOARD_FILE_MAX_BYTES / 1024 / 1024} MB.`)
})

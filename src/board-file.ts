// Card 12.2 (K5 review): the 2.6 GUI imports a board file from any folder, as the legacy GUI's file input did. A
// window can read only inside its workspace (`Workspace.ReadFileAsync`), so on a local server the window asks the
// server half to read the file the native picker returned. This module is that read, kept narrow on purpose: only an
// absolute path to a regular `.json` file within the import size limit, and the caller gets a parsed board back,
// never the file's text, so the method cannot be used to read other files.
import { readFile, stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { BoardError } from "./board"
import { BOARD_FILE_MAX_BYTES, parseBoardFile } from "./board-transfer"
import { encodeBoard } from "./model"

export type BoardFileRead = { doc: string; label: string | null; exportedAt: string | null }

/** Reads and validates a board file the user picked. Throws a BoardError whose message never quotes the file. */
export async function readBoardFileAt(path: string): Promise<BoardFileRead> {
  if (typeof path !== "string" || !isAbsolute(path)) throw new BoardError("Choose a board file to import.")
  if (!/\.json$/i.test(path)) throw new BoardError("A board file is a .json file.")
  let size: number
  try {
    const info = await stat(path)
    if (!info.isFile()) throw new BoardError("A board file is a .json file.")
    size = info.size
  } catch (error) {
    if (error instanceof BoardError) throw error
    throw new BoardError("The file could not be read.")
  }
  if (size > BOARD_FILE_MAX_BYTES) throw new BoardError(`The file is larger than ${BOARD_FILE_MAX_BYTES / 1024 / 1024} MB.`)
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    throw new BoardError("The file could not be read.")
  }
  const parsed = parseBoardFile(text)
  // JSON.parse's own message can quote part of the file, so that one reason is given without it.
  if (!parsed.ok) throw new BoardError(/^The file is not valid JSON/.test(parsed.error) ? "The file is not valid JSON." : parsed.error)
  return { doc: encodeBoard(parsed.board), label: parsed.label, exportedAt: parsed.exportedAt }
}

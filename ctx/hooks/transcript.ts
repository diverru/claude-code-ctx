import type { EngineInterface } from 'claude-code'
import { getProfile } from './profiles'

export const MAX_SCAN_BYTES = 512 * 1024 * 1024
const READ_CHUNK_BYTES = 4 * 1024 * 1024

export class TranscriptError extends Error {}

export type TranscriptFile = { path: string; size: number }

function joinBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const joined = new Uint8Array(first.length + second.length)
  joined.set(first)
  joined.set(second, first.length)

  return joined
}

export async function statTranscript($: EngineInterface, path: string): Promise<TranscriptFile> {
  const { size } = await $.fs.stat(path)

  return { path, size }
}

export async function getSessionTranscript($: EngineInterface): Promise<TranscriptFile> {
  const { transcriptPath } = await $.session.info()
  if (transcriptPath === '') throw new TranscriptError(getProfile().errors.noTranscript)

  return statTranscript($, transcriptPath)
}

// Stubs and notes promise the recall tool, so compaction checks before it edits. A transcript that grows past the
// cap later stays readable: an original row is older than its stub or note, and the scan stops at the cap.
export async function validateTranscriptForRecall($: EngineInterface): Promise<TranscriptFile> {
  const file = await getSessionTranscript($)
  if (file.size > MAX_SCAN_BYTES) throw new TranscriptError(`the transcript is ${Math.round(file.size / 2 ** 20)} MiB, over the ${MAX_SCAN_BYTES / 2 ** 20} MiB the recall tool scans`)

  return file
}

// A chunk's text as its lines, without the empty piece after the last line break.
function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()

  return lines
}

// $.fs.read gives at most 4 MiB at a time, so the file is read in byte ranges that end on a line break.
// The visitor gets each line (a chunk's last partial line waits for the next chunk) and returns true to stop.
// The scan goes from the byte `start` to MAX_SCAN_BYTES of the file at most and ends early on a read that returns nothing.
export async function scanTranscriptLines($: EngineInterface, file: TranscriptFile, visit: (line: string) => boolean, start = 0): Promise<void> {
  const scanBytes = Math.min(file.size, MAX_SCAN_BYTES)
  const decoder = new TextDecoder()
  let carry = new Uint8Array(0)

  for (let offset = start; offset < scanBytes; offset += READ_CHUNK_BYTES) {
    const { base64 } = await $.fs.read(file.path, { as: 'bytes', offset, length: READ_CHUNK_BYTES })
    if (base64 === '') break
    const bytes = joinBytes(carry, Uint8Array.fromBase64(base64))
    const cut = bytes.lastIndexOf(10)
    carry = bytes.slice(cut + 1)
    for (const line of splitLines(decoder.decode(bytes.subarray(0, cut + 1)))) {
      if (visit(line)) return
    }
  }

  for (const line of splitLines(decoder.decode(carry))) {
    if (visit(line)) return
  }
}

// Only a tool output over this size becomes a stub; the fork prompt states it.
export const MIN_OUTPUT_CHARS = 4000

// Recall's reply bounds; recall's description states them, so texts.ts reads them from here.
export const MAX_REPLY_CHARS = 20000
export const DEFAULT_LIMIT = 400
export const DEFAULT_MATCHES = 200
export const MAX_LIMIT = 2000
export const MATCH_CHARS = 300

// One token is about this many characters; the size checks and the savings estimate use it.
export const CHARS_PER_TOKEN = 4

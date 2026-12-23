import type { EngineInterface } from 'claude-code'
import { getPluginDataDirectory, logDebug } from './data'
import { DEFAULT_PROFILE_ID, PROFILES, type Profile } from './profiles'

const ACCOUNTS_FILE = 'accounts.json'

// The account key is the Claude config directory of the process: each account has its own CLAUDE_CONFIG_DIR.
// A transcript path is no key: accounts may share a projects folder through a link.
async function getAccountKey($: EngineInterface): Promise<string | undefined> {
  const configured = await $.env.get('CLAUDE_CONFIG_DIR')
  if (configured !== undefined && configured !== '') return stripSlashes(configured)

  // Unset means the default directory, under HOME.
  const home = await $.env.get('HOME')

  return home === undefined || home === '' ? undefined : `${stripSlashes(home)}/.claude`
}

const stripSlashes = (path: string): string => path.replace(/\/+$/, '')

function readMapping(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')

  return parsed as Record<string, unknown>
}

// accounts.json maps an account key to "a" or "b". Anything else gives the default profile and one debug line.
export async function chooseProfile($: EngineInterface): Promise<Profile> {
  const fallback = PROFILES[DEFAULT_PROFILE_ID]
  try {
    const key = await getAccountKey($)
    if (key === undefined) {
      logDebug($, `profile ${fallback.id}: the account key is unknown`)
      return fallback
    }

    const dataDirectory = await getPluginDataDirectory($)
    const mapping = readMapping(await $.fs.read(`${dataDirectory}/${ACCOUNTS_FILE}`))
    const listed = Object.entries(mapping).find(([candidate]) => stripSlashes(candidate) === key)
    if (listed === undefined) {
      logDebug($, `profile ${fallback.id}: the account is not listed in ${ACCOUNTS_FILE}`)
      return fallback
    }

    const entry = listed[1]
    if (entry !== 'a' && entry !== 'b') {
      logDebug($, `profile ${fallback.id}: the account is listed in ${ACCOUNTS_FILE} with a profile that does not exist`)
      return fallback
    }

    return PROFILES[entry]
  } catch (error) {
    logDebug($, `profile ${fallback.id}: ${ACCOUNTS_FILE} is missing or invalid (${String(error).slice(0, 120)})`)
    return fallback
  }
}

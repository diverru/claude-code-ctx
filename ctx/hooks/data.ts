import type { EngineInterface } from 'claude-code'

// The plugin's data folder (kept across updates, shared by every account that uses this install).
export async function getPluginDataDirectory($: EngineInterface): Promise<string> {
  const dataDirectory = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
  if (dataDirectory === undefined || dataDirectory === '') throw new Error('the plugin data folder is not set')

  return dataDirectory
}

export function logDebug($: EngineInterface, text: string): void {
  try {
    $.ui.log(text, { to: 'debug' })
  } catch {
    // A log line must never break the caller.
  }
}

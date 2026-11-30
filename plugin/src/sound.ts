// The sound played when a pomodoro or a break ends. Orca's notifications.show takes only a title
// and a body (no sound), so the worker plays a WAV from assets/sounds with the operating system's
// own player: afplay on macOS, paplay or aplay on Linux, PowerShell's SoundPlayer on Windows.
import { execFile } from 'node:child_process'
import { join } from 'node:path'

export type SoundChoice = 'timer' | 'chime' | 'off'

/** Settings → Pomodoro: what plays when each kind of timer ends, and how loud. */
export const FOCUS_SOUND_KEY = 'focusSound'
export const BREAK_SOUND_KEY = 'breakSound'
export const VOLUME_KEY = 'soundVolume'
export const SOUND_SETTING_KEYS: readonly string[] = [FOCUS_SOUND_KEY, BREAK_SOUND_KEY, VOLUME_KEY]

export const DEFAULT_FOCUS_SOUND: SoundChoice = 'timer'
export const DEFAULT_BREAK_SOUND: SoundChoice = 'chime'
export const DEFAULT_VOLUME = 80

export const SOUND_FILES: Record<Exclude<SoundChoice, 'off'>, string> = {
  timer: 'timer-ring.wav',
  chime: 'chime.wav'
}

export function soundChoice(value: unknown, fallback: SoundChoice): SoundChoice {
  return value === 'timer' || value === 'chime' || value === 'off' ? value : fallback
}

/** 0 to 100; anything else is the default. */
export function clampVolume(value: unknown, fallback = DEFAULT_VOLUME): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(100, Math.max(0, n))
}

export function soundPath(root: string, choice: Exclude<SoundChoice, 'off'>): string {
  return join(root, 'assets', 'sounds', SOUND_FILES[choice])
}

export type PlayCommand = { file: string; args: string[] }

/** The players to try, in order, for `path` at `volume` (1 to 100). Windows plays at full volume. */
export function playCommands(platform: string, path: string, volume: number): PlayCommand[] {
  if (platform === 'darwin') {
    return [{ file: '/usr/bin/afplay', args: ['-v', (volume / 100).toFixed(2), path] }]
  }
  if (platform === 'win32') {
    const quoted = `'${path.replace(/'/g, "''")}'`
    return [
      {
        file: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer ${quoted}).PlaySync()`]
      }
    ]
  }
  return [
    { file: 'paplay', args: [`--volume=${Math.round((volume / 100) * 65536)}`, path] },
    { file: 'aplay', args: ['-q', path] }
  ]
}

function runPlayer(command: PlayCommand): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command.file, command.args, { timeout: 15_000 }, (error) => (error ? reject(error) : resolve()))
  })
}

/** Plays `path` with the first player that works; volume 0 plays nothing. */
export async function playFile(
  path: string,
  volume: number,
  platform: string,
  run: (command: PlayCommand) => Promise<void> = runPlayer
): Promise<void> {
  if (volume <= 0) return
  let lastError: unknown = null
  for (const command of playCommands(platform, path, volume)) {
    try {
      await run(command)
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('no sound player')
}

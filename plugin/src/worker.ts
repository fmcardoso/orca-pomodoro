// The Pomodoro worker owns the timer. Its state lives in orca.storage as wall-clock facts
// (endsAt / pausedRemainingMs), so a worker reload or an Orca restart picks up exactly where it
// was and still counts and notifies a pomodoro that ended while Orca was closed, once.
//
// With a status bar item and `main`, Orca keeps this worker running while the plugin is enabled.
import type { OrcaWorkerApi } from 'orca/worker'
import { PANEL_ID, STATE_EVENT, STORE_KEY } from './protocol.ts'
import { openPanelWithCli, pluginRoot } from './open-panel.ts'
import {
  BREAK_SOUND_KEY,
  clampVolume,
  DEFAULT_BREAK_SOUND,
  DEFAULT_FOCUS_SOUND,
  FOCUS_SOUND_KEY,
  playFile,
  SOUND_SETTING_KEYS,
  soundChoice,
  soundPath,
  VOLUME_KEY,
  type SoundChoice
} from './sound.ts'
import {
  BREAK_DONE_BODY,
  BREAK_DONE_TITLE,
  adjustToday,
  clampMinutes,
  countOn,
  DEFAULT_MINUTES,
  FINISHED_LINGER_MS,
  localDateKey,
  MINUTE,
  nextLocalMidnight,
  normalizeStore,
  notificationBody,
  pause,
  reconcile,
  reset,
  resetDay,
  setMinutes,
  SHORT_BREAK_MINUTES,
  snapshot,
  start,
  startBreak,
  suggestedBreakMinutes,
  statusBarView,
  toggle,
  type PomodoroStore,
  type Snapshot,
  type StatusBarView,
  type TimerKind
} from './timer.ts'

export const STATUS_ITEM_ID = 'pomodoro'

/** How long a run of setting changes (typing a volume) waits before playing one preview. */
export const PREVIEW_DELAY_MS = 400

/** Swappable clock, panel opener and sound player, so tests can drive time without sleeping. */
export const env = {
  now: (): number => Date.now(),
  openPanel: (orca: OrcaWorkerApi): Promise<void> => openPanelWithCli(orca, PANEL_ID),
  playSound: async (choice: Exclude<SoundChoice, 'off'>, volume: number): Promise<void> => {
    const root = pluginRoot()
    if (!root) throw new Error('plugin folder not found')
    await playFile(soundPath(root, choice), volume, process.platform)
  }
}

type Mutation = (store: PomodoroStore, now: number) => PomodoroStore

let stopCurrent: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  let disposed = false
  let cache: PomodoroStore | null = null
  let lastWritten = ''
  let lastBar = ''
  let ticker: ReturnType<typeof setInterval> | null = null
  let endTimer: ReturnType<typeof setTimeout> | null = null
  let midnightTimer: ReturnType<typeof setTimeout> | null = null
  let previewTimer: ReturnType<typeof setTimeout> | null = null
  let queue: Promise<unknown> = Promise.resolve()

  /** One operation at a time, so a tick and a click never both count the same pomodoro. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn)
    queue = next.catch(() => undefined)
    return next
  }

  async function focusMinutes(): Promise<number> {
    try {
      return clampMinutes(await orca.settings.get('focusMinutes'), DEFAULT_MINUTES)
    } catch {
      return DEFAULT_MINUTES
    }
  }

  /** What plays when a `kind` timer ends, and how loud; read fresh each time. */
  async function soundFor(kind: TimerKind): Promise<{ choice: SoundChoice; volume: number }> {
    // Unreadable settings read as their defaults.
    const read = (key: string) => orca.settings.get(key).catch(() => undefined)
    const [choice, volume] = await Promise.all([
      read(kind === 'break' ? BREAK_SOUND_KEY : FOCUS_SOUND_KEY),
      read(VOLUME_KEY)
    ])
    return {
      choice: soundChoice(choice, kind === 'break' ? DEFAULT_BREAK_SOUND : DEFAULT_FOCUS_SOUND),
      volume: clampVolume(volume)
    }
  }

  /** Never waits for the sound and never fails the caller: a missing player is only logged. */
  async function playEndSound(kind: TimerKind): Promise<void> {
    const { choice, volume } = await soundFor(kind)
    if (choice === 'off' || volume === 0) return
    env.playSound(choice, volume).catch((error: Error) => orca.log(`sound failed: ${error.message}`))
  }

  async function load(): Promise<PomodoroStore> {
    const raw = await orca.storage.get(STORE_KEY)
    return normalizeStore(raw, await focusMinutes())
  }

  async function save(store: PomodoroStore): Promise<void> {
    const json = JSON.stringify(store)
    if (json === lastWritten) return
    lastWritten = json
    await orca.storage.set(STORE_KEY, store as never)
  }

  /** Reads, catches up with the clock, applies `mutate`, writes, then tells everyone. */
  function apply(mutate?: Mutation): Promise<Snapshot> {
    return serial(async () => {
      const now = env.now()
      const loaded = await load()
      const caught = reconcile(loaded, now)
      let store = caught.store
      if (mutate) store = mutate(store, now)
      if (caught.changed || store !== loaded) await save(store)
      cache = store
      if (caught.completed) await notifyDone(store, loaded.timer.kind, loaded.timer.endsAt ?? now, now)
      const snap = snapshot(store, now)
      publish(snap)
      schedule(store, now)
      return snap
    })
  }

  /**
   * A pomodoro is always reported (with its count), even one that ended while Orca was closed; its
   * break is suggested only while the panel still offers it. A break that ended long ago is not.
   */
  async function notifyDone(
    after: PomodoroStore,
    kind: TimerKind,
    endedAt: number,
    now: number
  ): Promise<void> {
    const endedOn = localDateKey(endedAt)
    const count = countOn(after, endedOn)
    const fresh = now - endedAt <= FINISHED_LINGER_MS
    orca.log(`${kind === 'break' ? 'break' : 'pomodoro'} finished (${endedOn}: ${count})`)
    if (kind === 'break' && !fresh) return
    // A pomodoro that ended while Orca was closed is still notified, but not rung for.
    if (fresh) await playEndSound(kind)
    try {
      await orca.host.call(
        'notifications.show',
        kind === 'break'
          ? { title: BREAK_DONE_TITLE, body: BREAK_DONE_BODY }
          : {
              title: 'Pomodoro done 🍅',
              body: notificationBody(count, fresh ? suggestedBreakMinutes(count) : null)
            }
      )
    } catch (error) {
      orca.log(`notification failed: ${(error as Error).message}`)
    }
  }

  function publish(snap: Snapshot): void {
    updateStatusBar(statusBarView(snap))
    try {
      orca.panels.post(STATE_EVENT, snap)
    } catch (error) {
      orca.log(`post failed: ${(error as Error).message}`)
    }
  }

  function updateStatusBar(view: StatusBarView): void {
    const key = JSON.stringify(view)
    if (key === lastBar) return
    lastBar = key
    orca.host
      .call('statusBar.update', { id: STATUS_ITEM_ID, ...view, visible: true })
      .catch((error: Error) => {
        lastBar = ''
        orca.log(`statusBar.update failed: ${error.message}`)
      })
  }

  function clearTimers(): void {
    if (ticker) clearInterval(ticker)
    if (endTimer) clearTimeout(endTimer)
    if (midnightTimer) clearTimeout(midnightTimer)
    ticker = endTimer = midnightTimer = null
  }

  /** Ticks once a second only while running; otherwise wakes only for the next real change. */
  function schedule(store: PomodoroStore, now: number): void {
    if (disposed) return
    clearTimers()
    const { timer } = store
    if (timer.status === 'running' && timer.endsAt !== null) {
      ticker = setInterval(tick, 1000)
      endTimer = setTimeout(() => void apply(), Math.max(0, timer.endsAt - now) + 20)
    } else if (timer.status === 'finished' && timer.finishedAt !== null) {
      endTimer = setTimeout(
        () => void apply(),
        Math.max(0, timer.finishedAt + FINISHED_LINGER_MS - now) + 20
      )
    }
    // The day's count changes at local midnight even when nothing runs.
    midnightTimer = setTimeout(() => void apply(), nextLocalMidnight(now) - now + 1000)
  }

  function tick(): void {
    if (!cache) return
    const now = env.now()
    if (cache.timer.status === 'running' && (cache.timer.endsAt ?? 0) <= now) {
      void apply()
      return
    }
    updateStatusBar(statusBarView(snapshot(cache, now)))
  }

  const run = (mutate?: Mutation) => () => apply(mutate)

  // Panel requests.
  orca.panels.handle('pomodoro.get', run())
  orca.panels.handle('pomodoro.start', ({ minutes }) =>
    apply((s, now) => start(s, now, minutes === undefined ? undefined : clampMinutes(minutes)))
  )
  orca.panels.handle('pomodoro.startBreak', ({ minutes }) =>
    apply((s, now) => startBreak(s, now, clampMinutes(minutes, SHORT_BREAK_MINUTES)))
  )
  orca.panels.handle('pomodoro.pause', run(pause))
  orca.panels.handle('pomodoro.toggle', run(toggle))
  orca.panels.handle('pomodoro.reset', run((s) => reset(s)))
  orca.panels.handle('pomodoro.setMinutes', ({ minutes }) =>
    apply((s) => setMinutes(s, clampMinutes(minutes)))
  )
  orca.panels.handle('pomodoro.resetDay', run(resetDay))
  orca.panels.handle('pomodoro.adjustCount', ({ delta }) =>
    apply((s, now) => (delta === 1 || delta === -1 ? adjustToday(s, now, delta) : s))
  )

  // Palette commands (and the status bar item / keybinding).
  orca.commands.register('pomodoro.toggle', async () => {
    const snap = await apply(toggle)
    const what = snap.kind === 'break' ? 'Break' : 'Pomodoro'
    return snap.status === 'running'
      ? `${what} running ${snap.kind === 'break' ? '☕' : '🍅'}`
      : `${what} paused`
  })
  orca.commands.register('pomodoro.reset', async () => {
    await apply((s) => reset(s))
    return 'Timer reset'
  })
  orca.commands.register('pomodoro.resetDay', async () => {
    await apply(resetDay)
    return "Today's count cleared"
  })
  orca.commands.register('pomodoro.focus25', async () => {
    await apply((s, now) => start(s, now, 25))
    return '25 min focus started 🍅'
  })
  orca.commands.register('pomodoro.focus50', async () => {
    await apply((s, now) => start(s, now, 50))
    return '50 min focus started 🍅'
  })
  orca.commands.register('pomodoro.break', async () => {
    let started = false
    const snap = await apply((s, now) => {
      const next = startBreak(s, now, snapshot(s, now).suggestedBreakMinutes)
      started = next !== s
      return next
    })
    return started
      ? `${Math.round(snap.durationMs / MINUTE)} min break started ☕`
      : 'Finish or reset the timer before taking a break'
  })
  orca.commands.register('pomodoro.open', async () => {
    try {
      await env.openPanel(orca)
    } catch (error) {
      orca.log(`open panel failed: ${(error as Error).message}`)
      return `Couldn't open the panel: ${(error as Error).message}`
    }
    return undefined
  })

  // The person changed the default length in Settings: apply it if nothing is counting. Changing
  // a sound or the volume plays it once, so it can be heard without waiting for a timer.
  const settingsSub = orca.settings.onDidChange(({ key }) => {
    if (SOUND_SETTING_KEYS.includes(key)) {
      if (previewTimer) clearTimeout(previewTimer)
      previewTimer = setTimeout(() => {
        previewTimer = null
        void playEndSound(key === BREAK_SOUND_KEY ? 'break' : 'focus')
      }, PREVIEW_DELAY_MS)
      return
    }
    if (key !== 'focusMinutes') return
    void focusMinutes().then((m) => apply((s) => setMinutes(s, m)))
  })
  // Someone else wrote the store (another worker generation): redraw from it.
  const storageSub = orca.storage.onDidChange(({ key }) => {
    if (key !== STORE_KEY) return
    void orca.storage.get(STORE_KEY).then((raw) => {
      if (JSON.stringify(raw) === lastWritten) return
      lastWritten = ''
      void apply()
    })
  })

  // Catch up now: a pomodoro that ended while Orca was closed is counted and notified here.
  void apply()

  stopCurrent = () => {
    disposed = true
    clearTimers()
    if (previewTimer) clearTimeout(previewTimer)
    settingsSub.dispose()
    storageSub.dispose()
  }
}

export async function deactivate(): Promise<void> {
  stopCurrent?.()
  stopCurrent = null
}

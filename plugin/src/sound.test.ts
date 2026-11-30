import { assert, test } from 'orca/testing'
import { clampVolume, playCommands, playFile, soundChoice, soundPath, type PlayCommand } from './sound.ts'

test('reads the sound settings defensively', () => {
  assert.equal(soundChoice('chime', 'timer'), 'chime')
  assert.equal(soundChoice('off', 'timer'), 'off')
  assert.equal(soundChoice('loud', 'timer'), 'timer')
  assert.equal(soundChoice(undefined, 'chime'), 'chime')
  assert.equal(clampVolume(55), 55)
  assert.equal(clampVolume(140), 100)
  assert.equal(clampVolume(-3), 0)
  assert.equal(clampVolume('x'), 80)
  assert.equal(clampVolume(NaN, 30), 30)
})

test('the sound files live in assets/sounds', () => {
  assert.equal(soundPath('/p', 'timer'), '/p/assets/sounds/timer-ring.wav')
  assert.equal(soundPath('/p', 'chime'), '/p/assets/sounds/chime.wav')
})

test('picks each platform player, with the volume where it can take one', () => {
  assert.deepEqual(playCommands('darwin', '/a b.wav', 80), [
    { file: '/usr/bin/afplay', args: ['-v', '0.80', '/a b.wav'] }
  ])
  assert.deepEqual(playCommands('linux', '/s.wav', 50), [
    { file: 'paplay', args: ['--volume=32768', '/s.wav'] },
    { file: 'aplay', args: ['-q', '/s.wav'] }
  ])
  const [win] = playCommands('win32', "C:\\Users\\o'neil\\s.wav", 80)
  assert.equal(win.file, 'powershell.exe')
  assert.match(win.args[win.args.length - 1], /SoundPlayer 'C:\\Users\\o''neil\\s\.wav'\)\.PlaySync\(\)$/)
})

test('falls back to the next player, and fails only when none works', async () => {
  const tried: string[] = []
  const paplayMissing = async (c: PlayCommand) => {
    tried.push(c.file)
    if (c.file === 'paplay') throw new Error('ENOENT')
  }
  await playFile('/s.wav', 80, 'linux', paplayMissing)
  assert.deepEqual(tried, ['paplay', 'aplay'])

  await assert.rejects(
    playFile('/s.wav', 80, 'linux', async () => {
      throw new Error('no audio')
    }),
    /no audio/
  )

  tried.length = 0
  await playFile('/s.wav', 0, 'darwin', paplayMissing)
  assert.deepEqual(tried, []) // volume 0 plays nothing
})

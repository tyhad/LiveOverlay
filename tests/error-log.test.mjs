import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createErrorLogger } from '../src/error-log'
import { writeFileAtomic } from '../src/scene-store'

test('createErrorLogger writes daily WIB logs, redacts secrets, caps size, and prunes old files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'liveoverlay-log-test-'))
  try {
    // Old log > 14 days
    writeFileSync(join(dir, 'liveoverlay-2026-11-01.log'), 'old\n', 'utf8')
    const fixedNow = new Date('2026-11-30T02:00:00Z') // 09:00 WIB

    const logger = createErrorLogger({
      logDir: dir,
      prefix: 'liveoverlay',
      maxDays: 14,
      maxBytesPerDay: 1500,
      enabled: true,
      now: () => fixedNow,
    })

    logger.logInfo('server', 'SERVER_START', { port: 3000, apiKey: 'secret-value', sessionKey: 11436 })
    logger.logError('tiktok', new Error('Socket boom'), { token: 'abc123' })

    const logPath = logger.getLogFilePath(fixedNow)
    const content = readFileSync(logPath, 'utf8')
    assert.match(content, /\[INFO\] \[server\] SERVER_START/)
    assert.match(content, /"apiKey":"\[REDACTED\]"/)
    assert.match(content, /"sessionKey":11436/)
    assert.match(content, /\[ERROR\] \[tiktok\] Socket boom/)
    assert.match(content, /"token":"\[REDACTED\]"/)
    assert.equal(content.includes('secret-value'), false)
    assert.equal(content.includes('abc123'), false)

    // Old file pruned
    assert.throws(() => readFileSync(join(dir, 'liveoverlay-2026-11-01.log'), 'utf8'))

    // Size cap enforcement
    for (let i = 0; i < 25; i++) {
      logger.logError('spam', `Error payload number ${i} with padding text`)
    }
    const capped = readFileSync(logPath, 'utf8')
    assert.match(capped, /\[LOG_TRUNCATED\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeFileAtomic writes and overwrites target cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'liveoverlay-atomic-test-'))
  try {
    const target = join(dir, 'state.json')
    await writeFileAtomic(target, '{"v":1}')
    await writeFileAtomic(target, '{"v":2}')
    assert.equal(readFileSync(target, 'utf8'), '{"v":2}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

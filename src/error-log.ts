import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'

export interface ErrorLoggerOptions {
  logDir?: string
  prefix?: string
  maxDays?: number
  maxBytesPerDay?: number
  enabled?: boolean
  now?: () => Date
}

export interface ErrorLogger {
  logError: (scope: string, err: unknown, extra?: Record<string, unknown>) => void
  logInfo: (scope: string, message: string, extra?: Record<string, unknown>) => void
  getLogFilePath: (date?: Date) => string
}

const DEFAULT_MAX_DAYS = 14
const DEFAULT_MAX_BYTES_PER_DAY = 2 * 1024 * 1024
const SENSITIVE_KEY_RE = /secret|token|api[_-]?key|auth|password/i

function isTestProcess(): boolean {
  return process.argv.some((arg) => arg === 'test' || /\.test\.[cm]?[jt]sx?$/.test(arg))
}

function formatWibDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970'
  const m = parts.find((p) => p.type === 'month')?.value ?? '01'
  const d = parts.find((p) => p.type === 'day')?.value ?? '01'
  return `${y}-${m}-${d}`
}

function formatWibDateTime(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} WIB`
}

function redactExtra(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redactExtra(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactExtra(v, depth + 1)
    }
  }
  return out
}

function formatErrorDetail(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      message: err.message || err.name || 'Error',
      stack: err.stack,
    }
  }
  if (typeof err === 'string') return { message: err }
  try {
    return { message: JSON.stringify(err) }
  } catch {
    return { message: String(err) }
  }
}

export function createErrorLogger(options: ErrorLoggerOptions = {}): ErrorLogger {
  const logDir = options.logDir ?? resolve(process.cwd(), 'logs')
  const prefix = options.prefix ?? 'liveoverlay'
  const maxDays = Math.max(1, options.maxDays ?? DEFAULT_MAX_DAYS)
  const maxBytesPerDay = Math.max(1024, options.maxBytesPerDay ?? DEFAULT_MAX_BYTES_PER_DAY)
  const enabled = options.enabled ?? !isTestProcess()
  const now = options.now ?? (() => new Date())

  let lastPruneDay = ''
  const truncatedDays = new Set<string>()
  const fileNameRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d{4}-\\d{2}-\\d{2})\\.log$`)

  const getLogFilePath = (date = now()): string => {
    const day = formatWibDate(date)
    return resolve(logDir, `${prefix}-${day}.log`)
  }

  const pruneOldLogs = (todayDay: string) => {
    if (lastPruneDay === todayDay) return
    lastPruneDay = todayDay
    try {
      const todayMs = Date.parse(`${todayDay}T00:00:00Z`)
      if (!Number.isFinite(todayMs)) return
      const entries = readdirSync(logDir)
      for (const name of entries) {
        const match = fileNameRe.exec(name)
        if (!match) continue
        const fileDayMs = Date.parse(`${match[1]}T00:00:00Z`)
        if (!Number.isFinite(fileDayMs)) continue
        const ageDays = (todayMs - fileDayMs) / 86_400_000
        if (ageDays > maxDays) {
          try {
            unlinkSync(resolve(logDir, name))
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const writeLine = (level: 'INFO' | 'ERROR', scope: string, message: string, stack?: string, extra?: Record<string, unknown>) => {
    if (!enabled) return
    try {
      const current = now()
      const day = formatWibDate(current)
      if (truncatedDays.has(day)) return

      mkdirSync(logDir, { recursive: true })
      pruneOldLogs(day)

      const filePath = resolve(logDir, `${prefix}-${day}.log`)
      let currentSize = 0
      try {
        currentSize = statSync(filePath).size
      } catch {
        currentSize = 0
      }

      if (currentSize >= maxBytesPerDay) {
        truncatedDays.add(day)
        appendFileSync(
          filePath,
          `[${formatWibDateTime(current)} | ${current.toISOString()}] [WARN] [logger] [LOG_TRUNCATED] Daily log cap (${maxBytesPerDay} bytes) reached.\n`,
          'utf8',
        )
        return
      }

      const safeExtra = extra && Object.keys(extra).length > 0 ? ` ${JSON.stringify(redactExtra(extra))}` : ''
      const stackBlock = stack ? `\n${stack}` : ''
      const line = `[${formatWibDateTime(current)} | ${current.toISOString()}] [${level}] [${scope}] ${message}${safeExtra}${stackBlock}\n`
      appendFileSync(filePath, line, 'utf8')
    } catch {
      // Logger must never throw
    }
  }

  return {
    logError(scope, err, extra) {
      const detail = formatErrorDetail(err)
      writeLine('ERROR', scope, detail.message, detail.stack, extra)
    },
    logInfo(scope, message, extra) {
      writeLine('INFO', scope, message, undefined, extra)
    },
    getLogFilePath,
  }
}

const defaultLogger = createErrorLogger()

export function logError(scope: string, err: unknown, extra?: Record<string, unknown>): void {
  defaultLogger.logError(scope, err, extra)
}

export function logInfo(scope: string, message: string, extra?: Record<string, unknown>): void {
  defaultLogger.logInfo(scope, message, extra)
}

let handlersInstalled = false

export function installProcessErrorHandlers(onFatalCleanup?: () => Promise<void> | void): void {
  if (handlersInstalled) return
  handlersInstalled = true

  process.on('unhandledRejection', (reason) => {
    logError('process.unhandledRejection', reason, {
      uptimeSec: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
    })
    console.error('[fatal-guard] Unhandled rejection:', reason)
  })

  process.on('uncaughtException', (err) => {
    logError('process.uncaughtException', err, {
      uptimeSec: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
    })
    console.error('[fatal-guard] Uncaught exception:', err)
    Promise.resolve()
      .then(() => onFatalCleanup?.())
      .catch(() => {})
      .finally(() => process.exit(1))
    setTimeout(() => process.exit(1), 1500).unref()
  })
}

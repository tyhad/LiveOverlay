import { writeFileAtomic } from './scene-store'

export interface ObsConfig {
  enabled: boolean
  host: string
  port: number
  password: string
}

export interface ObsConfigPatch {
  enabled?: boolean
  host?: string
  port?: number
  password?: string
  clearPassword?: boolean
}

export interface RedactedObsConfig {
  enabled: boolean
  host: string
  port: number
  hasPassword: boolean
}

export const DEFAULT_OBS_CONFIG: ObsConfig = {
  enabled: false,
  host: '127.0.0.1',
  port: 4455,
  password: '',
}

function normalizeHost(raw: unknown): { host: string; extractedPort?: number } {
  if (typeof raw !== 'string') return { host: DEFAULT_OBS_CONFIG.host }
  let text = raw.trim()
  if (!text) return { host: DEFAULT_OBS_CONFIG.host }

  const hadScheme = /^wss?:\/\//i.test(text)
  text = text.replace(/^wss?:\/\//i, '').replace(/\/.*$/, '').trim()
  if (!text) return { host: DEFAULT_OBS_CONFIG.host }

  let extractedPort: number | undefined
  if (text.startsWith('[')) {
    const closeIdx = text.indexOf(']')
    if (closeIdx > 1) {
      const rest = text.slice(closeIdx + 1)
      text = text.slice(1, closeIdx)
      if (rest.startsWith(':')) {
        const p = Number(rest.slice(1))
        if (Number.isInteger(p) && p >= 1 && p <= 65535) extractedPort = p
      }
    }
  } else {
    const parts = text.split(':')
    if (parts.length === 2) {
      const p = Number(parts[1])
      if (Number.isInteger(p) && p >= 1 && p <= 65535 && parts[0]) {
        text = parts[0]
        if (hadScheme) extractedPort = p
      }
    }
  }

  return { host: text || DEFAULT_OBS_CONFIG.host, extractedPort }
}

export function normalizeObsConfig(raw: unknown): ObsConfig {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const { host, extractedPort } = normalizeHost(data.host)
  const rawPort = data.port !== undefined && data.port !== null && data.port !== ''
    ? Number(data.port)
    : (extractedPort ?? DEFAULT_OBS_CONFIG.port)
  const port = Number.isFinite(rawPort)
    ? Math.max(1, Math.min(65535, Math.floor(rawPort)))
    : DEFAULT_OBS_CONFIG.port
  const password = typeof data.password === 'string' ? data.password : ''
  return {
    enabled: Boolean(data.enabled),
    host,
    port,
    password,
  }
}

export function redactObsConfig(config: ObsConfig): RedactedObsConfig {
  return {
    enabled: config.enabled,
    host: config.host,
    port: config.port,
    hasPassword: config.password.length > 0,
  }
}

export async function loadObsConfigFile(path: string): Promise<ObsConfig> {
  const file = Bun.file(path)
  if (!(await file.exists())) return { ...DEFAULT_OBS_CONFIG }
  try {
    const parsed = JSON.parse(await file.text())
    return normalizeObsConfig(parsed)
  } catch {
    return { ...DEFAULT_OBS_CONFIG }
  }
}

export async function saveObsConfigFile(path: string, patch: ObsConfigPatch): Promise<ObsConfig> {
  const current = await loadObsConfigFile(path)
  let nextPassword = current.password
  if (patch.clearPassword === true) {
    nextPassword = ''
  } else if (typeof patch.password === 'string' && patch.password.length > 0) {
    nextPassword = patch.password
  }

  const next = normalizeObsConfig({
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
    host: patch.host !== undefined ? patch.host : current.host,
    port: patch.port !== undefined ? patch.port : current.port,
    password: nextPassword,
  })
  await writeFileAtomic(path, JSON.stringify(next, null, 2))
  return next
}

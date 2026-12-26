import { deflateRawSync, inflateRawSync } from 'node:zlib'

export interface ZipEntry {
  name: string
  data: Uint8Array
}

export interface ExtractZipOptions {
  maxEntries?: number
  maxTotalBytes?: number
}

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024
const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
const UTF8_FLAG = 0x0800
const STORE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function validateEntryName(rawName: string): string {
  const name = rawName.replace(/\\/g, '/')
  if (!name || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw new Error(`Invalid zip entry name: "${rawName}"`)
  }
  const parts = name.split('/')
  if (parts.some((p) => p === '..')) {
    throw new Error(`Zip entry escapes target directory: "${rawName}"`)
  }
  return name
}

function shouldStore(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && STORE_EXTS.has(name.slice(dot).toLowerCase())
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear())
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { dosTime, dosDate }
}

/** Create a standard PKZIP archive using STORE for compressed images and DEFLATE for everything else. */
export function createZip(entries: ZipEntry[]): Uint8Array {
  const { dosTime, dosDate } = toDosDateTime(new Date())
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const name = validateEntryName(entry.name)
    const nameBytes = encoder.encode(name)
    const raw = entry.data
    const crc = Bun.hash.crc32(raw) >>> 0

    let method = 0
    let payload: Uint8Array = raw
    if (!shouldStore(name) && raw.byteLength > 0) {
      const deflated = deflateRawSync(raw)
      if (deflated.byteLength < raw.byteLength) {
        method = 8
        payload = deflated
      }
    }

    const localHeader = new Uint8Array(30 + nameBytes.byteLength)
    const lv = new DataView(localHeader.buffer)
    lv.setUint32(0, LOCAL_SIG, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, UTF8_FLAG, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, payload.byteLength, true)
    lv.setUint32(22, raw.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    localHeader.set(nameBytes, 30)

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength)
    const cv = new DataView(centralHeader.buffer)
    cv.setUint32(0, CENTRAL_SIG, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, UTF8_FLAG, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, payload.byteLength, true)
    cv.setUint32(24, raw.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    centralHeader.set(nameBytes, 46)

    localParts.push(localHeader, payload)
    centralParts.push(centralHeader)
    offset += localHeader.byteLength + payload.byteLength
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, EOCD_SIG, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  const totalSize = offset + centralSize + eocd.byteLength
  const out = new Uint8Array(totalSize)
  let cursor = 0
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor)
    cursor += part.byteLength
  }
  return out
}

/** Extract a standard PKZIP archive using the Central Directory (supports STORE & DEFLATE). */
export function extractZip(bytes: Uint8Array, opts: ExtractZipOptions = {}): ZipEntry[] {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  if (bytes.byteLength < 22) {
    throw new Error('Invalid zip archive: file is too small')
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const minOffset = Math.max(0, bytes.byteLength - 65557)
  let eocdOffset = -1
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid zip archive: end of central directory not found')
  }

  const entryCount = view.getUint16(eocdOffset + 10, true)
  const centralSize = view.getUint32(eocdOffset + 12, true)
  const centralOffset = view.getUint32(eocdOffset + 16, true)
  if (entryCount > maxEntries) {
    throw new Error(`Zip archive exceeds maximum entry limit (${maxEntries})`)
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid zip archive: central directory out of bounds')
  }

  const entries: ZipEntry[] = []
  let totalBytes = 0
  let cursor = centralOffset

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== CENTRAL_SIG) {
      throw new Error('Invalid zip archive: malformed central directory entry')
    }

    const method = view.getUint16(cursor + 10, true)
    const expectedCrc = view.getUint32(cursor + 16, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)

    const nameStart = cursor + 46
    if (nameStart + nameLen + extraLen + commentLen > bytes.byteLength) {
      throw new Error('Invalid zip archive: truncated central directory entry')
    }
    const rawName = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen))
    if (rawName.includes('\\') || rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName) || rawName.includes('\0')) {
      throw new Error(`Invalid zip entry name: "${rawName}"`)
    }
    cursor = nameStart + nameLen + extraLen + commentLen

    // Skip directory entries
    if (rawName.endsWith('/')) continue
    const name = validateEntryName(rawName)

    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== LOCAL_SIG) {
      throw new Error(`Invalid zip archive: bad local header for "${name}"`)
    }
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Invalid zip archive: truncated payload for "${name}"`)
    }
    if (totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(`Zip archive exceeds maximum extracted size (${maxTotalBytes} bytes)`)
    }

    const compressed = bytes.subarray(dataStart, dataEnd)
    let data: Uint8Array
    if (method === 0) {
      data = compressed.slice()
    } else if (method === 8) {
      const remainingBudget = maxTotalBytes - totalBytes
      const inflated = inflateRawSync(compressed, { maxOutputLength: remainingBudget })
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
    } else {
      throw new Error(`Unsupported zip compression method (${method}) for "${name}"`)
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(`Invalid zip archive: size mismatch for "${name}"`)
    }
    const actualCrc = Bun.hash.crc32(data) >>> 0
    if (actualCrc !== expectedCrc) {
      throw new Error(`Invalid zip archive: CRC-32 mismatch for "${name}"`)
    }

    totalBytes += data.byteLength
    entries.push({ name, data })
  }

  return entries
}

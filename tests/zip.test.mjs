import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createZip, extractZip } from '../src/zip.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

test('zip round-trip preserves UTF-8 JSON and binary PNG bytes', () => {
  const jsonText = JSON.stringify({ name: 'F1 2026 🏁', items: ['a', 'b', 'c'.repeat(400)] })
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 255, 0, 128])
  const svg = encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>')

  const archive = createZip([
    { name: 'manifest.json', data: encoder.encode(jsonText) },
    { name: 'uploads/test.png', data: fakePng },
    { name: 'uploads/icon.svg', data: svg },
  ])

  assert.equal(archive[0], 0x50)
  assert.equal(archive[1], 0x4b)

  const extracted = extractZip(archive)
  assert.equal(extracted.length, 3)

  const byName = new Map(extracted.map((e) => [e.name, e.data]))
  assert.equal(decoder.decode(byName.get('manifest.json')), jsonText)
  assert.deepEqual(byName.get('uploads/test.png'), fakePng)
  assert.deepEqual(byName.get('uploads/icon.svg'), svg)
})

test('zip rejects path traversal and absolute entry names', () => {
  assert.throws(() => createZip([{ name: '../evil.png', data: new Uint8Array([1]) }]))
  assert.throws(() => createZip([{ name: '/abs/evil.png', data: new Uint8Array([1]) }]))
  assert.throws(() => createZip([{ name: 'C:\\evil.png', data: new Uint8Array([1]) }]))
})

test('extractZip enforces maxTotalBytes limit', () => {
  const payload = encoder.encode('a'.repeat(5000))
  const archive = createZip([{ name: 'big.txt', data: payload }])
  assert.throws(() => extractZip(archive, { maxTotalBytes: 1000 }), /maximum extracted size/)
})

test('extractZip detects corrupted payload via CRC-32', () => {
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30, 40])
  const archive = createZip([{ name: 'uploads/a.png', data: fakePng }])
  // Flip one byte in the stored payload right after the local header (30 + 13 = 43).
  archive[43] ^= 0xff
  assert.throws(() => extractZip(archive), /CRC-32 mismatch/)
})

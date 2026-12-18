import assert from 'node:assert/strict'
import { inflateRawSync } from 'node:zlib'
import { crc32 } from '@colanwrite/shared/xlsx'

export interface ParsedZipEntry {
  name: string
  method: number
  flags: number
  versionNeeded: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
  data: Uint8Array
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

/** 读取 ZIP 中央目录并解压 STORED/DEFLATE 条目（含 data descriptor），校验 CRC 与大小 */
export function readZipEntries(raw: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  let eocd = -1
  for (let i = raw.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  assert.notEqual(eocd, -1, '缺少 ZIP EOCD')
  const count = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  let cursor = cdOffset
  const entries = new Map<string, ParsedZipEntry>()
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const versionNeeded = view.getUint16(cursor + 6, true)
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const crc = view.getUint32(cursor + 16, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decode(raw.subarray(cursor + 46, cursor + 46 + nameLen))

    const localView = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    assert.equal(localView.getUint32(localOffset, true), 0x04034b50, `本地头签名错误：${name}`)
    assert.equal(localView.getUint16(localOffset + 4, true), 20)
    assert.equal(versionNeeded, 20)
    assert.equal(localView.getUint16(localOffset + 6, true), flags)
    assert.equal(localView.getUint16(localOffset + 8, true), method)
    const localCrc = localView.getUint32(localOffset + 14, true)
    const localCompressed = localView.getUint32(localOffset + 18, true)
    const localUncompressed = localView.getUint32(localOffset + 22, true)
    const localNameLen = localView.getUint16(localOffset + 26, true)
    const localExtraLen = localView.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = raw.subarray(dataStart, dataStart + compressedSize)
    if ((flags & 0x0008) !== 0) {
      assert.equal(localCrc, 0)
      assert.equal(localCompressed, 0)
      assert.equal(localUncompressed, 0)
      const desc = dataStart + compressedSize
      assert.equal(localView.getUint32(desc, true), 0x08074b50, `缺少 data descriptor：${name}`)
      assert.equal(localView.getUint32(desc + 4, true), crc)
      assert.equal(localView.getUint32(desc + 8, true), compressedSize)
      assert.equal(localView.getUint32(desc + 12, true), uncompressedSize)
    } else {
      assert.equal(localCrc, crc)
      assert.equal(localCompressed, compressedSize)
      assert.equal(localUncompressed, uncompressedSize)
    }

    let data: Uint8Array
    if (method === 0) {
      assert.equal(compressedSize, uncompressedSize)
      data = compressed
    } else if (method === 8) {
      const inflated = inflateRawSync(compressed)
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
      assert.equal(data.length, uncompressedSize, `解压大小不匹配：${name}`)
    } else {
      throw new Error(`不支持的 ZIP method：${method}`)
    }
    assert.equal(crc32(data), crc, `CRC 不匹配：${name}`)
    entries.set(name, {
      name, method, flags, versionNeeded, crc, compressedSize, uncompressedSize, localOffset, data,
    })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export function readZipText(raw: Uint8Array): string {
  const parts: string[] = []
  for (const entry of readZipEntries(raw).values()) {
    parts.push(entry.name, decode(entry.data))
  }
  return parts.join('\n')
}

export function zipEntryText(raw: Uint8Array, name: string): string {
  const entry = readZipEntries(raw).get(name)
  assert.ok(entry, `缺少条目 ${name}`)
  return decode(entry.data)
}

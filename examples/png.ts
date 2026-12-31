/**
 * PNG chunks, read and written with one codec: each is a length, a type, its
 * data, and a checksum of the type and data.
 */
import * as Array from "effect/Array"
import * as Result from "effect/Result"

import { BinaryCodec as C, Encoding, Parser, Token } from "@thomasfosterau/effect-parse"

const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const chunkType = C.bytes(4).pipe(
  C.transform({
    decode: (bytes) => Encoding.latin1.text(bytes, 0, bytes.length),
    encode: (type: string) => new TextEncoder().encode(type)
  })
)

/** What a chunk's checksum covers. */
const Chunk = C.struct({ type: chunkType, data: C.rest })

export type Chunk = C.BinaryCodec.Type<typeof Chunk>

// PNG's length counts the data alone, not the four bytes of the type before it
const chunkLength = C.beU32.pipe(C.transform({ decode: (count) => count + 4, encode: (count: number) => count - 4 }))

const CheckedChunk = C.struct({ chunk: C.lengthPrefixed(chunkLength, Chunk), crc: C.beU32 })

/** The data of an `IHDR` chunk, the first in a file. */
export const Header = C.struct({
  width: C.beU32,
  height: C.beU32,
  bitDepth: C.u8,
  colourType: C.u8,
  compression: C.u8,
  filter: C.u8,
  interlace: C.u8
})

const crcTable = Array.makeBy(256, (byte) =>
  Array.reduce(Array.range(1, 8), byte, (total) => ((total & 1) === 1 ? 0xedb88320 ^ (total >>> 1) : total >>> 1))
)

const crc32 = (bytes: Uint8Array): number =>
  (bytes.reduce((crc, byte) => (crcTable[(crc ^ byte) & 255] ?? 0) ^ (crc >>> 8), -1) ^ -1) >>> 0

const checksum = (chunk: Chunk): Result.Result<number, C.EncodeError> => Result.map(C.encode(Chunk, chunk), crc32)

/** Reads one chunk, checking its checksum. */
export const chunk: Parser.Parser<Chunk, never, never, Uint8Array> = C.decoder(CheckedChunk).pipe(
  Parser.filter(({ chunk, crc }) => Result.getOrUndefined(checksum(chunk)) === crc),
  Parser.expected("chunk with a valid checksum"),
  Parser.map(({ chunk }) => chunk)
)

/** Reads the chunks of a PNG file. */
export const png = Parser.preceded(Token.literal(signature), Parser.repeat(chunk, { min: 1 }))

/** Writes one chunk, with its checksum. */
export const encodeChunk = (chunk: Chunk): Result.Result<Uint8Array, C.EncodeError> =>
  Result.flatMap(checksum(chunk), (crc) => C.encode(CheckedChunk, { chunk, crc }))

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  parts.reduce((offset, part) => {
    out.set(part, offset)
    return offset + part.length
  }, 0)
  return out
}

/** Writes a PNG file from its chunks. */
export const encodePng = (chunks: ReadonlyArray<Chunk>): Result.Result<Uint8Array, C.EncodeError> =>
  Result.map(Result.all(chunks.map(encodeChunk)), (encoded) => concat([signature, ...encoded]))

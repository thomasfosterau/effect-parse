import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as String from "effect/String"
import type { Encoding } from "../Encoding.js"
import type { Fail, State } from "../Input.js"

import { outOfBounds } from "./array.js"
// -----------------------------------------------------------------------------
// Decoding results
// -----------------------------------------------------------------------------

/** `Encoding.decode`: the input is malformed. */
export const Invalid = -1
/** `Encoding.decode`: the input ends inside a sequence. */
export const Truncated = -2
/** `next`: the input has ended. */
export const End = -3

// -----------------------------------------------------------------------------
// Encodings
// -----------------------------------------------------------------------------

/**
 * Units below this value decode to themselves with width 1, so hot loops can
 * skip `decode`. Defaults to 0x80 for ASCII compatible encodings.
 */
const FastLimit: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/Encoding/FastLimit")

/**
 * Whether an input, a literal or a chunk has no units (characters, bytes or
 * tokens).
 */
export const isEmptyUnits = (units: string | Uint8Array | ReadonlyArray<unknown>): boolean =>
  Predicate.isString(units)
    ? String.isEmpty(units)
    : units instanceof Uint8Array
      ? units.byteLength === 0
      : Array.isReadonlyArrayEmpty(units)

/** @internal */
export const fastLimit = (enc: Encoding<any>): number =>
  // SAFETY: the built-in encodings carry the internal `FastLimit` key; on any other encoding it reads `undefined`
  (enc as Encoding<any> & { readonly [FastLimit]?: number })[FastLimit] ??
  (enc.asciiCompatible && enc.unit === 1 ? 0x80 : 0)

/**
 * `String.fromCharCode`, seen as taking its argument list through `apply` as
 * any array-like (which `Function.prototype.apply` accepts), such as a view of
 * bytes.
 */
export interface FromCharCodes {
  readonly apply: (thisArg: null, codes: ArrayLike<number>) => string
}

const asciiChars: ReadonlyArray<string> = /*#__PURE__*/ globalThis.Array.from({ length: 128 }, (_, index) =>
  globalThis.String.fromCharCode(index)
)

/**
 * The code point that starts `s`: for a string known to hold one, such as
 * one element of `Array.from(string)`. On an empty string it is `NaN`, which,
 * like the `undefined` of `codePointAt(0)`, matches no code point.
 */
export const firstCodePoint = (text: string): number => text.codePointAt(0) ?? Number.NaN

/** `String.fromCodePoint`, with the ASCII characters cached. */
export const charOf = (cp: number): string =>
  cp < 128
    ? (asciiChars[cp] ?? outOfBounds(cp))
    : cp < 0x10000
      ? globalThis.String.fromCharCode(cp)
      : globalThis.String.fromCodePoint(cp)

const decodeString = (text: string, index: number, end: number): number => {
  const code = text.charCodeAt(index)
  if ((code & 0xf800) !== 0xd800) return code
  if (code <= 0xdbff) {
    if (index + 1 >= end) return Truncated
    const delta = text.charCodeAt(index + 1)
    if ((delta & 0xfc00) === 0xdc00) return ((code - 0xd800) << 10) + (delta - 0xdc00) + 0x10000
  }
  return Invalid
}

/**
 * JavaScript strings: UTF-16 code units. Offsets are code-unit indices and
 * slices are `String.prototype.slice`s, so no decoding is needed.
 */
// SAFETY: an `Encoding` with the internal `FastLimit` key, which its type doesn't declare
export const string: Encoding<string> = {
  name: "UTF-16",
  unit: 1,
  asciiCompatible: true,
  decode: decodeString,
  width: (cp) => (cp > 0xffff ? 2 : 1),
  encode: (text) => text,
  text: (text, start, end) => text.slice(start, end),
  [FastLimit]: 0xd800
} as Encoding<string>

const decodeUtf8 = (bytes: Uint8Array, index: number, end: number): number => {
  const code = bytes[index] ?? outOfBounds(index)
  if (code < 0x80) return code
  if (code < 0xc2) return Invalid
  if (code < 0xe0) {
    if (index + 1 >= end) return Truncated
    const delta = bytes[index + 1] ?? outOfBounds(index + 1)
    return (delta & 0xc0) === 0x80 ? ((code & 0x1f) << 6) | (delta & 0x3f) : Invalid
  }
  if (code < 0xf0) {
    if (index + 1 >= end) return Truncated
    const delta = bytes[index + 1] ?? outOfBounds(index + 1)
    // Reject overlong encodings (E0 80..9F) and surrogates (ED A0..BF)
    if (
      code === 0xe0
        ? delta < 0xa0 || delta > 0xbf
        : code === 0xed
          ? delta < 0x80 || delta > 0x9f
          : (delta & 0xc0) !== 0x80
    )
      return Invalid
    if (index + 2 >= end) return Truncated
    const byte = bytes[index + 2] ?? outOfBounds(index + 2)
    return (byte & 0xc0) === 0x80 ? ((code & 0x0f) << 12) | ((delta & 0x3f) << 6) | (byte & 0x3f) : Invalid
  }
  if (code < 0xf5) {
    if (index + 1 >= end) return Truncated
    const delta = bytes[index + 1] ?? outOfBounds(index + 1)
    // Reject overlong encodings (F0 80..8F) and code points above U+10FFFF (F4 90..BF)
    if (
      code === 0xf0
        ? delta < 0x90 || delta > 0xbf
        : code === 0xf4
          ? delta < 0x80 || delta > 0x8f
          : (delta & 0xc0) !== 0x80
    )
      return Invalid
    if (index + 2 >= end) return Truncated
    const firstByte = bytes[index + 2] ?? outOfBounds(index + 2)
    if ((firstByte & 0xc0) !== 0x80) return Invalid
    if (index + 3 >= end) return Truncated
    const secondByte = bytes[index + 3] ?? outOfBounds(index + 3)
    return (secondByte & 0xc0) === 0x80
      ? ((code & 0x07) << 18) | ((delta & 0x3f) << 12) | ((firstByte & 0x3f) << 6) | (secondByte & 0x3f)
      : Invalid
  }
  return Invalid
}

const fromCharCode = globalThis.String.fromCharCode

/** How many of the (up to eight) bytes from `i` are ASCII; at least one, as `b[i]` is. */
const asciiPrefix = (bytes: Uint8Array, index: number, end: number): number => {
  const difference = end - index < 8 ? end - index : 8
  let position = 1
  while (position < difference && (bytes[index + position] ?? outOfBounds(index + position)) < 0x80) position++
  return position
}

/** The `count` (1 to 8) ASCII bytes from `index`, as a string. */
const asciiText = (bytes: Uint8Array, index: number, count: number): string => {
  if (count === 8)
    return fromCharCode(
      bytes[index] ?? outOfBounds(index),
      bytes[index + 1] ?? outOfBounds(index + 1),
      bytes[index + 2] ?? outOfBounds(index + 2),
      bytes[index + 3] ?? outOfBounds(index + 3),
      bytes[index + 4] ?? outOfBounds(index + 4),
      bytes[index + 5] ?? outOfBounds(index + 5),
      bytes[index + 6] ?? outOfBounds(index + 6),
      bytes[index + 7] ?? outOfBounds(index + 7)
    )
  if (count === 1)
    return asciiChars[bytes[index] ?? outOfBounds(index)] ?? outOfBounds(bytes[index] ?? outOfBounds(index))
  if (count === 2) return fromCharCode(bytes[index] ?? outOfBounds(index), bytes[index + 1] ?? outOfBounds(index + 1))
  if (count === 3)
    return fromCharCode(
      bytes[index] ?? outOfBounds(index),
      bytes[index + 1] ?? outOfBounds(index + 1),
      bytes[index + 2] ?? outOfBounds(index + 2)
    )
  if (count === 4)
    return fromCharCode(
      bytes[index] ?? outOfBounds(index),
      bytes[index + 1] ?? outOfBounds(index + 1),
      bytes[index + 2] ?? outOfBounds(index + 2),
      bytes[index + 3] ?? outOfBounds(index + 3)
    )
  if (count === 5)
    return fromCharCode(
      bytes[index] ?? outOfBounds(index),
      bytes[index + 1] ?? outOfBounds(index + 1),
      bytes[index + 2] ?? outOfBounds(index + 2),
      bytes[index + 3] ?? outOfBounds(index + 3),
      bytes[index + 4] ?? outOfBounds(index + 4)
    )
  if (count === 6)
    return fromCharCode(
      bytes[index] ?? outOfBounds(index),
      bytes[index + 1] ?? outOfBounds(index + 1),
      bytes[index + 2] ?? outOfBounds(index + 2),
      bytes[index + 3] ?? outOfBounds(index + 3),
      bytes[index + 4] ?? outOfBounds(index + 4),
      bytes[index + 5] ?? outOfBounds(index + 5)
    )
  return fromCharCode(
    bytes[index] ?? outOfBounds(index),
    bytes[index + 1] ?? outOfBounds(index + 1),
    bytes[index + 2] ?? outOfBounds(index + 2),
    bytes[index + 3] ?? outOfBounds(index + 3),
    bytes[index + 4] ?? outOfBounds(index + 4),
    bytes[index + 5] ?? outOfBounds(index + 5),
    bytes[index + 6] ?? outOfBounds(index + 6)
  )
}

/** The longest UTF-16 range, in bytes, built by hand rather than by a `TextDecoder` call. */
const ShortUtf16 = 48

/**
 * The longest UTF-8 range built by hand: built eight ASCII bytes at a
 * time, shorter ones are faster than a `TextDecoder` call, which costs
 * about 120 ns whatever the length. Raising it past about 50 would also
 * keep typical strings from {@link utf8Text}'s ASCII runs.
 */
export const ShortText = 40

const utf8Decoder = /*#__PURE__*/ new TextDecoder("utf-8", { ignoreBOM: true })

/**
 * Decodes `b[start, end)`. Some platforms' `TextDecoder` rejects views of a
 * `SharedArrayBuffer`, so those are copied first.
 */
const decodeRange = (decoder: TextDecoder, bytes: Uint8Array, start: number, end: number): string => {
  const view = bytes.subarray(start, end)
  return decoder.decode(bytes.buffer instanceof ArrayBuffer ? view : view.slice())
}
const utf8Encoder = /*#__PURE__*/ new TextEncoder()

/** A run of ASCII bytes, `[start, end)` of a state's input, and its text. */
export interface AsciiRun {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** How far past a string {@link utf8Text} looks for the end of its ASCII run. */
const RunWindow = 16384

/**
 * Decodes `[start, end)` of a state's UTF-8 input, as `utf8.text` does.
 * Each `TextDecoder` call has a fixed cost of about 120 ns, more than
 * slicing a string, so a long string inside a run of ASCII bytes (where a
 * byte offset is a character offset) is sliced from the text of the whole
 * run, decoded once and kept on the state; short strings, and those the run
 * doesn't cover, are decoded as `utf8.text` decodes them.
 */
export const utf8Text = (state: State<any>, start: number, end: number): string => {
  // SAFETY: called only by `Text.utf8` parsers, whose input is bytes
  const input = state.input as Uint8Array
  // `textIn` and the JIT check this themselves before calling
  if (end - start <= ShortText) return utf8.text(input, start, end)
  const run = state.asciiRun
  if (run !== undefined && start >= run.start && end <= run.end)
    return run.text.slice(start - run.start, end - run.start)
  let currentStart = start
  const limit = Math.min(state.end, end + RunWindow)
  while (currentStart < limit && (input[currentStart] ?? outOfBounds(currentStart)) < 0x80) currentStart++
  // Only worth it when the run holds more than this string
  if (currentStart < end || currentStart - start < 4 * (end - start)) return decodeRange(utf8Decoder, input, start, end)
  const text = decodeRange(utf8Decoder, input, start, currentStart)
  state.asciiRun = { start, end: currentStart, text }
  return text.slice(0, end - start)
}

/** Decodes `[start, end)` of a state's input in `enc`, through {@link utf8Text} for UTF-8. */
export const textIn = (enc: Encoding<any>, state: State<any>, start: number, end: number): string =>
  enc === utf8 && end - start > ShortText ? utf8Text(state, start, end) : enc.text(state.input, start, end)

/** UTF-8 bytes. */
// SAFETY: an `Encoding` with the internal `FastLimit` key, which its type doesn't declare
export const utf8: Encoding<Uint8Array> = {
  name: "UTF-8",
  unit: 1,
  asciiCompatible: true,
  decode: decodeUtf8,
  width: (cp) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4),
  encode: (text) => utf8Encoder.encode(text),
  text: (bytes, start, end) => {
    if (end - start > ShortText) return decodeRange(utf8Decoder, bytes, start, end)
    let out = ""
    for (let index = start; index < end;) {
      const code = bytes[index] ?? outOfBounds(index)
      if (code < 0x80) {
        // Up to eight ASCII bytes in one call: a string a character at a
        // time costs about 8 ns a character, eight in one call about 20 ns
        const count = asciiPrefix(bytes, index, end)
        out += asciiText(bytes, index, count)
        index += count
      } else {
        const cp = decodeUtf8(bytes, index, end)
        out += cp < 0x10000 ? globalThis.String.fromCharCode(cp) : globalThis.String.fromCodePoint(cp)
        index += cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
      }
    }
    return out
  },
  // Every built-in encoding has the same keys in the same order, so code
  // reading them sees one object shape
  [FastLimit]: 0x80
} as Encoding<Uint8Array>

const makeUtf16 = (littleEndian: boolean): Encoding<Uint8Array> => {
  const lo = littleEndian ? 0 : 1
  const hi = 1 - lo
  let decoder: TextDecoder | undefined
  // SAFETY: an `Encoding` with the internal `FastLimit` key, which its type doesn't declare
  return {
    name: littleEndian ? "UTF-16LE" : "UTF-16BE",
    unit: 2,
    asciiCompatible: false,
    decode: (bytes, index, end) => {
      if (index + 1 >= end) return Truncated
      const firstCombined =
        (bytes[index + lo] ?? outOfBounds(index + lo)) | ((bytes[index + hi] ?? outOfBounds(index + hi)) << 8)
      if ((firstCombined & 0xf800) !== 0xd800) return firstCombined
      if (firstCombined > 0xdbff) return Invalid
      if (index + 3 >= end) return Truncated
      const secondCombined =
        (bytes[index + 2 + lo] ?? outOfBounds(index + 2 + lo)) |
        ((bytes[index + 2 + hi] ?? outOfBounds(index + 2 + hi)) << 8)
      return (secondCombined & 0xfc00) === 0xdc00
        ? ((firstCombined - 0xd800) << 10) + (secondCombined - 0xdc00) + 0x10000
        : Invalid
    },
    width: (cp) => (cp > 0xffff ? 4 : 2),
    encode: (text) => {
      const out = new Uint8Array(text.length * 2)
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index)
        out[2 * index + lo] = code & 0xff
        out[2 * index + hi] = code >> 8
      }
      return out
    },
    text: (bytes, start, end) => {
      if (end - start <= ShortUtf16) {
        // The range is well formed, so surrogate pairs can be copied unit by unit
        let out = ""
        for (let index = start; index < end; index += 2)
          out += globalThis.String.fromCharCode(
            (bytes[index + lo] ?? outOfBounds(index + lo)) | ((bytes[index + hi] ?? outOfBounds(index + hi)) << 8)
          )
        return out
      }
      decoder ??= new TextDecoder(littleEndian ? "utf-16le" : "utf-16be", { ignoreBOM: true })
      return decodeRange(decoder, bytes, start, end)
    },
    [FastLimit]: 0
  } as Encoding<Uint8Array>
}

/** UTF-16 bytes, little endian. */
export const utf16le: Encoding<Uint8Array> = /*#__PURE__*/ makeUtf16(true)

/** UTF-16 bytes, big endian. */
export const utf16be: Encoding<Uint8Array> = /*#__PURE__*/ makeUtf16(false)

/** ISO-8859-1: every byte is the code point of the same value. */
// SAFETY: an `Encoding` with the internal `FastLimit` key, which its type doesn't declare
export const latin1: Encoding<Uint8Array> = {
  name: "ISO-8859-1",
  unit: 1,
  asciiCompatible: true,
  decode: (bytes, index) => bytes[index] ?? outOfBounds(index),
  width: () => 1,
  encode: (text) => {
    const out = new Uint8Array(text.length)
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index)
      if (code > 0xff) throw new RangeError(`${JSON.stringify(text[index])} can't be encoded as ISO-8859-1`)
      out[index] = code
    }
    return out
  },
  text: (bytes, start, end) => {
    let out = ""
    for (let index = start; index < end; index += 8192) {
      // SAFETY: `apply` takes any array-like argument list, so each byte of the view is passed as a char code
      out += (globalThis.String.fromCharCode as FromCharCodes).apply(
        null,
        bytes.subarray(index, Math.min(end, index + 8192))
      )
    }
    return out
  },
  [FastLimit]: 0x100
} as Encoding<Uint8Array>

// -----------------------------------------------------------------------------
// Reading code points from a State
// -----------------------------------------------------------------------------

/** The width of the code point returned by the latest {@link next}. */
export let width = 0

/**
 * Decodes the code point at the cursor without consuming it. Returns the
 * code point (setting {@link width}), {@link End}, {@link Invalid}, or
 * {@link Truncated} (only for partial input; on complete input a truncated
 * sequence is {@link Invalid}).
 */
export const next = (enc: Encoding<any>, state: State<any>, pos: number = state.pos): number => {
  const end = state.end
  if (pos >= end) return End
  const cp = enc.decode(state.input, pos, end)
  if (cp >= 0) {
    width = enc.width(cp)
    return cp
  }
  return cp === Truncated && !state.partial ? Invalid : cp
}

/**
 * Fails a parser that expected a code point but found `cp` (one of the
 * negative results of {@link next}, or a code point that did not match).
 */
export const failAt = (
  state: State<any>,
  cp: number,
  kind: Parameters<State["backtrack"]>[0],
  expected: ReadonlyArray<string>,
  offset: number = state.pos
): Fail => {
  if (cp === End) return state.eoi(kind, expected, 1)
  if (cp === Truncated) return state.incomplete(1, expected)
  return state.backtrack(kind, expected, offset)
}

// Results of `scan`, kept in module variables to avoid allocating
/** Offset reached by the latest {@link scan}. */
export let scanOffset = 0
/** Number of code points matched by the latest {@link scan}. */
export let scanCount = 0
/**
 * Why the latest {@link scan} stopped: 0 = a non-matching code point or the
 * maximum count, or one of {@link End}, {@link Invalid}, {@link Truncated}.
 */
export let scanStop = 0

/**
 * Scans code points from `pos` while `test(cp) !== negate`, up to `max`
 * code points. `fast` is `fastLimit(enc)`, which callers can precompute.
 */
export const scan = (
  enc: Encoding<any>,
  state: State<any>,
  test: (cp: number) => boolean,
  negate: boolean,
  max: number,
  pos: number = state.pos,
  fast: number = fastLimit(enc)
): void => {
  const end = state.end
  const decode = enc.decode
  let currentPos = pos
  let count = 0
  let stop = 0
  if (state.inputKind === 0) {
    // SAFETY: `inputKind` 0 is set only for a string input
    const input = state.input as string
    while (count < max) {
      if (currentPos >= end) {
        stop = End
        break
      }
      const code = input.charCodeAt(currentPos)
      if (code < fast) {
        if (test(code) === negate) break
        currentPos++
      } else {
        const cp = decode(input, currentPos, end)
        if (cp < 0) {
          stop = cp === Truncated && state.partial ? Truncated : Invalid
          break
        }
        if (test(cp) === negate) break
        currentPos += enc.width(cp)
      }
      count++
    }
  } else {
    // SAFETY: an encoding's input is a string or a `Uint8Array`, and `inputKind` is not 0, so a `Uint8Array`
    const input = state.input as Uint8Array
    while (count < max) {
      if (currentPos >= end) {
        stop = End
        break
      }
      const code = input[currentPos] ?? outOfBounds(currentPos)
      if (code < fast) {
        if (test(code) === negate) break
        currentPos++
      } else {
        const cp = decode(input, currentPos, end)
        if (cp < 0) {
          stop = cp === Truncated && state.partial ? Truncated : Invalid
          break
        }
        if (test(cp) === negate) break
        currentPos += enc.width(cp)
      }
      count++
    }
  }
  scanOffset = currentPos
  scanCount = count
  scanStop = stop
}

const always = () => true

/**
 * Checks that `[start, end)` is well formed, counting its code points.
 * Returns the count, or `-1 - offset` of the first malformed sequence.
 */
export const validate = (enc: Encoding<any>, state: State<any>, start: number, end: number): number => {
  const savedEnd = state.end
  const savedPartial = state.partial
  state.end = end
  state.partial = false
  scan(enc, state, always, false, Infinity, start)
  state.end = savedEnd
  state.partial = savedPartial
  return scanStop === Invalid ? -1 - scanOffset : scanCount
}

// -----------------------------------------------------------------------------
// Case folding
// -----------------------------------------------------------------------------

const foldCache = /*#__PURE__*/ new Map<number, number>()

const single = (text: string): number => {
  const cp = firstCodePoint(text)
  return text.length === (cp > 0xffff ? 2 : 1) ? cp : -1
}

/**
 * Simple case folding of a code point: the lowercase of its uppercase, when
 * both map to a single code point (so `"K"` (Kelvin) and `"ſ"` fold to `"k"`
 * and `"s"`), otherwise the code point itself.
 */
export const fold = (cp: number): number => {
  if (cp < 128) return cp >= 65 && cp <= 90 ? cp + 32 : cp
  let value = foldCache.get(cp)
  if (value === undefined) {
    const codePoint = globalThis.String.fromCodePoint(cp)
    const upper = codePoint.toUpperCase()
    const viaUpper = single(upper) >= 0 ? single(upper.toLowerCase()) : -1
    value = viaUpper >= 0 ? viaUpper : single(codePoint.toLowerCase())
    if (value < 0) value = cp
    foldCache.set(cp, value)
  }
  return value
}

// -----------------------------------------------------------------------------
// Error rendering
// -----------------------------------------------------------------------------

/**
 * Walks the code points of `[start, end)` leniently: malformed sequences
 * are reported as `-1` and skipped one code unit at a time.
 */
export const walk = (
  enc: Encoding<any>,
  input: string | Uint8Array,
  start: number,
  end: number,
  transform: (cp: number, offset: number, width: number) => boolean | void
): void => {
  let currentStart = start
  while (currentStart < end) {
    let cp = enc.decode(input, currentStart, end)
    let weight: number
    if (cp >= 0) {
      weight = enc.width(cp)
    } else {
      cp = -1
      weight = Math.min(enc.unit, end - currentStart)
    }
    if (transform(cp, currentStart, weight) === false) return
    currentStart += weight
  }
}

/** Decodes `[start, end)`, replacing malformed sequences with U+FFFD. */
export const lenientText = (enc: Encoding<any>, input: string | Uint8Array, start: number, end: number): string => {
  let out = ""
  walk(enc, input, start, end, (cp) => {
    out += cp < 0 ? "�" : charOf(cp)
  })
  return out
}

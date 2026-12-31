/**
 * Bit-level parsing (winnow's `binary::bits`, nom's `bits` module).
 *
 * Bit parsers run inside {@link bits}, which switches a byte parser into
 * bit mode. Bits are read most-significant first. When `bits` finishes, any
 * remaining bits of a partly consumed byte are skipped.
 *
 * Inside `bits`, offsets count bits, so the general combinators (`alt`,
 * `repeat`, `opt`, ...) backtrack at bit granularity.
 *
 * @example
 * ```ts
 * import { Binary, Bits, Parser } from "@thomasfosterau/effect-parse"
 *
 * // An IPv4 header starts with a 4-bit version and a 4-bit header length
 * const versionAndLength = Bits.bits(Parser.seq(Bits.take(4), Bits.take(4)))
 *
 * Parser.parse(versionAndLength, new Uint8Array([0x45])) // Result.succeed([4, 5])
 * ```
 *
 * @since 0.1.0
 */
import type { State } from "./Input.js"
import { Fail, Failure } from "./Input.js"
import type { Parser } from "./Parser.js"
import { make } from "./Parser.js"
import { checkCount } from "./internal/node.js"

import { byteAt } from "./internal/array.js"
declare const BitInputBrand: unique symbol

/**
 * The input type of bit-level parsers. A `Parser<A, E, R, BitInput>` can
 * only be run inside {@link bits}.
 *
 * @since 0.1.0
 * @category models
 */
export interface BitInput extends ReadonlyArray<never> {
  readonly [BitInputBrand]: true
}

const scale = (failure: Failure, factor: number): Failure =>
  new Failure(
    factor < 1 ? Math.floor(failure.offset * factor) : failure.offset * factor,
    failure.kind,
    failure.expected,
    failure.context,
    failure.hasCause,
    failure.cause,
    failure.message,
    factor < 1 ? Math.ceil(failure.needed * factor) : failure.needed * factor,
    failure.contextFrames.map(({ label, start }) => ({ label, start: Math.floor(start * factor) }))
  )

/**
 * Runs `step` with offsets measured in different units (bits vs bytes),
 * converting failure offsets back to the outer units afterwards.
 */
const inUnits = <A>(state: State<any>, factor: number, step: (state: State<any>) => A | Fail): A | Fail => {
  const end = state.end
  const deepest = state.deepest
  state.deepest = undefined
  state.pos = factor > 1 ? state.pos * factor : Math.ceil(state.pos * factor)
  state.end = end * factor
  const stepResult = step(state)
  state.end = end
  const inner = state.deepest
  state.deepest = deepest
  if (stepResult === Fail) {
    state.pos = factor > 1 ? Math.floor(state.pos / factor) : state.pos / factor
    const failure = state.failure
    state.failure = scale(failure, 1 / factor)
    // A committed failure keeps only the failures recorded after the commit
    // (see `Parser.cut`), so none from before these units
    if (state.mode === "Cut") state.deepest = undefined
    if (inner !== undefined) {
      const stateFailure = inner === failure ? state.failure : scale(inner, 1 / factor)
      if (state.deepest === undefined || stateFailure.offset >= state.deepest.offset) state.deepest = stateFailure
    }
    return Fail
  }
  state.pos = factor > 1 ? Math.ceil(state.pos / factor) : state.pos / factor
  if (inner !== undefined) {
    const failure = scale(inner, 1 / factor)
    if (deepest === undefined || failure.offset >= deepest.offset) state.deepest = failure
  }
  return stepResult
}

/**
 * Runs a bit-level parser on byte input (winnow's and nom's `bits`). After
 * success, the input advances to the next byte boundary.
 *
 * @since 0.1.0
 * @category combinators
 */
export const bits = <A, E, R>(self: Parser<A, E, R, BitInput>): Parser<A, E, R, Uint8Array> => {
  const step = self.step
  return make((state) => inUnits(state, 8, step), "bits")
}

/**
 * Runs a byte-level parser from within a bit-level parser (winnow's and
 * nom's `bytes`). The partly consumed byte, if any, is skipped first.
 *
 * @since 0.1.0
 * @category combinators
 */
export const bytes = <A, E, R>(self: Parser<A, E, R, Uint8Array>): Parser<A, E, R, BitInput> => {
  const step = self.step
  return make((state: State<any>) => inUnits(state, 1 / 8, step), "bytes")
}

const readBits = (state: State<any>, count: number): number => {
  // SAFETY: bit-level parsers run inside `bits`, on the `Uint8Array` it was given (`BitInput` only re-indexes it in bits)
  const input = state.input as Uint8Array
  let pos = state.pos
  let value = 0
  let left = count
  // As many bits as the current byte holds at once, not one at a time
  while (left > 0) {
    const avail = 8 - (pos & 7)
    const currentLeft = left < avail ? left : avail
    // Multiplying, not shifting: the value can have up to 53 bits
    value =
      value * (1 << currentLeft) + ((byteAt(input, pos >>> 3) >>> (avail - currentLeft)) & ((1 << currentLeft) - 1))
    pos += currentLeft
    left -= currentLeft
  }
  state.pos = pos
  return value
}

/**
 * Takes `count` bits (at most 53) as an unsigned number (winnow's and nom's
 * bit-level `take`).
 *
 * @throws `RangeError` when the parser is built, if `count` is not a
 * non-negative integer or is more than 53: an argument written in code is a
 * programmer error, not a parse failure.
 *
 * @since 0.1.0
 * @category parsers
 */
export const take = (count: number): Parser<number, never, never, BitInput> => {
  checkCount(count)
  if (count > 53) throw new RangeError("Bits.take: use Bits.takeBig for more than 53 bits")
  const expected = [`${count} bits`]
  return make((state: State<any>) => {
    const avail = state.end - state.pos
    if (avail < count) return state.eoi("Bits", expected, count - avail)
    return readBits(state, count)
  }, "take")
}

/**
 * Takes `count` bits as an unsigned `bigint`.
 *
 * @since 0.1.0
 * @category parsers
 */
export const takeBig = (count: number): Parser<bigint, never, never, BitInput> => {
  checkCount(count)
  const expected = [`${count} bits`]
  return make((state: State<any>) => {
    const avail = state.end - state.pos
    if (avail < count) return state.eoi("Bits", expected, count - avail)
    let value = 0n
    let remaining = count
    while (remaining > 0) {
      const smallest = Math.min(remaining, 32)
      value = (value << BigInt(smallest)) | BigInt(readBits(state, smallest))
      remaining -= smallest
    }
    return value
  }, "takeBig")
}

/**
 * Matches `count` bits equal to `pattern` (winnow's `pattern`, nom's bit
 * `tag`).
 *
 * @throws `RangeError` when the parser is built, if `count` is not a
 * non-negative integer no more than 53, or `pattern` is not a non-negative
 * integer below `2 ** count`.
 *
 * @since 0.1.0
 * @category parsers
 */
export const pattern = (pattern: number, count: number): Parser<number, never, never, BitInput> => {
  checkCount(count)
  if (count > 53) throw new RangeError("Bits.pattern: count must be at most 53 bits")
  checkCount(pattern, "pattern")
  if (pattern >= 2 ** count) throw new RangeError(`Bits.pattern: pattern must be below 2 ** ${count}`)
  const expected = [`bit pattern ${pattern.toString(2).padStart(count, "0")}`]
  return make((state: State<any>) => {
    const start = state.pos
    const avail = state.end - start
    if (avail < count) return state.eoi("Bits", expected, count - avail)
    const value = readBits(state, count)
    if (value !== pattern) {
      state.rewind(start)
      return state.backtrack("Bits", expected)
    }
    return value
  }, "pattern")
}

/**
 * Takes one bit as a boolean (winnow's and nom's `bool`).
 *
 * @since 0.1.0
 * @category parsers
 */
export const bool: Parser<boolean, never, never, BitInput> = /*#__PURE__*/ make((state: State<any>) => {
  if (state.pos >= state.end) return state.eoi("Bits", ["1 bit"], 1)
  return readBits(state, 1) === 1
}, "bool")

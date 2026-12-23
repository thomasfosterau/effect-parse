/**
 * Token sets for compiled parsers: membership tables for small units, the
 * exact test for the rest, and the code point ranges when they are known.
 */
import * as P from "effect/Predicate"
import type { Encoding } from "../../Encoding.js"
import { compile, compileAny, rangesOf } from "../tokens.js"

/** Size of the membership table: every byte, and the Latin-1 code points. */
export const TableSize = 256

export interface CharSet {
  /** Tests a code point (or byte, for `Token` on bytes). */
  readonly test: (code: number) => boolean
  /** `table[c] === 1` iff `test(c)`, for `c < TableSize`. */
  readonly table: Uint8Array
  /** Sorted inclusive ranges of accepted code points, when known. */
  readonly ranges: ReadonlyArray<readonly [number, number]> | undefined
}

/** 1 where a small code is accepted (taking `negate` into account). */
export const acceptTable = (set: CharSet, negate: boolean): Uint8Array => {
  const t = new Uint8Array(TableSize)
  for (let c = 0; c < TableSize; c++) t[c] = (set.table[c] === 1) !== negate ? 1 : 0
  return t
}

const makeSet = (test: (code: number) => boolean, set: unknown): CharSet => {
  // The table calls the test once per small code: token-set predicates are
  // assumed to be pure (see the design notes).
  const table = new Uint8Array(TableSize)
  for (let c = 0; c < TableSize; c++) table[c] = test(c) ? 1 : 0
  return { test, table, ranges: rangesOf(set) }
}

/**
 * The set as a `Token` parser sees it: string predicates receive strings on
 * string input, everything receives numbers on byte input.
 */
export const tokenSet = (set: unknown, kind: 0 | 1): CharSet => {
  const m = compileAny(set)
  return makeSet(kind === 0 ? m.forString.code : m.forCode.code, set)
}

/** The set as a `Text` parser sees it: code points, for any encoding. */
export const textSet = (set: unknown): CharSet => makeSet(compile(set, "string").code, set)

/** Whether some accepted code point is at least `limit` (true when unknown). */
export const reachesAbove = (s: CharSet, limit: number): boolean =>
  s.ranges === undefined || s.ranges.some(([, b]) => b >= limit)

/** The input kind a `Text` encoding reads: 0 for strings, 1 for bytes. */
export const kindOfEncoding = (enc: Encoding<any>): 0 | 1 => {
  let k = kinds.get(enc)
  if (k === undefined) kinds.set(enc, (k = P.isString(enc.encode("")) ? 0 : 1))
  return k
}

const kinds = /*#__PURE__*/ new WeakMap<Encoding<any>, 0 | 1>()

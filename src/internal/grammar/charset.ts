/**
 * The tokens a set accepts, as ranges of code points (or bytes), for
 * descriptions and lints.
 *
 * The range of a predicate written by the user is found by calling it on
 * characters. A `Token` parser doesn't say whether it reads characters, bytes
 * or other tokens, so its predicate is tried on characters and on numbers,
 * and is known only when one of them makes sense of it: both tell nothing
 * when they disagree, and neither does when a predicate takes everything or
 * nothing.
 */
import * as Arr from "effect/Array"
import * as P from "effect/Predicate"
import * as Result from "effect/Result"
import { CodePointPredicate, rangesOf } from "../tokens.js"

/** Sorted, disjoint, inclusive ranges. */
export type Ranges = ReadonlyArray<readonly [number, number]>

export const maxCodePoint = 0x10ffff

/** The ranges outside `ranges`. */
export const complement = (ranges: Ranges): Ranges => {
  const out: Array<readonly [number, number]> = []
  let next = 0
  for (const [from, to] of ranges) {
    if (from > next) out.push([next, from - 1])
    next = to + 1
  }
  if (next <= maxCodePoint) out.push([next, maxCodePoint])
  return out
}

/** Whether every code of `inner` is in `outer`. */
export const includes = (outer: Ranges, inner: Ranges): boolean =>
  inner.every(([from, to]) => outer.some(([a, b]) => a <= from && to <= b))

const add = (ranges: Array<[number, number]>, code: number, to: number = code): void => {
  const last = ranges[ranges.length - 1]
  if (last !== undefined && last[1] === code - 1) last[1] = to
  else ranges.push([code, to])
}

/**
 * The codes a predicate accepts, unless it takes all or none of them. Those
 * past the Basic Multilingual Plane are only sampled: a predicate that tells
 * them apart is unknown.
 */
const sample = (test: (code: number) => unknown): Ranges | undefined => {
  const ranges: Array<[number, number]> = []
  for (let c = 0; c < 0x10000; c++) if (test(c) === true) add(ranges, c)
  const astral = test(0x10000) === true
  for (let c = 0x10000; c <= maxCodePoint; c += 0x101) if ((test(c) === true) !== astral) return undefined
  if (astral) add(ranges, 0x10000, maxCodePoint)
  const isAll = ranges.length === 1 && ranges[0]?.[0] === 0 && ranges[0][1] === maxCodePoint
  return Arr.isArrayEmpty(ranges) || isAll ? undefined : ranges
}

/** {@link sample}, of a predicate that may throw on what it isn't meant for. */
const trySample = (test: (code: number) => unknown): Ranges | undefined =>
  Result.getOrUndefined(Result.try(() => sample(test)))

interface Sampled {
  readonly text: Ranges | undefined
  readonly codes: Ranges | undefined
}

const samples = /*#__PURE__*/ new WeakMap<object, Sampled>()

const sampled = (f: (token: any) => unknown): Sampled => {
  let known = samples.get(f)
  if (known === undefined) {
    known = { text: trySample((c) => f(String.fromCodePoint(c))), codes: trySample(f) }
    samples.set(f, known)
  }
  return known
}

const sameRanges = (a: Ranges, b: Ranges): boolean => includes(a, b) && includes(b, a)

/** The ranges of a predicate, on characters when `isText`, else on whatever it turns out to take. */
const predicateRanges = (f: (token: any) => unknown, isText: boolean): Ranges | undefined => {
  // The package's Unicode predicates: hundreds of ranges, better known by name
  if (CodePointPredicate in f) return rangesOf(f)
  const { codes, text } = sampled(f)
  if (isText || codes === undefined) return text
  return text === undefined || sameRanges(text, codes) ? codes : undefined
}

/** A string of several characters in an array is one token on array input, and a set of characters on the others. */
const isAmbiguous = (u: unknown): boolean => Array.isArray(u) || (P.isString(u) && Array.from(u).length > 1)

/**
 * The ranges a token set accepts, or `undefined` when they aren't known.
 * `isText` tells a `Text` parser's set, which holds characters.
 */
export const setRanges = (set: unknown, isText: boolean): Ranges | undefined => {
  const parts: ReadonlyArray<unknown> = Array.isArray(set) ? set : [set]
  if (Array.isArray(set) && !isText && parts.some(isAmbiguous)) return undefined
  const known: Array<unknown> = []
  for (const part of parts) {
    const ranges = P.isFunction(part)
      ? // SAFETY: a function in a token set is a predicate over one token
        predicateRanges(part as (token: any) => unknown, isText)
      : rangesOf(part)
    if (ranges === undefined) return undefined
    for (const [from, to] of ranges) known.push({ _tag: "TokenRange", from, to })
  }
  // Merges the ranges of the parts
  return rangesOf(known)
}

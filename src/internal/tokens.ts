import * as Array from "effect/Array"
import * as Order from "effect/Order"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import type { Input, State } from "../Input.js"
import { charOf, firstCodePoint } from "./text.js"

import { at as arrayAt, byteAt } from "./array.js"

/** A compiled token set. */
export interface Matcher {
  /** Tests a code point (string input) or a byte (Uint8Array input). */
  readonly code: (code: number) => boolean
  /**
   * `table[c] === 1` iff `code(c)`, for `c < 256`: `undefined` for a set with
   * a predicate of unknown range, which runs once per token as documented,
   * and until enough tokens have been tested to pay for building it.
   */
  table: Uint8Array | undefined
  /** Tokens to test before building {@link table}; 0 when it is built, or can't be. */
  untilTable: number
  /** Tests an element of an array input. */
  readonly token: (token: unknown) => boolean
  /** Human readable description, used in error messages. */
  readonly description: string
}

/** @internal */
export interface TokenRangeLike {
  readonly _tag: "TokenRange"
  readonly from: string | number
  readonly to: string | number
}

const isRange = (input: unknown): input is TokenRangeLike =>
  Predicate.isObjectOrArray(input) && Predicate.isTagged(input, "TokenRange")

const toCode = (input: string | number): number => (Predicate.isNumber(input) ? input : firstCodePoint(input))

/** @internal */
export const describeChar = (text: string): string => JSON.stringify(text)

const describeSet = (input: unknown): string => {
  if (Predicate.isString(input)) {
    const chars = globalThis.Array.from(input)
    return chars.length === 1 ? describeChar(input) : `one of ${JSON.stringify(input)}`
  }
  if (Predicate.isNumber(input)) return `0x${input.toString(16).padStart(2, "0")}`
  if (Predicate.isFunction(input)) return input.name ? input.name : "a matching token"
  if (input instanceof Uint8Array) return `one of ${describeBytes(input)}`
  if (isRange(input)) return `${describeSet(input.from)}..=${describeSet(input.to)}`
  if (globalThis.Array.isArray(input)) return input.map(describeSet).join(" or ")
  return JSON.stringify(input)
}

/** Renders bytes as a Rust-style byte string literal: b"GET\r\n". */
const describeBytes = (bytes: Uint8Array): string => {
  let out = 'b"'
  for (const byte of bytes) {
    if (byte === 0x22) out += '\\"'
    else if (byte === 0x5c) out += "\\\\"
    else if (byte === 0x0a) out += "\\n"
    else if (byte === 0x0d) out += "\\r"
    else if (byte === 0x09) out += "\\t"
    else if (byte >= 0x20 && byte < 0x7f) out += String.fromCharCode(byte)
    else out += `\\x${byte.toString(16).padStart(2, "0")}`
  }
  return out + '"'
}

const compileCode = (input: unknown): ((code: number) => boolean) => {
  if (Predicate.isString(input)) {
    const codes = globalThis.Array.from(input, firstCodePoint)
    if (codes.length === 1) {
      const code = codes[0]
      return (xValue) => xValue === code
    }
    return bitmap(codes)
  }
  if (Predicate.isNumber(input)) return (xValue) => xValue === input
  if (Predicate.isFunction(input)) {
    // SAFETY: a predicate compiled for codes is a byte, code point or `codePoints` predicate (`compile` wraps string predicates first)
    return input as (code: number) => boolean
  }
  if (input instanceof Uint8Array) return bitmap(globalThis.Array.from(input))
  if (isRange(input)) {
    const from = toCode(input.from)
    const to = toCode(input.to)
    return (xValue) => xValue >= from && xValue <= to
  }
  if (globalThis.Array.isArray(input)) {
    const tests = input.map(compileCode)
    if (tests.length === 1) return arrayAt(tests, 0)
    return (xValue) => {
      for (let index = 0; index < tests.length; index++) if (arrayAt(tests, index)(xValue)) return true
      return false
    }
  }
  throw new TypeError(`invalid token set: ${String(input)}`)
}

const bitmap = (codes: ReadonlyArray<number>): ((code: number) => boolean) => {
  const ascii = new Uint8Array(256)
  let other: Set<number> | undefined
  for (const code of codes) {
    if (code < 256) ascii[code] = 1
    else (other ??= new Set()).add(code)
  }
  if (other === undefined) return (xValue) => xValue < 256 && ascii[xValue] === 1
  const set = other
  return (xValue) => (xValue < 256 ? ascii[xValue] === 1 : set.has(xValue))
}

const compileToken = (input: unknown): ((token: unknown) => boolean) => {
  if (Predicate.isFunction(input)) {
    // SAFETY: a predicate in an array input's token set takes the array's elements, the tokens tested here
    return input as (token: unknown) => boolean
  }
  if (globalThis.Array.isArray(input)) {
    const set = new Set(input)
    return (target) => set.has(target)
  }
  return (target) => target === input
}

/**
 * Marks a predicate over characters that also accepts a code point (a
 * number), so string inputs can call it without allocating a string per
 * character.
 */
export const CodePointPredicate: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/CodePointPredicate")

/**
 * The code points accepted by a predicate, as sorted, disjoint, inclusive
 * ranges, when they are known. The compiler turns such predicates into
 * comparisons or tables.
 */
export const PredicateRanges: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/PredicateRanges")

/**
 * Marks `value` as a {@link CodePointPredicate} named `name` (used in error
 * messages), optionally recording the code point ranges it accepts.
 */
export const codePointPredicate = <F extends (c: never) => boolean>(
  name: string,
  value: F,
  ranges?: ReadonlyArray<readonly [number, number]>
): F => {
  Object.defineProperty(value, "name", { value: name })
  // SAFETY: `f` is a function object, which takes new properties; the intersection only names the two markers set here
  const marked = value as F & {
    [CodePointPredicate]?: true
    [PredicateRanges]?: ReadonlyArray<readonly [number, number]>
  }
  marked[CodePointPredicate] = true
  if (ranges !== undefined) marked[PredicateRanges] = ranges
  return value
}

/** The code point ranges of a token set, or `undefined` if it has an unknown predicate. */
export const rangesOf = (set: unknown): Array<[number, number]> | undefined => {
  const out: Array<[number, number]> = []
  const add = (input: unknown): boolean => {
    if (Predicate.isString(input)) {
      for (const character of input) {
        const cp = firstCodePoint(character)
        out.push([cp, cp])
      }
      return true
    }
    if (Predicate.isNumber(input)) {
      out.push([input, input])
      return true
    }
    if (input instanceof Uint8Array) {
      for (const bound of input) out.push([bound, bound])
      return true
    }
    if (isRange(input)) {
      out.push([toCode(input.from), toCode(input.to)])
      return true
    }
    if (Predicate.isFunction(input)) {
      // SAFETY: `codePointPredicate` is the only writer of `PredicateRanges`, and it stores the
      // predicate's sorted inclusive code point ranges there (or nothing)
      const result = (input as { readonly [PredicateRanges]?: ReadonlyArray<readonly [number, number]> | undefined })[
        PredicateRanges
      ]
      if (result === undefined) return false
      for (const [first, second] of result) out.push([first, second])
      return true
    }
    if (globalThis.Array.isArray(input)) return input.every(add)
    return false
  }
  if (!add(set)) return undefined
  const merged: Array<[number, number]> = []
  for (const [first, second] of Array.sort(
    out,
    Order.mapInput(Order.Number, (range: readonly [number, number]) => range[0])
  )) {
    if (second < first) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && first <= last[1] + 1) last[1] = Math.max(last[1], second)
    else merged.push([first, second])
  }
  return merged
}

/**
 * Compiles a token set. Predicates for string inputs receive the token as a
 * string, so they are wrapped here; `charOf` avoids `String.fromCodePoint`,
 * which is several times slower, for the Basic Multilingual Plane.
 */
export const compile = (set: unknown, kind: "string" | "code" = "code"): Matcher => {
  const description = describeSet(set)
  let code: (code: number) => boolean
  if (Predicate.isFunction(set) && kind === "string" && !(CodePointPredicate in set)) {
    // SAFETY: an unmarked predicate in a string token set takes each character as a string (`StringTokenSet`)
    const pred = set as (c: string) => boolean
    code = (xValue) => pred(charOf(xValue))
  } else {
    code = compileCodeSafe(set, kind)
  }
  return {
    code,
    table: undefined,
    untilTable: hasKnownCodes(set) ? TableAfter : 0,
    token: compileToken(set),
    description
  }
}

/** How many tokens a set tests one call at a time before {@link tableAfter} builds its table. */
const TableAfter = 256

/** Whether testing a code calls none of the user's predicates. */
const hasKnownCodes = (set: unknown): boolean =>
  Predicate.isFunction(set) ? PredicateRanges in set : globalThis.Array.isArray(set) ? set.every(hasKnownCodes) : true

/** Counts `count` more tokens tested without a table, building it once they make it worthwhile. */
const tableAfter = (matcher: Matcher, count: number): void => {
  matcher.untilTable = Math.max(matcher.untilTable - count, 0)
  if (matcher.untilTable > 0) return
  const table = new Uint8Array(256)
  for (let code = 0; code < 256; code++) table[code] = matcher.code(code) ? 1 : 0
  matcher.table = table
}

const compileCodeSafe = (set: unknown, kind: "string" | "code"): ((code: number) => boolean) => {
  if (globalThis.Array.isArray(set) && kind === "string") {
    // Predicates nested in arrays also take strings
    const tests = set.map((state) => compile(state, kind).code)
    return (xValue) => {
      for (let index = 0; index < tests.length; index++) if (arrayAt(tests, index)(xValue)) return true
      return false
    }
  }
  return Result.getOrElse(
    Result.try(() => compileCode(set)),
    (): ((code: number) => boolean) => () => false
  )
}

/**
 * A matcher that works for every input kind. String predicates receive the
 * token as a string, byte predicates receive numbers.
 */
export interface AnyMatcher {
  readonly forString: Matcher
  readonly forCode: Matcher
  readonly description: string
}

/**
 * A small cache keyed by value, for the parts of a parser that are costly to
 * build and depend only on a string (compiled sets, descriptions). Parsers
 * built inside `Parser.gen` bodies are rebuilt on every run, usually from the
 * same few strings. Dynamic strings could grow it without bound, so it is
 * cleared when full.
 */
const cached = <A>(cache: Map<string, A>, key: string, build: (key: string) => A): A => {
  let value = cache.get(key)
  if (value === undefined) {
    if (cache.size >= 1024) cache.clear()
    value = build(key)
    cache.set(key, value)
  }
  return value
}

const literalDescriptions = /*#__PURE__*/ new Map<string, string>()

/** Describes a literal for error messages: `"abc"`, `b"abc"` or `["a", 1]`. */
export const describeLiteral = (lit: Input): string =>
  Predicate.isString(lit)
    ? cached(literalDescriptions, lit, describeChar)
    : lit instanceof Uint8Array
      ? describeBytes(lit)
      : `[${lit.map((target) => JSON.stringify(target)).join(", ")}]`

const stringMatchers = /*#__PURE__*/ new Map<string, AnyMatcher>()

export const compileAny = (set: unknown): AnyMatcher =>
  // Matchers for strings are pure functions of the string, so they're shared
  Predicate.isString(set) ? cached(stringMatchers, set, compileAnyImpl) : compileAnyImpl(set)

const compileAnyImpl = (set: unknown): AnyMatcher => {
  const forCode = compile(set, "code")
  const needsString = Predicate.isFunction(set) || globalThis.Array.isArray(set)
  return {
    forString: needsString ? compile(set, "string") : forCode,
    forCode,
    description: forCode.description
  }
}

/**
 * Whether the string token at `index` is a high surrogate at the very end of a
 * partial input, i.e. the first half of a code point whose second half has
 * not arrived yet.
 */
export const splitSurrogate = (state: State<Input>, index: number): boolean => {
  if (!state.partial || index !== state.end - 1) return false
  // SAFETY: called only on string input (the `inputKind === 0` paths of `nextIf`, `scan`, `advance` and `Token.any`)
  const code = (state.input as string).charCodeAt(index)
  return code >= 0xd800 && code <= 0xdbff
}

/** Reads the code point at `index` of a string. */
const codePointAt = (text: string, index: number): number => {
  const code = text.charCodeAt(index)
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const delta = text.charCodeAt(index + 1)
    if (delta >= 0xdc00 && delta <= 0xdfff) return ((code - 0xd800) << 10) + (delta - 0xdc00) + 0x10000
  }
  return code
}

/** `m.code(code)`, by table once the matcher has one. */
const accepts = (matcher: Matcher, code: number): boolean => {
  const table = matcher.table
  if (table !== undefined && code < 256) return table[code] === 1
  if (matcher.untilTable > 0) tableAfter(matcher, 1)
  return matcher.code(code)
}

/**
 * Tests the token at the current position. Returns the token (as the input's
 * token type) and advances, or returns `NoMatch`/`End`.
 */
export const NoMatch: unique symbol = /*#__PURE__*/ Symbol("NoMatch")
export const End: unique symbol = /*#__PURE__*/ Symbol("End")

export const nextIf = (state: State<Input>, anyMatcher: AnyMatcher, negate: boolean): unknown => {
  const pos = state.pos
  if (pos >= state.end) return End
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input
      const input = state.input as string
      if (splitSurrogate(state, pos)) return End
      const cp = codePointAt(input, pos)
      if (accepts(anyMatcher.forString, cp) === negate) return NoMatch
      const len = cp > 0xffff ? 2 : 1
      state.pos = pos + len
      return len === 1 ? input[pos] : input.slice(pos, pos + 2)
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const byteAtValue = byteAt(state.input as Uint8Array, pos)
      if (accepts(anyMatcher.forCode, byteAtValue) === negate) return NoMatch
      state.pos = pos + 1
      return byteAtValue
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const inputEntry = (state.input as ReadonlyArray<unknown>)[pos]
      if (anyMatcher.forCode.token(inputEntry) === negate) return NoMatch
      state.pos = pos + 1
      return inputEntry
    }
  }
}

/** How far a {@link scan} got. */
export interface Scanned extends Advanced {
  /** Whether the end of input was hit before `max` tokens. */
  readonly hitEnd: boolean
}

/** The one record {@link scan} fills; see there. */
class ScanResult implements Scanned {
  offset = 0
  count = 0
  hitEnd = false
}

const scanned = /*#__PURE__*/ new ScanResult()

/** Fills {@link scanned} and returns it. */
const scannedAt = (offset: number, count: number, hitEnd: boolean): Scanned => {
  scanned.offset = offset
  scanned.count = count
  scanned.hitEnd = hitEnd
  return scanned
}

/**
 * Scans forward while tokens satisfy the matcher (xor `negate`), up to `max`
 * tokens. Returns the offset reached, the number of tokens matched, and
 * whether the end of input was hit before `max` tokens.
 *
 * The result is one shared record, overwritten by the next scan: read it
 * before running anything else. Allocating one per call cost the
 * interpreter a record per token, since `scan` (shared by every `takeWhile`)
 * is too polymorphic for V8 to inline and remove it.
 */
export const scan = (state: State<Input>, anyMatcher: AnyMatcher, negate: boolean, max: number): Scanned => {
  switch (state.inputKind) {
    case 0:
      return scanString(state, anyMatcher.forString, negate, max)
    case 1:
      return scanBytes(state, anyMatcher.forCode, negate, max)
    default:
      return scanArray(state, anyMatcher.forCode, negate, max)
  }
}

/** Where a run of Latin-1 characters that `table` accepts (or, with `negate`, doesn't) stops within `[from, to)`. */
const stringRun = (text: string, from: number, to: number, table: Uint8Array, negate: boolean): number => {
  const accepted = negate ? 0 : 1
  let currentFrom = from
  while (currentFrom < to) {
    const code = text.charCodeAt(currentFrom)
    if (code > 255 || table[code] !== accepted) break
    currentFrom++
  }
  return currentFrom
}

/** {@link stringRun}, over bytes. */
const byteRun = (bytes: Uint8Array, from: number, to: number, table: Uint8Array, negate: boolean): number => {
  const accepted = negate ? 0 : 1
  let currentFrom = from
  while (currentFrom < to && table[byteAt(bytes, currentFrom)] === accepted) currentFrom++
  return currentFrom
}

const scanString = (state: State<Input>, matcher: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 0, which is set only for a string input
  const input = state.input as string
  const { code: test, table } = matcher
  const end = state.end
  let pos = state.pos
  let count = 0
  if (table !== undefined) {
    pos = stringRun(input, pos, Math.min(end, pos + max), table, negate)
    count = pos - state.pos
    if (count < max && pos < end && input.charCodeAt(pos) < 256) return scannedAt(pos, count, false)
  }
  while (count < max) {
    if (pos >= end) return scannedAt(pos, count, true)
    const code = input.charCodeAt(pos)
    if (code < 0xd800 || code > 0xdbff) {
      if (test(code) === negate) break
      pos++
    } else {
      if (splitSurrogate(state, pos)) return scannedAt(pos, count, true)
      const cp = codePointAt(input, pos)
      if (test(cp) === negate) break
      pos += cp > 0xffff ? 2 : 1
    }
    count++
  }
  if (matcher.untilTable > 0) tableAfter(matcher, count)
  return scannedAt(pos, count, false)
}

const scanBytes = (state: State<Input>, matcher: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 1, which is set only for a `Uint8Array` input
  const bytes = state.input as Uint8Array
  const { code: test, table } = matcher
  const start = state.pos
  const to = Math.min(state.end, start + max)
  let currentStart = start
  if (table !== undefined) currentStart = byteRun(bytes, start, to, table, negate)
  else {
    while (currentStart < to && test(byteAt(bytes, currentStart)) !== negate) currentStart++
    if (matcher.untilTable > 0) tableAfter(matcher, currentStart - start)
  }
  return scannedAt(currentStart, currentStart - start, currentStart >= state.end && currentStart - start < max)
}

const scanArray = (state: State<Input>, matcher: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 2, set for every input that is neither a string nor a `Uint8Array`, an array
  const tokens = state.input as ReadonlyArray<unknown>
  const test = matcher.token
  const start = state.pos
  const to = Math.min(state.end, start + max)
  let currentStart = start
  while (currentStart < to && test(tokens[currentStart]) !== negate) currentStart++
  return scannedAt(currentStart, currentStart - start, currentStart >= state.end && currentStart - start < max)
}

/** The offset reached and the number of tokens passed. */
export interface Advanced {
  readonly offset: number
  readonly count: number
}

/** Advances `total` tokens from `start`, returning the offset reached and the count. */
export const advance = (state: State<Input>, start: number, total: number): Advanced => {
  if (state.inputKind !== 0) {
    const offset = Math.min(state.end, start + total)
    return { offset, count: offset - start }
  }
  // SAFETY: the other input kinds returned above, and `inputKind` 0 is set only for a string input
  const input = state.input as string
  let currentStart = start
  let count = 0
  while (count < total && currentStart < state.end) {
    if (splitSurrogate(state, currentStart)) break
    const code = input.charCodeAt(currentStart)
    currentStart +=
      code >= 0xd800 &&
      code <= 0xdbff &&
      currentStart + 1 < input.length &&
      (input.charCodeAt(currentStart + 1) & 0xfc00) === 0xdc00
        ? 2
        : 1
    count++
  }
  return { offset: currentStart, count }
}

/** Counts tokens between two offsets. */
export const countTokens = (state: State<Input>, start: number, end: number): number => {
  if (state.inputKind !== 0) return end - start
  // SAFETY: the other input kinds returned above, and `inputKind` 0 is set only for a string input
  const input = state.input as string
  let count = 0
  for (let index = start; index < end; index++) {
    const code = input.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < end && (input.charCodeAt(index + 1) & 0xfc00) === 0xdc00)
      index++
    count++
  }
  return count
}

/**
 * The first index at or after `from` of any of `needles` within
 * `[from, state.end)`, or -1. The state remembers, under `needles`, where
 * each one next occurs (`[from, at, end]` at `3 * i`), so successive
 * searches forwards over one input search each needle once per occurrence
 * rather than once per call (as `nextStop` does for `takeTill`).
 *
 * A remembered answer is used only where it still holds: an occurrence, when
 * the search starts between where it was searched from and where it was
 * found, and it still fits before the end; "not found", when the search
 * starts no earlier and the end is no further than the end that search ran
 * to (a parser may narrow `state.end` for a while, and `reset` widens it
 * again, so a miss within a narrower end says nothing about a wider one).
 */
export const indexOfAny = (state: State<Input>, needles: ReadonlyArray<Input>, from: number): number => {
  const searches = (state.searches ??= new Map())
  let memo = searches.get(needles)
  if (memo === undefined) {
    memo = needles.flatMap(() => [-1, -1, -1])
    searches.set(needles, memo)
  }
  let best = -1
  for (let index = 0; index < needles.length; index++) {
    const known = memo[3 * index] ?? -1
    let at = memo[3 * index + 1] ?? -1
    const searchedTo = memo[3 * index + 2] ?? -1
    const needle = needles[index] ?? ""
    const stale =
      known < 0 || from < known || (at >= 0 ? at < from || at > state.end - needle.length : state.end > searchedTo)
    if (stale) {
      at = indexOf(state, needle, from)
      memo[3 * index] = from
      memo[3 * index + 1] = at
      memo[3 * index + 2] = state.end
    }
    if (at >= 0 && (best < 0 || at < best)) best = at
  }
  return best
}

/** Finds `needle` within `[from, state.end)`; returns -1 if absent. */
export const indexOf = (state: State<Input>, needle: Input, from: number): number => {
  // The whole needle must lie before `state.end`, which may narrow the input
  const last = state.end - needle.length
  if (from > last) return -1
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input, and the callers' types give the needle the input's kind
      const found = (state.input as string).indexOf(needle as string, from)
      return found <= last ? found : -1
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const hay = state.input as Uint8Array
      // SAFETY: the callers' types give the needle the input's kind (`Text` encodes it for byte input)
      const currentNeedle = needle as Uint8Array
      if (currentNeedle.byteLength === 0) return from
      const first = byteAt(currentNeedle, 0)
      let found = hay.indexOf(first, from)
      while (found !== -1 && found <= last) {
        let innerIndex = 1
        while (innerIndex < currentNeedle.length && hay[found + innerIndex] === currentNeedle[innerIndex]) innerIndex++
        if (innerIndex === currentNeedle.length) return found
        found = hay.indexOf(first, found + 1)
      }
      return -1
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const hay = state.input as ReadonlyArray<unknown>
      // SAFETY: the callers' types give the needle the input's kind, an array of the same element type
      const currentNeedle = needle as ReadonlyArray<unknown>
      outer: for (let index = from; index <= last; index++) {
        for (let innerIndex = 0; innerIndex < currentNeedle.length; innerIndex++)
          if (hay[index + innerIndex] !== currentNeedle[innerIndex]) continue outer
        return index
      }
      return -1
    }
  }
}

/**
 * Compares the input at the current position with a literal. Returns the
 * number of matching units if the literal matches completely (its length),
 * -1 on mismatch, or -2 when the input ends while matching a prefix.
 */
export const matchLiteral = (state: State<Input>, lit: Input, caseless: boolean): number => {
  const result = match(state, lit, caseless)
  // A failed match may have read up to its length past where it fails (see `Syntax`)
  if (result < 0 && state.syntax !== undefined)
    state.syntax.read(state.pos + Math.min(lit.length, state.end - state.pos))
  return result
}

const match = (state: State<Input>, lit: Input, caseless: boolean): number => {
  const pos = state.pos
  const len = lit.length
  const avail = state.end - pos
  const smallest = Math.min(len, avail)
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input
      const input = state.input as string
      // SAFETY: the callers' types give the literal the input's kind (`Token.literal` encodes a string literal for byte input)
      const currentLit = lit as string
      if (!caseless) {
        if (avail >= len) return input.startsWith(currentLit, pos) ? len : -1
        return currentLit.startsWith(input.slice(pos)) ? -2 : -1
      }
      for (let index = 0; index < smallest; index++) {
        if (lowerAscii(input.charCodeAt(pos + index)) !== lowerAscii(currentLit.charCodeAt(index))) return -1
      }
      return smallest === len ? len : -2
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const input = state.input as Uint8Array
      // SAFETY: the callers' types give the literal the input's kind (`Token.literal` and `Text` encode string literals for byte input)
      const currentLit = lit as Uint8Array
      for (let index = 0; index < smallest; index++) {
        const xValue = byteAt(input, pos + index)
        const yValue = byteAt(currentLit, index)
        if (caseless ? lowerAscii(xValue) !== lowerAscii(yValue) : xValue !== yValue) return -1
      }
      return smallest === len ? len : -2
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const input = state.input as ReadonlyArray<unknown>
      // SAFETY: the callers' types give the literal the input's kind, an array of the same element type
      const currentLit = lit as ReadonlyArray<unknown>
      for (let index = 0; index < smallest; index++) if (input[pos + index] !== currentLit[index]) return -1
      return smallest === len ? len : -2
    }
  }
}

const lowerAscii = (code: number): number => (code >= 65 && code <= 90 ? code + 32 : code)

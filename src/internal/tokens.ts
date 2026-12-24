import * as Arr from "effect/Array"
import * as Order from "effect/Order"
import * as P from "effect/Predicate"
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

const isRange = (u: unknown): u is TokenRangeLike => P.isObjectOrArray(u) && P.isTagged(u, "TokenRange")

const toCode = (u: string | number): number => (P.isNumber(u) ? u : firstCodePoint(u))

/** @internal */
export const describeChar = (s: string): string => JSON.stringify(s)

const describeSet = (u: unknown): string => {
  if (P.isString(u)) {
    const chars = Array.from(u)
    return chars.length === 1 ? describeChar(u) : `one of ${JSON.stringify(u)}`
  }
  if (P.isNumber(u)) return `0x${u.toString(16).padStart(2, "0")}`
  if (P.isFunction(u)) return u.name ? u.name : "a matching token"
  if (u instanceof Uint8Array) return `one of ${describeBytes(u)}`
  if (isRange(u)) return `${describeSet(u.from)}..=${describeSet(u.to)}`
  if (Array.isArray(u)) return u.map(describeSet).join(" or ")
  return JSON.stringify(u)
}

/** Renders bytes as a Rust-style byte string literal: b"GET\r\n". */
const describeBytes = (bytes: Uint8Array): string => {
  let out = 'b"'
  for (const b of bytes) {
    if (b === 0x22) out += '\\"'
    else if (b === 0x5c) out += "\\\\"
    else if (b === 0x0a) out += "\\n"
    else if (b === 0x0d) out += "\\r"
    else if (b === 0x09) out += "\\t"
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b)
    else out += `\\x${b.toString(16).padStart(2, "0")}`
  }
  return out + '"'
}

const compileCode = (u: unknown): ((code: number) => boolean) => {
  if (P.isString(u)) {
    const codes = Array.from(u, firstCodePoint)
    if (codes.length === 1) {
      const c = codes[0]
      return (x) => x === c
    }
    return bitmap(codes)
  }
  if (P.isNumber(u)) return (x) => x === u
  if (P.isFunction(u)) {
    // SAFETY: a predicate compiled for codes is a byte, code point or `codePoints` predicate (`compile` wraps string predicates first)
    return u as (code: number) => boolean
  }
  if (u instanceof Uint8Array) return bitmap(Array.from(u))
  if (isRange(u)) {
    const from = toCode(u.from)
    const to = toCode(u.to)
    return (x) => x >= from && x <= to
  }
  if (Array.isArray(u)) {
    const tests = u.map(compileCode)
    if (tests.length === 1) return arrayAt(tests, 0)
    return (x) => {
      for (let i = 0; i < tests.length; i++) if (arrayAt(tests, i)(x)) return true
      return false
    }
  }
  throw new TypeError(`invalid token set: ${String(u)}`)
}

const bitmap = (codes: ReadonlyArray<number>): ((code: number) => boolean) => {
  const ascii = new Uint8Array(256)
  let other: Set<number> | undefined
  for (const c of codes) {
    if (c < 256) ascii[c] = 1
    else (other ??= new Set()).add(c)
  }
  if (other === undefined) return (x) => x < 256 && ascii[x] === 1
  const set = other
  return (x) => (x < 256 ? ascii[x] === 1 : set.has(x))
}

const compileToken = (u: unknown): ((token: unknown) => boolean) => {
  if (P.isFunction(u)) {
    // SAFETY: a predicate in an array input's token set takes the array's elements, the tokens tested here
    return u as (token: unknown) => boolean
  }
  if (Array.isArray(u)) {
    const set = new Set(u)
    return (t) => set.has(t)
  }
  return (t) => t === u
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
 * Marks `f` as a {@link CodePointPredicate} named `name` (used in error
 * messages), optionally recording the code point ranges it accepts.
 */
export const codePointPredicate = <F extends (c: never) => boolean>(
  name: string,
  f: F,
  ranges?: ReadonlyArray<readonly [number, number]>
): F => {
  Object.defineProperty(f, "name", { value: name })
  // SAFETY: `f` is a function object, which takes new properties; the intersection only names the two markers set here
  const marked = f as F & {
    [CodePointPredicate]?: true
    [PredicateRanges]?: ReadonlyArray<readonly [number, number]>
  }
  marked[CodePointPredicate] = true
  if (ranges !== undefined) marked[PredicateRanges] = ranges
  return f
}

/** The code point ranges of a token set, or `undefined` if it has an unknown predicate. */
export const rangesOf = (set: unknown): Array<[number, number]> | undefined => {
  const out: Array<[number, number]> = []
  const add = (u: unknown): boolean => {
    if (P.isString(u)) {
      for (const c of u) {
        const cp = firstCodePoint(c)
        out.push([cp, cp])
      }
      return true
    }
    if (P.isNumber(u)) {
      out.push([u, u])
      return true
    }
    if (u instanceof Uint8Array) {
      for (const b of u) out.push([b, b])
      return true
    }
    if (isRange(u)) {
      out.push([toCode(u.from), toCode(u.to)])
      return true
    }
    if (P.isFunction(u)) {
      // SAFETY: `codePointPredicate` is the only writer of `PredicateRanges`, and it stores the
      // predicate's sorted inclusive code point ranges there (or nothing)
      const r = (u as { readonly [PredicateRanges]?: ReadonlyArray<readonly [number, number]> | undefined })[
        PredicateRanges
      ]
      if (r === undefined) return false
      for (const [a, b] of r) out.push([a, b])
      return true
    }
    if (Array.isArray(u)) return u.every(add)
    return false
  }
  if (!add(set)) return undefined
  const merged: Array<[number, number]> = []
  for (const [a, b] of Arr.sort(
    out,
    Order.mapInput(Order.Number, (range: readonly [number, number]) => range[0])
  )) {
    if (b < a) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else merged.push([a, b])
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
  if (P.isFunction(set) && kind === "string" && !(CodePointPredicate in set)) {
    // SAFETY: an unmarked predicate in a string token set takes each character as a string (`StringTokenSet`)
    const pred = set as (c: string) => boolean
    code = (x) => pred(charOf(x))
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
  P.isFunction(set) ? PredicateRanges in set : Array.isArray(set) ? set.every(hasKnownCodes) : true

/** Counts `count` more tokens tested without a table, building it once they make it worthwhile. */
const tableAfter = (m: Matcher, count: number): void => {
  m.untilTable = Math.max(m.untilTable - count, 0)
  if (m.untilTable > 0) return
  const table = new Uint8Array(256)
  for (let c = 0; c < 256; c++) table[c] = m.code(c) ? 1 : 0
  m.table = table
}

const compileCodeSafe = (set: unknown, kind: "string" | "code"): ((code: number) => boolean) => {
  if (Array.isArray(set) && kind === "string") {
    // Predicates nested in arrays also take strings
    const tests = set.map((s) => compile(s, kind).code)
    return (x) => {
      for (let i = 0; i < tests.length; i++) if (arrayAt(tests, i)(x)) return true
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
  let a = cache.get(key)
  if (a === undefined) {
    if (cache.size >= 1024) cache.clear()
    a = build(key)
    cache.set(key, a)
  }
  return a
}

const literalDescriptions = /*#__PURE__*/ new Map<string, string>()

/** Describes a literal for error messages: `"abc"`, `b"abc"` or `["a", 1]`. */
export const describeLiteral = (lit: Input): string =>
  P.isString(lit)
    ? cached(literalDescriptions, lit, describeChar)
    : lit instanceof Uint8Array
      ? describeBytes(lit)
      : `[${lit.map((t) => JSON.stringify(t)).join(", ")}]`

const stringMatchers = /*#__PURE__*/ new Map<string, AnyMatcher>()

export const compileAny = (set: unknown): AnyMatcher =>
  // Matchers for strings are pure functions of the string, so they're shared
  P.isString(set) ? cached(stringMatchers, set, compileAnyImpl) : compileAnyImpl(set)

const compileAnyImpl = (set: unknown): AnyMatcher => {
  const forCode = compile(set, "code")
  const needsString = P.isFunction(set) || Array.isArray(set)
  return {
    forString: needsString ? compile(set, "string") : forCode,
    forCode,
    description: forCode.description
  }
}

/**
 * Whether the string token at `i` is a high surrogate at the very end of a
 * partial input, i.e. the first half of a code point whose second half has
 * not arrived yet.
 */
export const splitSurrogate = (state: State<Input>, i: number): boolean => {
  if (!state.partial || i !== state.end - 1) return false
  // SAFETY: called only on string input (the `inputKind === 0` paths of `nextIf`, `scan`, `advance` and `Token.any`)
  const c = (state.input as string).charCodeAt(i)
  return c >= 0xd800 && c <= 0xdbff
}

/** Reads the code point at `i` of a string. */
const codePointAt = (s: string, i: number): number => {
  const c = s.charCodeAt(i)
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
    const d = s.charCodeAt(i + 1)
    if (d >= 0xdc00 && d <= 0xdfff) return ((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000
  }
  return c
}

/** `m.code(code)`, by table once the matcher has one. */
const accepts = (m: Matcher, code: number): boolean => {
  const table = m.table
  if (table !== undefined && code < 256) return table[code] === 1
  if (m.untilTable > 0) tableAfter(m, 1)
  return m.code(code)
}

/**
 * Tests the token at the current position. Returns the token (as the input's
 * token type) and advances, or returns `NoMatch`/`End`.
 */
export const NoMatch: unique symbol = /*#__PURE__*/ Symbol("NoMatch")
export const End: unique symbol = /*#__PURE__*/ Symbol("End")

export const nextIf = (state: State<Input>, m: AnyMatcher, negate: boolean): unknown => {
  const pos = state.pos
  if (pos >= state.end) return End
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input
      const s = state.input as string
      if (splitSurrogate(state, pos)) return End
      const cp = codePointAt(s, pos)
      if (accepts(m.forString, cp) === negate) return NoMatch
      const len = cp > 0xffff ? 2 : 1
      state.pos = pos + len
      return len === 1 ? s[pos] : s.slice(pos, pos + 2)
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const b = byteAt(state.input as Uint8Array, pos)
      if (accepts(m.forCode, b) === negate) return NoMatch
      state.pos = pos + 1
      return b
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const t = (state.input as ReadonlyArray<unknown>)[pos]
      if (m.forCode.token(t) === negate) return NoMatch
      state.pos = pos + 1
      return t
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
export const scan = (state: State<Input>, m: AnyMatcher, negate: boolean, max: number): Scanned => {
  switch (state.inputKind) {
    case 0:
      return scanString(state, m.forString, negate, max)
    case 1:
      return scanBytes(state, m.forCode, negate, max)
    default:
      return scanArray(state, m.forCode, negate, max)
  }
}

/** Where a run of Latin-1 characters that `table` accepts (or, with `negate`, doesn't) stops within `[from, to)`. */
const stringRun = (s: string, from: number, to: number, table: Uint8Array, negate: boolean): number => {
  const accepted = negate ? 0 : 1
  let i = from
  while (i < to) {
    const c = s.charCodeAt(i)
    if (c > 255 || table[c] !== accepted) break
    i++
  }
  return i
}

/** {@link stringRun}, over bytes. */
const byteRun = (bytes: Uint8Array, from: number, to: number, table: Uint8Array, negate: boolean): number => {
  const accepted = negate ? 0 : 1
  let i = from
  while (i < to && table[byteAt(bytes, i)] === accepted) i++
  return i
}

const scanString = (state: State<Input>, m: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 0, which is set only for a string input
  const s = state.input as string
  const { code: test, table } = m
  const end = state.end
  let i = state.pos
  let count = 0
  if (table !== undefined) {
    i = stringRun(s, i, Math.min(end, i + max), table, negate)
    count = i - state.pos
    if (count < max && i < end && s.charCodeAt(i) < 256) return scannedAt(i, count, false)
  }
  while (count < max) {
    if (i >= end) return scannedAt(i, count, true)
    const c = s.charCodeAt(i)
    if (c < 0xd800 || c > 0xdbff) {
      if (test(c) === negate) break
      i++
    } else {
      if (splitSurrogate(state, i)) return scannedAt(i, count, true)
      const cp = codePointAt(s, i)
      if (test(cp) === negate) break
      i += cp > 0xffff ? 2 : 1
    }
    count++
  }
  if (m.untilTable > 0) tableAfter(m, count)
  return scannedAt(i, count, false)
}

const scanBytes = (state: State<Input>, m: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 1, which is set only for a `Uint8Array` input
  const bytes = state.input as Uint8Array
  const { code: test, table } = m
  const start = state.pos
  const to = Math.min(state.end, start + max)
  let i = start
  if (table !== undefined) i = byteRun(bytes, start, to, table, negate)
  else {
    while (i < to && test(byteAt(bytes, i)) !== negate) i++
    if (m.untilTable > 0) tableAfter(m, i - start)
  }
  return scannedAt(i, i - start, i >= state.end && i - start < max)
}

const scanArray = (state: State<Input>, m: Matcher, negate: boolean, max: number): Scanned => {
  // SAFETY: called by `scan` for `inputKind` 2, set for every input that is neither a string nor a `Uint8Array`, an array
  const tokens = state.input as ReadonlyArray<unknown>
  const test = m.token
  const start = state.pos
  const to = Math.min(state.end, start + max)
  let i = start
  while (i < to && test(tokens[i]) !== negate) i++
  return scannedAt(i, i - start, i >= state.end && i - start < max)
}

/** The offset reached and the number of tokens passed. */
export interface Advanced {
  readonly offset: number
  readonly count: number
}

/** Advances `n` tokens from `start`, returning the offset reached and the count. */
export const advance = (state: State<Input>, start: number, n: number): Advanced => {
  if (state.inputKind !== 0) {
    const offset = Math.min(state.end, start + n)
    return { offset, count: offset - start }
  }
  // SAFETY: the other input kinds returned above, and `inputKind` 0 is set only for a string input
  const s = state.input as string
  let i = start
  let count = 0
  while (count < n && i < state.end) {
    if (splitSurrogate(state, i)) break
    const c = s.charCodeAt(i)
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1
    count++
  }
  return { offset: i, count }
}

/** Counts tokens between two offsets. */
export const countTokens = (state: State<Input>, start: number, end: number): number => {
  if (state.inputKind !== 0) return end - start
  // SAFETY: the other input kinds returned above, and `inputKind` 0 is set only for a string input
  const s = state.input as string
  let count = 0
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < end && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++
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
  for (let i = 0; i < needles.length; i++) {
    const known = memo[3 * i] ?? -1
    let at = memo[3 * i + 1] ?? -1
    const searchedTo = memo[3 * i + 2] ?? -1
    const needle = needles[i] ?? ""
    const stale =
      known < 0 || from < known || (at >= 0 ? at < from || at > state.end - needle.length : state.end > searchedTo)
    if (stale) {
      at = indexOf(state, needle, from)
      memo[3 * i] = from
      memo[3 * i + 1] = at
      memo[3 * i + 2] = state.end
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
      const i = (state.input as string).indexOf(needle as string, from)
      return i <= last ? i : -1
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const hay = state.input as Uint8Array
      // SAFETY: the callers' types give the needle the input's kind (`Text` encodes it for byte input)
      const n = needle as Uint8Array
      if (n.byteLength === 0) return from
      const first = byteAt(n, 0)
      let i = hay.indexOf(first, from)
      while (i !== -1 && i <= last) {
        let j = 1
        while (j < n.length && hay[i + j] === n[j]) j++
        if (j === n.length) return i
        i = hay.indexOf(first, i + 1)
      }
      return -1
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const hay = state.input as ReadonlyArray<unknown>
      // SAFETY: the callers' types give the needle the input's kind, an array of the same element type
      const n = needle as ReadonlyArray<unknown>
      outer: for (let i = from; i <= last; i++) {
        for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer
        return i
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
  const r = match(state, lit, caseless)
  // A failed match may have read up to its length past where it fails (see `Syntax`)
  if (r < 0 && state.syntax !== undefined) state.syntax.read(state.pos + Math.min(lit.length, state.end - state.pos))
  return r
}

const match = (state: State<Input>, lit: Input, caseless: boolean): number => {
  const pos = state.pos
  const len = lit.length
  const avail = state.end - pos
  const n = Math.min(len, avail)
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input
      const s = state.input as string
      // SAFETY: the callers' types give the literal the input's kind (`Token.literal` encodes a string literal for byte input)
      const l = lit as string
      if (!caseless) {
        if (avail >= len) return s.startsWith(l, pos) ? len : -1
        return l.startsWith(s.slice(pos)) ? -2 : -1
      }
      for (let i = 0; i < n; i++) {
        if (lowerAscii(s.charCodeAt(pos + i)) !== lowerAscii(l.charCodeAt(i))) return -1
      }
      return n === len ? len : -2
    }
    case 1: {
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      const b = state.input as Uint8Array
      // SAFETY: the callers' types give the literal the input's kind (`Token.literal` and `Text` encode string literals for byte input)
      const l = lit as Uint8Array
      for (let i = 0; i < n; i++) {
        const x = byteAt(b, pos + i)
        const y = byteAt(l, i)
        if (caseless ? lowerAscii(x) !== lowerAscii(y) : x !== y) return -1
      }
      return n === len ? len : -2
    }
    default: {
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      const a = state.input as ReadonlyArray<unknown>
      // SAFETY: the callers' types give the literal the input's kind, an array of the same element type
      const l = lit as ReadonlyArray<unknown>
      for (let i = 0; i < n; i++) if (a[pos + i] !== l[i]) return -1
      return n === len ? len : -2
    }
  }
}

const lowerAscii = (c: number): number => (c >= 65 && c <= 90 ? c + 32 : c)

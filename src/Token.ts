/**
 * Parsers for individual tokens and slices of tokens (winnow's `token`
 * module, nom's `bytes` module).
 *
 * Parsers here work on every input kind: `string` (tokens are code points),
 * `Uint8Array` (tokens are bytes) and arrays (tokens are elements). Parsers
 * whose input type cannot be inferred from their arguments take a type
 * parameter that defaults to `string`:
 *
 * ```ts
 * import { Token } from "@thomasfosterau/effect-parse"
 *
 * Token.take(4)              // Parser<string, never, never, string>
 * Token.take<Uint8Array>(4)  // Parser<Uint8Array, never, never, Uint8Array>
 * ```
 *
 * On partial input (see `Parser.parsePartial`), parsers that reach the end
 * of the available data report `Incomplete` rather than succeeding early or
 * failing.
 *
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import type { Fail, Input, Slice, State, Token } from "./Input.js"
import {
  advance,
  codePointPredicate,
  compileAny,
  countTokens,
  describeLiteral,
  End,
  indexOf,
  indexOfAny,
  matchLiteral,
  nextIf,
  NoMatch,
  scan,
  splitSurrogate
} from "./internal/tokens.js"
import type { ErrorKind } from "./ParseError.js"
import { Key } from "./internal/key.js"
import { bounds, checkCount } from "./internal/node.js"
import * as Resume from "./internal/resume.js"
import type { Parser, Range } from "./Parser.js"
import { described } from "./Parser.js"

export type {
  /**
   * @since 0.1.0
   * @category models
   */
  Token
}

/**
 * An inclusive range of tokens, e.g. `Token.range("a", "z")`.
 *
 * @since 0.1.0
 * @category models
 */
export interface TokenRange<T> {
  readonly _tag: "TokenRange"
  readonly from: T
  readonly to: T
}

/**
 * Creates an inclusive token range (winnow's `'a'..='z'`).
 *
 * @since 0.1.0
 * @category constructors
 */
export const range = <T extends string | number>(from: T, to: T): TokenRange<T> => ({ _tag: "TokenRange", from, to })

declare const CodePointsBrand: unique symbol

/**
 * A predicate over code points, made with {@link codePoints}. In a token set
 * it receives each character as a number, so testing a character allocates
 * nothing.
 *
 * @since 0.2.0
 * @category models
 */
export interface CodePoints {
  (codePoint: number): boolean
  readonly [CodePointsBrand]: true
}

/**
 * Declares a character class as a predicate over code points, for token sets
 * on string, `Text` and byte inputs. `name` describes it in error messages.
 *
 * A plain `(char: string) => boolean` predicate receives each character as a
 * string, which costs an allocation per character tested; a `codePoints`
 * predicate receives the code point itself (a byte, on byte input).
 *
 * `ranges` optionally lists the code points the predicate accepts, as
 * inclusive `[from, to]` pairs. Compiled parsers then test the ranges
 * instead of calling the predicate, so they must agree with it exactly.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const isNameStart = Token.codePoints(
 *   "name start",
 *   (c) => (c >= 0x61 && c <= 0x7a) || c === 0x5f || c >= 0xc0,
 *   [[0x5f, 0x5f], [0x61, 0x7a], [0xc0, 0x10ffff]]
 * )
 * const name = Token.takeWhile([isNameStart, Token.range("0", "9")], { min: 1 })
 * ```
 *
 * @since 0.2.0
 * @category constructors
 */
export const codePoints = (
  name: string,
  predicate: (codePoint: number) => boolean,
  ranges?: ReadonlyArray<readonly [number, number]>
): CodePoints =>
  // Wrapped, so the caller's function is left unmarked.
  // SAFETY: `CodePointsBrand` is a declared, phantom key, so the marked function is all a `CodePoints` is at runtime
  codePointPredicate(
    name,
    (code: number): boolean => predicate(code),
    ranges?.map(([from, to]) => [from, to] as const)
  ) as CodePoints

/**
 * A set of string tokens: the characters of a string, a range, a predicate,
 * or an array of these. Strings, ranges, {@link codePoints} predicates and
 * the `Ascii` and `Text` predicates test characters without allocating; a
 * `(char: string) => boolean` predicate allocates a string per character.
 *
 * @since 0.1.0
 * @category models
 */
export type StringTokenSet =
  | string
  | TokenRange<string>
  | CodePoints
  | ((char: string) => boolean)
  | ReadonlyArray<StringTokenSet>

/**
 * A set of byte tokens: a byte, the (ASCII) characters of a string, a
 * `Uint8Array` of bytes, a range, a predicate, or an array of these.
 *
 * @since 0.1.0
 * @category models
 */
export type ByteTokenSet =
  | number
  | string
  | Uint8Array
  | TokenRange<number>
  | CodePoints
  | ((byte: number) => boolean)
  | ReadonlyArray<ByteTokenSet>

/**
 * A set of tokens (winnow's `ContainsToken`). For array inputs, a set is a
 * predicate or an array of allowed elements (compared with `===`).
 *
 * @since 0.1.0
 * @category models
 */
export type TokenSet<I> = I extends string
  ? StringTokenSet
  : I extends Uint8Array
    ? ByteTokenSet
    : I extends ReadonlyArray<infer T>
      ? ((token: T) => boolean) | ReadonlyArray<T>
      : never

const expectedAny = ["any token"]

const anyStep = (state: State<Input>): unknown => {
  const pos = state.pos
  if (pos >= state.end) return state.eoi("Token", expectedAny, 1)
  switch (state.inputKind) {
    case 0: {
      // SAFETY: `inputKind` 0 is set only for a string input
      const input = state.input as string
      if (splitSurrogate(state, pos)) return state.incomplete(1, expectedAny)
      const code = input.charCodeAt(pos)
      if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        pos + 1 < input.length &&
        (input.charCodeAt(pos + 1) & 0xfc00) === 0xdc00
      ) {
        state.pos = pos + 2
        return input.slice(pos, pos + 2)
      }
      state.pos = pos + 1
      return input[pos]
    }
    case 1:
      state.pos = pos + 1
      // SAFETY: `inputKind` 1 is set only for a `Uint8Array` input
      return (state.input as Uint8Array)[pos]
    default:
      state.pos = pos + 1
      // SAFETY: `inputKind` 2 is set for every input that is neither a string nor a `Uint8Array`, an array
      return (state.input as ReadonlyArray<unknown>)[pos]
  }
}

/** The parser behind `any` and `anyToken`, on every input kind. */
const anyInput: Parser<unknown, never, never, Input> = /*#__PURE__*/ described(anyStep, "any", {
  _tag: "Any",
  encoding: undefined
})

/**
 * Matches any single token: a character of a string (winnow's `any`, nom's
 * `anychar`).
 *
 * @since 0.1.0
 * @category tokens
 */
export const any: Parser<string> =
  // SAFETY: on string input, `anyStep` returns the character (one or two code units) at the position, a string
  anyInput as Parser<string>

/**
 * Matches any single token of an input of type `I`.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const byte = Token.anyToken<Uint8Array>()
 * Parser.parse(byte, new Uint8Array([7])) // Result.succeed(7)
 * ```
 *
 * @since 0.1.0
 * @category tokens
 */
export const anyToken = <I extends Input = string>(): Parser<Token<NoInfer<I>>, never, never, NoInfer<I>> =>
  // SAFETY: `anyStep` handles every input kind, returning the token at the position (a character, byte or element)
  anyInput as Parser<Token<NoInfer<I>>, never, never, NoInfer<I>>

/**
 * The overloads of {@link literal}.
 *
 * @since 0.5.0
 * @category tokens
 */
export interface LiteralFn {
  <const L extends string>(literal: L): Parser<L, never, never, string>
  (literal: Uint8Array): Parser<Uint8Array, never, never, Uint8Array>
  <const T>(literal: ReadonlyArray<T>): Parser<ReadonlyArray<T>, never, never, ReadonlyArray<T>>
}

/**
 * Matches a literal sequence of tokens (winnow's `literal`, nom's `tag`).
 * Strings are matched against string input, `Uint8Array`s against byte
 * input, and arrays element-wise (with `===`) against array input.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const keyword = Parser.alt(Token.literal("true"), Token.literal("false"))
 * //    ^? Parser<"true" | "false">
 * ```
 *
 * @since 0.1.0
 * @category tokens
 */
export const literal: LiteralFn = (lit: Input): Parser<any, never, never, any> => literalImpl(lit, false)

/** @internal */
export const literalImpl = (lit: Input, caseless: boolean): Parser<any, never, never, any> => {
  const description = describeLiteral(lit)
  const expected = [caseless ? `${description} (case insensitive)` : description]
  // A string literal may also be matched against byte input (as UTF-8)
  let asBytes: Uint8Array | undefined
  const literalKind = Predicate.isString(lit) ? 0 : lit instanceof Uint8Array ? 1 : 2
  return described(
    (state: State<Input>) => {
      const pos = state.pos
      // SAFETY: `literalKind` 0 is set only for a string literal
      const currentLit =
        literalKind === 0 && state.inputKind === 1 ? (asBytes ??= new TextEncoder().encode(lit as string)) : lit
      const len = currentLit.length
      const matchLiteralValue = matchLiteral(state, currentLit, caseless)
      if (matchLiteralValue === -1) return state.backtrack("Literal", expected)
      if (matchLiteralValue === -2) {
        if (state.partial) return state.incomplete(len - (state.end - pos), expected)
        return state.backtrack("Literal", expected)
      }
      state.pos = pos + len
      return caseless || state.inputKind !== literalKind ? state.slice(pos, pos + len) : lit
    },
    description,
    { _tag: "Literal", literal: lit, caseless, encoding: undefined }
  )
}

/**
 * Matches one token belonging to a set, returning it (winnow's and nom's
 * `one_of`).
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const sign = Token.oneOf("+-")
 * const lower = Token.oneOf(Token.range("a", "z"))
 * const hexByte = Token.oneOf<Uint8Array>([Token.range(0x30, 0x39), Token.range(0x61, 0x66)])
 * ```
 *
 * @since 0.1.0
 * @category tokens
 */
export const oneOf = <I extends Input = string>(
  set: TokenSet<I>
): Parser<Token<NoInfer<I>>, never, never, NoInfer<I>> => {
  const anyMatcher = compileAny(set)
  const expected = [anyMatcher.description]
  return described(
    (state) => {
      const target = nextIf(state, anyMatcher, false)
      if (target === End) return state.eoi("OneOf", expected, 1)
      if (target === NoMatch) return state.backtrack("OneOf", expected)
      // SAFETY: past `End` and `NoMatch`, `nextIf` returns the token it consumed from the parser's input `I`
      return target as Token<I>
    },
    anyMatcher.description,
    { _tag: "OneOf", set, negate: false, encoding: undefined }
  )
}

/**
 * Matches one token *not* belonging to a set, returning it (winnow's and
 * nom's `none_of`).
 *
 * @since 0.1.0
 * @category tokens
 */
export const noneOf = <I extends Input = string>(
  set: TokenSet<I>
): Parser<Token<NoInfer<I>>, never, never, NoInfer<I>> => {
  const anyMatcher = compileAny(set)
  const expected = [`anything but ${anyMatcher.description}`]
  return described(
    (state) => {
      const target = nextIf(state, anyMatcher, true)
      if (target === End) return state.eoi("NoneOf", expected, 1)
      if (target === NoMatch) return state.backtrack("NoneOf", expected)
      // SAFETY: past `End` and `NoMatch`, `nextIf` returns the token it consumed from the parser's input `I`
      return target as Token<I>
    },
    expected[0],
    { _tag: "OneOf", set, negate: true, encoding: undefined }
  )
}

/**
 * Takes exactly `count` tokens (winnow's and nom's `take`). `count` must be
 * a non-negative integer: anything else throws a `RangeError` here, when
 * the parser is built.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * Parser.parsePeek(Token.take(2), "abc") // Result.succeed(["c", "ab"])
 * ```
 *
 * @since 0.1.0
 * @category slices
 */
export const take = <I extends Input = string>(count: number): Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>> => {
  checkCount(count)
  const expected = [count === 1 ? "1 token" : `${count} tokens`]
  return described(
    (state) => {
      const start = state.pos
      const { count: got, offset } = advance(state, start, count)
      if (got < count) return state.eoi("Take", expected, count - got)
      state.pos = offset
      return state.slice(start, offset)
    },
    "take",
    { _tag: "Take", count, encoding: undefined }
  )
}

const normalize = (result: Range | undefined): [number, number] => {
  const { max, min } = bounds(result)
  return [min, max]
}

/** @internal */
export const takeWhileImpl = <I extends Input>(
  set: unknown,
  result: Range | undefined,
  negate: boolean,
  name: string,
  description?: string,
  kind: ErrorKind = "TakeWhile",
  hint = false
): Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>> => {
  const anyMatcher = compileAny(set)
  const [min, max] = normalize(result)
  const expected = [description ?? (negate ? `anything but ${anyMatcher.description}` : anyMatcher.description)]
  const key = new Key()
  /** Ends a scan entered at `start` that passed `count` tokens, up to `offset`. */
  const finish = (
    state: State<Input>,
    start: number,
    offset: number,
    count: number,
    hitEnd: boolean,
    resumed: boolean
  ): Slice<I> | Fail => {
    if (hitEnd && state.partial) {
      if (state.resume !== undefined) Resume.save(state, key, start, new Resume.Scan(offset, count))
      return state.incomplete(1, expected)
    }
    if (count < min) return state.backtrack(kind, expected, offset)
    if (hint && count < max) state.setHint(offset, expected)
    state.pos = offset
    // SAFETY: `State.slice` returns the input's own slice type
    const slice = state.slice(start, offset) as Slice<I>
    return resumed ? Resume.done(state, key, start, true, slice) : slice
  }
  /** A streaming attempt that may resume from a checkpoint. */
  const resume = (state: State<Input>, start: number): Slice<I> | Fail => {
    // SAFETY: under its own `key`, this parser saves only a `Resume.Scan` or a `Done` of its slice
    const checkpoint = Resume.take(state, key, start) as Resume.Scan | Resume.Done | undefined
    if (checkpoint instanceof Resume.Done) {
      state.pos = checkpoint.pos
      // SAFETY: a `Done` saved under this parser's `key` holds the slice it returned
      return checkpoint.value as Slice<I>
    }
    const resumed = checkpoint !== undefined && checkpoint.pos <= state.end
    const done = resumed ? checkpoint.count : 0
    if (resumed) state.pos = checkpoint.pos
    const { count, hitEnd, offset } = scan(state, anyMatcher, negate, max - done)
    state.pos = start
    return finish(state, start, offset, done + count, hitEnd, resumed)
  }
  return described(
    (state) => {
      const start = state.pos
      // Apart from the plain scan below, which V8 inlines only while this step stays small
      if (Resume.mayResume(state, start)) return resume(state, start)
      const { count, hitEnd, offset } = scan(state, anyMatcher, negate, max)
      if (hitEnd && state.partial) return finish(state, start, offset, count, true, false)
      if (count < min) return state.backtrack(kind, expected, offset)
      // More matching tokens would have been accepted where we stopped
      if (hint && count < max) state.setHint(offset, expected)
      state.pos = offset
      return state.slice(start, offset)
    },
    name,
    { _tag: "TakeWhile", set, negate, min, max, encoding: undefined, key }
  )
}

/**
 * Takes the longest run of tokens belonging to a set, with the number of
 * tokens constrained by `range` (default: zero or more). This is winnow's
 * `take_while(range, set)`, and nom's `take_while`, `take_while1` and
 * `take_while_m_n`.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const identifier = Token.takeWhile(
 *   [Token.range("a", "z"), Token.range("A", "Z"), "_"],
 *   { min: 1 }
 * )
 * ```
 *
 * @since 0.1.0
 * @category slices
 */
export const takeWhile = <I extends Input = string>(
  set: TokenSet<I>,
  range?: Range
): Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>> => takeWhileImpl(set, range, false, "takeWhile")

/**
 * Takes the longest run of tokens *not* belonging to a set (winnow's
 * `take_till`, nom's `take_till` and `take_till1`).
 *
 * Unbounded on a string, with one to three stop characters that are whole
 * code points (`'"'`, `",\r\n"`), the JIT and closure compilers find the
 * end of a long run with `indexOf` rather than testing each character, so
 * long fields cost little more than short ones.
 *
 * @since 0.1.0
 * @category slices
 */
export const takeTill = <I extends Input = string>(
  set: TokenSet<I>,
  range?: Range
): Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>> => takeWhileImpl(set, range, true, "takeTill")

/**
 * The overloads of {@link takeUntil}.
 *
 * @since 0.5.0
 * @category slices
 */
export interface TakeUntilFn {
  (literal: string, range?: Range): Parser<string, never, never, string>
  (literal: Uint8Array, range?: Range): Parser<Uint8Array, never, never, Uint8Array>
  <T>(literal: ReadonlyArray<T>, range?: Range): Parser<ReadonlyArray<T>, never, never, ReadonlyArray<T>>
}

/**
 * Takes tokens up to (not including) the first occurrence of a literal
 * (winnow's `take_until`, nom's `take_until`). The literal is not
 * consumed. `range` constrains the number of tokens taken.
 *
 * @since 0.1.0
 * @category slices
 */
export const takeUntil: TakeUntilFn = (lit: Input, result?: Range): Parser<any, never, never, any> => {
  const key = new Key()
  return untilParser(
    (state, from) => indexOf(state, lit, from),
    // A string literal is up to three bytes per unit of UTF-8
    (state) => lit.length * (Predicate.isString(lit) && state.inputKind === 1 ? 3 : 1),
    lit.length,
    [describeLiteral(lit)],
    result,
    "takeUntil",
    { _tag: "TakeUntil", literal: lit, ...bounds(result), encoding: undefined, key },
    key
  )
}

/**
 * The parser of `takeUntil` and `takeUntilAny`: `search` finds the first
 * occurrence, which is not consumed (`read` is how far past it the search
 * read). As in winnow, the first occurrence must lie within the range.
 *
 * Streaming, a search that runs out of input saves where the next one
 * starts: `longest - 1` tokens before the end, since an occurrence can
 * straddle the end of the input so far.
 */
const untilParser = (
  search: (state: State<Input>, from: number) => number,
  read: (state: State<Input>) => number,
  longest: number,
  expected: ReadonlyArray<string>,
  result: Range | undefined,
  name: string,
  node: Parameters<typeof described>[2],
  key: Key
): Parser<any, never, never, any> => {
  const [min, max] = normalize(result)
  const overlap = Math.max(0, longest - 1)
  return described(
    (state: State<Input>) => {
      const start = state.pos
      const checkpoint = Resume.takeOffset(state, key, start)
      if (checkpoint instanceof Resume.Done) return Resume.restore(state, checkpoint)
      const resumed = checkpoint !== undefined
      const from = checkpoint ?? start
      const idx = search(state, from)
      if (idx < 0) {
        if (state.partial) {
          if (state.resume !== undefined) Resume.save(state, key, start, Math.max(start, state.end - overlap))
          return state.incomplete(0, expected)
        }
        return state.backtrack("TakeUntil", expected, state.end)
      }
      state.syntax?.read(idx + read(state))
      if (min > 0 || max !== Infinity) {
        const count = countTokens(state, start, idx)
        if (count < min) return state.backtrack("TakeUntil", expected, idx)
        if (count > max) return state.backtrack("TakeUntil", expected)
      }
      state.pos = idx
      return Resume.done(state, key, start, resumed, state.slice(start, idx))
    },
    name,
    node
  )
}

/**
 * The overloads of {@link takeUntilAny}.
 *
 * @since 0.5.0
 * @category slices
 */
export interface TakeUntilAnyFn {
  (literals: ReadonlyArray<string>, range?: Range): Parser<string, never, never, string>
  (literals: ReadonlyArray<Uint8Array>, range?: Range): Parser<Uint8Array, never, never, Uint8Array>
}

/**
 * Takes tokens up to (not including) the first occurrence of any of
 * several literals: {@link takeUntil} for a set of them, the search a
 * multi-pattern prefilter makes. No literal is consumed. `range` constrains
 * the number of tokens taken. On bytes, `Compiler.wasm` searches with SIMD
 * (Teddy, from ripgrep), sixteen bytes at a time.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 * import * as Result from "effect/Result"
 *
 * const upTo = Parser.seq(Token.takeUntilAny(["Holmes", "Watson"]), Token.rest)
 * console.log(Result.getOrThrow(Parser.parseSync(upTo, "Dr. Watson and Holmes")))
 * // ["Dr. ", "Watson and Holmes"]
 * ```
 *
 * @since 0.5.0
 * @category slices
 */
export const takeUntilAny: TakeUntilAnyFn = (
  literals: ReadonlyArray<Input>,
  result?: Range
): Parser<any, never, never, any> => {
  const longest = Math.max(0, ...literals.map((lit) => lit.length))
  const key = new Key()
  return untilParser(
    (state, from) => indexOfAny(state, literals, from),
    // Every literal was read up to where it would end (a string literal is up to three bytes per unit of UTF-8)
    (state) => longest * (state.inputKind === 1 ? 3 : 1),
    longest,
    literals.map(describeLiteral),
    result,
    "takeUntilAny",
    { _tag: "TakeUntilAny", literals, ...bounds(result), encoding: undefined, key },
    key
  )
}

/** The parser behind `rest` and `restOf`, on every input kind. */
const restInput: Parser<unknown, never, never, Input> = /*#__PURE__*/ described(
  (state) => {
    const start = state.pos
    state.pos = state.end
    return state.slice(start, state.end)
  },
  "rest",
  { _tag: "Rest", encoding: undefined }
)

/**
 * Takes the rest of the input (winnow's and nom's `rest`).
 *
 * @since 0.1.0
 * @category slices
 */
export const rest: Parser<string> =
  // SAFETY: on string input, `State.slice` returns a string
  restInput as Parser<string>

/**
 * Takes the rest of an input of type `I`.
 *
 * @since 0.1.0
 * @category slices
 */
export const restOf = <I extends Input = string>(): Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>> =>
  // SAFETY: `State.slice` returns the input's own slice type for every input kind, so `restInput` returns `Slice<I>`
  restInput as Parser<Slice<NoInfer<I>>, never, never, NoInfer<I>>

/**
 * Returns the length of the remaining input without consuming it (winnow's
 * and nom's `rest_len`).
 *
 * @since 0.1.0
 * @category slices
 */
export const restLen: Parser<number, never, never, Input> = /*#__PURE__*/ described(
  (state) => state.end - state.pos,
  "restLen",
  {
    _tag: "RestLen"
  }
)

/**
 * Matches a token satisfying a predicate (nom's `satisfy`). Equivalent to
 * `Token.oneOf(predicate)`.
 *
 * @since 0.1.0
 * @category tokens
 */
export const satisfy = <I extends Input = string>(
  predicate: (token: Token<I>) => boolean
): Parser<Token<NoInfer<I>>, never, never, NoInfer<I>> =>
  // SAFETY: a predicate over the input's tokens is a member of `TokenSet<I>` for each input kind
  oneOf<I>(predicate as TokenSet<I>)

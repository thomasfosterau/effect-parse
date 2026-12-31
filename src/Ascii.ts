/**
 * Parsers for ASCII text: character classes, line endings, numbers and
 * escaped strings (winnow's `ascii` module, nom's `character` module).
 *
 * The parsers are typed for `string` input. Each also works on
 * `Uint8Array` input (treating bytes as ASCII), and `Ascii.bytes` gives the
 * same parsers typed for bytes:
 *
 * ```ts
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parse(Ascii.decUint, "42")                              // 42
 * Parser.parse(Ascii.bytes.decUint, new TextEncoder().encode("42")) // 42
 * ```
 *
 * Partial (streaming) input is supported: for example `digit1` on the
 * partial input `"123"` reports `Incomplete`, since more digits may follow.
 *
 * For Unicode character classes, or for text in other encodings (UTF-8,
 * UTF-16), use the `Text` module.
 *
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import type { Encoding } from "./Encoding.js"
import type { Input, Slice, State } from "./Input.js"
import { Fail } from "./Input.js"
import type { ErrorKind } from "./ParseError.js"
import * as Parser from "./Parser.js"
import * as numbers from "./internal/numbers.js"
import { Key } from "./internal/key.js"
import { controlCode } from "./internal/node.js"
import * as Resume from "./internal/resume.js"
import { codePointPredicate } from "./internal/tokens.js"
import { literalImpl, range, takeWhileImpl } from "./Token.js"
import * as Token from "./Token.js"

// -----------------------------------------------------------------------------
// Character predicates
// -----------------------------------------------------------------------------

const code = (current: string | number): number => (Predicate.isNumber(current) ? current : current.charCodeAt(0))

/**
 * `[a-zA-Z]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isAlpha: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isAlpha",
  (current: string | number): boolean => {
    const xValue = code(current)
    return (xValue >= 65 && xValue <= 90) || (xValue >= 97 && xValue <= 122)
  },
  [
    [65, 90],
    [97, 122]
  ]
)

/**
 * `[0-9]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isDigit: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isDigit",
  (current: string | number): boolean => {
    const xValue = code(current)
    return xValue >= 48 && xValue <= 57
  },
  [[48, 57]]
)

/**
 * `[0-9a-fA-F]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isHexDigit: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isHexDigit",
  (current: string | number): boolean => {
    const xValue = code(current)
    return (xValue >= 48 && xValue <= 57) || (xValue >= 65 && xValue <= 70) || (xValue >= 97 && xValue <= 102)
  },
  [
    [48, 57],
    [65, 70],
    [97, 102]
  ]
)

/**
 * `[0-7]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isOctDigit: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isOctDigit",
  (current: string | number): boolean => {
    const xValue = code(current)
    return xValue >= 48 && xValue <= 55
  },
  [[48, 55]]
)

/**
 * `[0-9a-zA-Z]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isAlphanumeric: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isAlphanumeric",
  (current: string | number): boolean => isAlpha(current) || isDigit(current),
  [
    [48, 57],
    [65, 90],
    [97, 122]
  ]
)

/**
 * `[ \t]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isSpace: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isSpace",
  (current: string | number): boolean => {
    const xValue = code(current)
    return xValue === 32 || xValue === 9
  },
  [
    [9, 9],
    [32, 32]
  ]
)

/**
 * `[ \t\r\n]`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isMultispace: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isMultispace",
  (current: string | number): boolean => {
    const xValue = code(current)
    return xValue === 32 || xValue === 9 || xValue === 10 || xValue === 13
  },
  [
    [9, 10],
    [13, 13],
    [32, 32]
  ]
)

/**
 * `\n`
 *
 * @since 0.1.0
 * @category predicates
 */
export const isNewline: (c: string | number) => boolean = /*#__PURE__*/ codePointPredicate(
  "isNewline",
  (current: string | number): boolean => code(current) === 10,
  [[10, 10]]
)

// Token sets usable for both string and byte input
const alphaSet = [/*#__PURE__*/ range("a", "z"), /*#__PURE__*/ range("A", "Z")]
const digitSet = /*#__PURE__*/ range("0", "9")
const hexSet = [/*#__PURE__*/ range("0", "9"), /*#__PURE__*/ range("a", "f"), /*#__PURE__*/ range("A", "F")]
const octSet = /*#__PURE__*/ range("0", "7")
const alnumSet = [/*#__PURE__*/ range("a", "z"), /*#__PURE__*/ range("A", "Z"), /*#__PURE__*/ range("0", "9")]
const spaceSet = " \t"
const multispaceSet = " \t\r\n"

const cls = (
  set: Token.StringTokenSet,
  min: 0 | 1,
  description: string,
  kind: ErrorKind,
  hint = true
): Parser.Parser<string> =>
  takeWhileImpl<string>(set, { min }, false, `${kind.toLowerCase()}${min}`, description, kind, hint)

// -----------------------------------------------------------------------------
// Character classes
// -----------------------------------------------------------------------------

/**
 * Zero or more ASCII letters, `[a-zA-Z]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const alpha0: Parser.Parser<string> = /*#__PURE__*/ cls(alphaSet, 0, "letter", "Alpha")

/**
 * One or more ASCII letters, `[a-zA-Z]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const alpha1: Parser.Parser<string> = /*#__PURE__*/ cls(alphaSet, 1, "letter", "Alpha")

/**
 * Zero or more ASCII digits, `[0-9]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const digit0: Parser.Parser<string> = /*#__PURE__*/ cls(digitSet, 0, "digit", "Digit")

/**
 * One or more ASCII digits, `[0-9]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const digit1: Parser.Parser<string> = /*#__PURE__*/ cls(digitSet, 1, "digit", "Digit")

/**
 * Zero or more hexadecimal digits, `[0-9a-fA-F]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const hexDigit0: Parser.Parser<string> = /*#__PURE__*/ cls(hexSet, 0, "hexadecimal digit", "HexDigit")

/**
 * One or more hexadecimal digits, `[0-9a-fA-F]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const hexDigit1: Parser.Parser<string> = /*#__PURE__*/ cls(hexSet, 1, "hexadecimal digit", "HexDigit")

/**
 * Zero or more octal digits, `[0-7]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const octDigit0: Parser.Parser<string> = /*#__PURE__*/ cls(octSet, 0, "octal digit", "OctDigit")

/**
 * One or more octal digits, `[0-7]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const octDigit1: Parser.Parser<string> = /*#__PURE__*/ cls(octSet, 1, "octal digit", "OctDigit")

/**
 * Zero or more ASCII letters or digits, `[0-9a-zA-Z]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const alphanumeric0: Parser.Parser<string> = /*#__PURE__*/ cls(alnumSet, 0, "letter or digit", "AlphaNumeric")

/**
 * One or more ASCII letters or digits, `[0-9a-zA-Z]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const alphanumeric1: Parser.Parser<string> = /*#__PURE__*/ cls(alnumSet, 1, "letter or digit", "AlphaNumeric")

/**
 * Zero or more spaces and tabs, `[ \t]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const space0: Parser.Parser<string> = /*#__PURE__*/ cls(spaceSet, 0, "space", "Space", false)

/**
 * One or more spaces and tabs, `[ \t]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const space1: Parser.Parser<string> = /*#__PURE__*/ cls(spaceSet, 1, "space", "Space", false)

/**
 * Zero or more spaces, tabs, carriage returns and line feeds,
 * `[ \t\r\n]*`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const multispace0: Parser.Parser<string> = /*#__PURE__*/ cls(multispaceSet, 0, "whitespace", "MultiSpace", false)

/**
 * One or more spaces, tabs, carriage returns and line feeds,
 * `[ \t\r\n]+`.
 *
 * @since 0.1.0
 * @category character classes
 */
export const multispace1: Parser.Parser<string> = /*#__PURE__*/ cls(multispaceSet, 1, "whitespace", "MultiSpace", false)

// -----------------------------------------------------------------------------
// Line endings
// -----------------------------------------------------------------------------

/**
 * A carriage return followed by a line feed, `\r\n`.
 *
 * @since 0.1.0
 * @category line endings
 */
export const crlf: Parser.Parser<"\r\n"> = /*#__PURE__*/ Token.literal("\r\n")

/**
 * A line feed, `\n` (nom's `newline`).
 *
 * @since 0.1.0
 * @category line endings
 */
export const newline: Parser.Parser<"\n"> = /*#__PURE__*/ Token.literal("\n")

/**
 * A tab, `\t`.
 *
 * @since 0.1.0
 * @category line endings
 */
export const tab: Parser.Parser<"\t"> = /*#__PURE__*/ Token.literal("\t")

/**
 * A line ending: `\n` or `\r\n`.
 *
 * @since 0.1.0
 * @category line endings
 */
export const lineEnding: Parser.Parser<"\n" | "\r\n"> = /*#__PURE__*/ Parser.alt(newline, crlf).pipe(
  /*#__PURE__*/ Parser.expected("line ending")
)

const expectedLineEnding = ["line ending"]

const lineKey = /*#__PURE__*/ new Key()

/** `tillLineEnding` ran out of input at `offset`: records where its next attempt reads from. */
const suspendLine = (state: State<any>, start: number, offset: number): Fail => {
  if (state.resume !== undefined) Resume.save(state, lineKey, start, offset)
  return state.incomplete(1, expectedLineEnding)
}

/**
 * Everything up to (not including) a line ending, `[^\r\n]*` (winnow's
 * `till_line_ending`, nom's `not_line_ending`). A carriage return that is
 * not followed by a line feed is an error.
 *
 * @since 0.1.0
 * @category line endings
 */
export const tillLineEnding: Parser.Parser<string> = /*#__PURE__*/ Parser.described<string>(
  (state: State<any>) => {
    const start = state.pos
    const input = state.input
    const isString = state.inputKind === 0
    const checkpoint = Resume.takeOffset(state, lineKey, start)
    if (checkpoint instanceof Resume.Done) {
      // SAFETY: a `Done` saved under `lineKey` holds the slice it returned
      return Resume.restore(state, checkpoint) as string
    }
    const resumed = checkpoint !== undefined
    let currentCheckpoint = checkpoint ?? start
    while (currentCheckpoint < state.end) {
      // SAFETY: `Ascii` parsers run on strings or `Uint8Array`s, and `isString` is `inputKind === 0`, set only for a string
      const inputEntry = isString
        ? (input as string).charCodeAt(currentCheckpoint)
        : (input as Uint8Array)[currentCheckpoint]
      if (inputEntry === 10) break
      if (inputEntry === 13) {
        // The line feed after it is read, not consumed
        state.syntax?.read(currentCheckpoint + 2)
        if (currentCheckpoint + 1 >= state.end) {
          if (state.partial) return suspendLine(state, start, currentCheckpoint)
          return state.backtrack("LineEnding", expectedLineEnding, currentCheckpoint)
        }
        // SAFETY: `Ascii` parsers run on strings or `Uint8Array`s, and `isString` is `inputKind === 0`, set only for a string
        const delta = isString
          ? (input as string).charCodeAt(currentCheckpoint + 1)
          : (input as Uint8Array)[currentCheckpoint + 1]
        if (delta === 10) break
        return state.backtrack("LineEnding", expectedLineEnding, currentCheckpoint)
      }
      currentCheckpoint++
    }
    if (currentCheckpoint >= state.end && state.partial) return suspendLine(state, start, currentCheckpoint)
    state.pos = currentCheckpoint
    // SAFETY: on string input, the input type of a `Parser<string>`, the slice is a string (`bytes` retypes it for bytes)
    return Resume.done(state, lineKey, start, resumed, state.slice(start, currentCheckpoint) as string)
  },
  "tillLineEnding",
  { _tag: "TillLineEnding", encoding: undefined }
)

// -----------------------------------------------------------------------------
// Numbers
// -----------------------------------------------------------------------------

/** @internal */
export const safeInteger = (value: number): number | Fail => (Number.isSafeInteger(value) ? value : Fail)

/** @internal */
export const overflow = (): string => "integer overflow"

/**
 * An unsigned decimal integer: one or more digits (winnow's `dec_uint`,
 * nom's `u32`/`u64`). Fails if the value is not a safe integer.
 *
 * @since 0.1.0
 * @category numbers
 */
export const decUint: Parser.Parser<number, string> = /*#__PURE__*/ digit1.pipe(
  /*#__PURE__*/ Parser.mapOrFail((text) => safeInteger(Number(numbers.toText(text))), overflow),
  /*#__PURE__*/ Parser.named("decUint")
)

/**
 * A signed decimal integer: an optional `+` or `-` followed by one or more
 * digits (winnow's `dec_int`, nom's `i32`/`i64`). Fails if the value is not
 * a safe integer.
 *
 * @since 0.1.0
 * @category numbers
 */
export const decInt: Parser.Parser<number, string> = /*#__PURE__*/ Parser.taken(
  /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.oneOf("+-")), digit1)
).pipe(
  /*#__PURE__*/ Parser.mapOrFail((text) => safeInteger(Number(numbers.toText(text))), overflow),
  /*#__PURE__*/ Parser.named("decInt")
)

/**
 * An unsigned decimal integer as a `bigint`, of any size.
 *
 * @since 0.1.0
 * @category numbers
 */
export const decBigUint: Parser.Parser<bigint> = /*#__PURE__*/ digit1.pipe(
  /*#__PURE__*/ Parser.map((text) => BigInt(numbers.toText(text)))
)

/**
 * A signed decimal integer as a `bigint`, of any size.
 *
 * @since 0.1.0
 * @category numbers
 */
export const decBigInt: Parser.Parser<bigint> = /*#__PURE__*/ Parser.taken(
  /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.oneOf("+-")), digit1)
).pipe(
  /*#__PURE__*/ Parser.map((text) => {
    const target = numbers.toText(text)
    return BigInt(target.startsWith("+") ? target.slice(1) : target)
  })
)

/**
 * A hexadecimal unsigned integer, without prefix (winnow's `hex_uint`, nom's
 * `hex_u32`). Fails if the value is not a safe integer.
 *
 * @since 0.1.0
 * @category numbers
 */
export const hexUint: Parser.Parser<number, string> = /*#__PURE__*/ hexDigit1.pipe(
  /*#__PURE__*/ Parser.mapOrFail((text) => safeInteger(parseInt(numbers.toText(text), 16)), overflow),
  /*#__PURE__*/ Parser.named("hexUint")
)

const sign = /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Token.oneOf("+-"))
const exponent = /*#__PURE__*/ Parser.opt(/*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.oneOf("eE"), sign, digit1))
const unsignedFloat = /*#__PURE__*/ Parser.alt(
  /*#__PURE__*/ Parser.seq(
    /*#__PURE__*/ literalImpl("inf", true),
    /*#__PURE__*/ Parser.opt(/*#__PURE__*/ literalImpl("inity", true))
  ),
  /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.literal("."), digit1, exponent),
  /*#__PURE__*/ Parser.seq(
    digit1,
    /*#__PURE__*/ Parser.opt(
      /*#__PURE__*/ Parser.seq(/*#__PURE__*/ Token.literal("."), /*#__PURE__*/ Parser.opt(digit1))
    ),
    exponent
  )
)
const floatText = /*#__PURE__*/ numbers.floatText(
  /*#__PURE__*/ Parser.taken(
    /*#__PURE__*/ Parser.alt(/*#__PURE__*/ literalImpl("nan", true), /*#__PURE__*/ Parser.seq(sign, unsignedFloat))
  ).pipe(/*#__PURE__*/ Parser.expected("number"))
)

/** @internal */
export const toFloat: (s: Input) => number = numbers.toFloat

/**
 * A floating point number in decimal or scientific notation, including
 * `inf`, `infinity` and `nan` (case insensitive), as accepted by winnow's
 * `float` and nom's `double`.
 *
 * @example
 * ```ts
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parse(Ascii.float, "-1.5e3") // Result.succeed(-1500)
 * ```
 *
 * @since 0.1.0
 * @category numbers
 */
export const float: Parser.Parser<number> = /*#__PURE__*/ floatText.pipe(
  /*#__PURE__*/ Parser.map(toFloat),
  /*#__PURE__*/ Parser.named("float")
)

// -----------------------------------------------------------------------------
// Literals
// -----------------------------------------------------------------------------

/**
 * The overloads of {@link caseless}.
 *
 * @since 0.5.0
 * @category literals
 */
export interface CaselessFn {
  (literal: string): Parser.Parser<string>
  (literal: Uint8Array): Parser.Parser<Uint8Array, never, never, Uint8Array>
}

/**
 * Matches a literal ignoring ASCII case (winnow's `Caseless`, nom's
 * `tag_no_case`). Returns the input as written.
 *
 * @since 0.1.0
 * @category literals
 */
export const caseless: CaselessFn = (lit: string | Uint8Array): any => literalImpl(lit, true)

// -----------------------------------------------------------------------------
// Escapes
// -----------------------------------------------------------------------------

/** The first UTF-16 unit of a control character: what `atControl` compares with a string's units. */
const firstUnit = (text: string): number => text.charCodeAt(0)

const atControl = (state: State<Input>, control: number): boolean => {
  if (state.pos >= state.end) return false
  const input = state.input
  // SAFETY: escapes are read from strings or `Uint8Array`s, and `inputKind` 0 is set only for a string
  const inputEntry = state.inputKind === 0 ? (input as string).charCodeAt(state.pos) : (input as Uint8Array)[state.pos]
  return inputEntry === control
}

/**
 * Recognizes a string containing escape sequences, returning the raw slice
 * (winnow's `take_escaped`, nom's `escaped`).
 *
 * - `normal` matches runs of ordinary characters (it must consume input)
 * - `control` is the escape character, e.g. `"\\"`
 * - `escapable` matches what may follow the control character
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const raw = Ascii.takeEscaped(Ascii.alpha1, "\\", Token.oneOf("\"n\\"))
 * Parser.parse(raw, "ab\\\"cd") // Result.succeed("ab\\\"cd")
 * ```
 *
 * @since 0.1.0
 * @category escapes
 */
export const takeEscaped = <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
  normal: Parser.Parser<A, E, R, I>,
  control: string | number,
  escapable: Parser.Parser<B, E2, R2, I2>
): Parser.Parser<Slice<I & I2>, E | E2, R | R2, I & I2> => {
  const ctrl = controlCode(control, firstUnit)
  return takeEscapedImpl(
    normal,
    (state) => {
      if (!atControl(state, ctrl)) return false
      state.pos++
      return true
    },
    escapable,
    // SAFETY: the parser runs on input of type `I & I2`, and `State.slice` returns that input's own slice type
    (state, start) => state.slice(start, state.pos) as Slice<I & I2>,
    ctrl,
    undefined
  )
}

const isIncomplete = (state: State<any>): boolean => state.mode === "Incomplete"

/**
 * Fails with the current (`Incomplete`) failure, recording a checkpoint
 * first in a streaming parse.
 */
const suspendAt = (state: State<any>, key: Key, start: number, checkpoint: unknown): Fail => {
  if (state.resume !== undefined) Resume.save(state, key, start, checkpoint)
  return Fail
}

/** @internal */
export const takeEscapedImpl = <A, E, R, I extends Input, B, E2, R2, I2 extends Input, S>(
  normal: Parser.Parser<A, E, R, I>,
  matchControl: (state: State<any>) => boolean,
  escapable: Parser.Parser<B, E2, R2, I2>,
  slice: (state: State<any>, start: number) => S,
  control: number,
  encoding: Encoding<any> | undefined
): Parser.Parser<S, E | E2, R | R2, I & I2> => {
  const normalStep = normal.step
  const escStep = escapable.step
  const key = new Key()
  return Parser.described(
    (state: State<any>) => {
      const start = state.pos
      let resumed = false
      if (Resume.mayResume(state, start)) {
        // SAFETY: under its own `key`, this parser saves only a resume offset (`suspendAt`) or a `Done`
        const checkpoint = Resume.take(state, key, start) as number | Resume.Done | undefined
        if (checkpoint instanceof Resume.Done) {
          state.pos = checkpoint.pos
          // SAFETY: a `Done` saved under this parser's `key` holds the `S` it returned
          return checkpoint.value as S
        }
        if (checkpoint !== undefined) {
          state.pos = checkpoint
          resumed = true
        }
      }
      while (state.pos < state.end) {
        const before = state.pos
        const normalStepResult = normalStep(state)
        if (normalStepResult !== Fail) {
          if (state.pos === before)
            return state.failMessage("Cut", "Assert", "`takeEscaped` parsers must always consume")
          continue
        }
        if (state.mode === "Incomplete") return suspendAt(state, key, start, before)
        if (state.mode !== "Backtrack") return Fail
        state.rewind(before)
        if (matchControl(state)) {
          if (escStep(state) === Fail) return isIncomplete(state) ? suspendAt(state, key, start, before) : Fail
        } else {
          return Resume.done(state, key, start, resumed, slice(state, start))
        }
      }
      if (state.partial) {
        state.incomplete(0)
        return suspendAt(state, key, start, state.pos)
      }
      return Resume.done(state, key, start, resumed, slice(state, start))
    },
    "takeEscaped",
    { _tag: "Escaped", normal, control, escape: escapable, raw: true, encoding }
  )
}

/**
 * Parses a string containing escape sequences, returning the *unescaped*
 * string (winnow's `escaped`, nom's `escaped_transform`).
 *
 * - `normal` matches runs of ordinary characters, returning them
 * - `control` is the escape character, e.g. `"\\"`
 * - `escape` parses what follows the control character, returning its
 *   replacement
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const unescaped = Ascii.escaped(
 *   Token.takeTill("\\\""),
 *   "\\",
 *   Parser.alt(
 *     Token.literal("n").pipe(Parser.as("\n")),
 *     Token.literal("\\"),
 *     Token.literal("\"")
 *   )
 * )
 * Parser.parse(unescaped, "a\\nb") // Result.succeed("a\nb")
 * ```
 *
 * @since 0.1.0
 * @category escapes
 */
export const escaped = <E, R, I extends Input, E2, R2, I2 extends Input>(
  normal: Parser.Parser<string, E, R, I>,
  control: string | number,
  escape: Parser.Parser<string, E2, R2, I2>
): Parser.Parser<string, E | E2, R | R2, I & I2> => {
  const ctrl = controlCode(control, firstUnit)
  return escapedImpl(
    normal,
    (state) => {
      if (!atControl(state, ctrl)) return false
      state.pos++
      return true
    },
    escape,
    ctrl,
    undefined
  )
}

/** How far `escaped` got: the text so far, and where to carry on. */
interface EscapedCheckpoint {
  readonly out: string
  readonly pos: number
}

/** @internal */
export const escapedImpl = <E, R, I extends Input, E2, R2, I2 extends Input>(
  normal: Parser.Parser<string, E, R, I>,
  matchControl: (state: State<any>) => boolean,
  escape: Parser.Parser<string, E2, R2, I2>,
  control: number,
  encoding: Encoding<any> | undefined
): Parser.Parser<string, E | E2, R | R2, I & I2> => {
  const normalStep = normal.step
  const escStep = escape.step
  const key = new Key()
  return Parser.described(
    (state: State<any>) => {
      const start = state.pos
      let out = ""
      let resumed = false
      if (state.resume !== undefined) {
        // SAFETY: under its own `key`, this parser saves only an `EscapedCheckpoint` (`suspendAt`) or a `Done`
        const checkpoint = Resume.take(state, key, start) as EscapedCheckpoint | Resume.Done | undefined
        if (checkpoint instanceof Resume.Done) {
          state.pos = checkpoint.pos
          // SAFETY: a `Done` saved under this parser's `key` holds the string it returned
          return checkpoint.value as string
        }
        if (checkpoint !== undefined) {
          out = checkpoint.out
          state.pos = checkpoint.pos
          resumed = true
        }
      }
      while (state.pos < state.end) {
        const before = state.pos
        const normalStepResult = normalStep(state)
        if (normalStepResult !== Fail) {
          if (state.pos !== before) {
            out += normalStepResult
            continue
          }
          // `normal` matched nothing: fall through to the control character
        } else {
          if (state.mode === "Incomplete") return suspendAt(state, key, start, { out, pos: before })
          if (state.mode !== "Backtrack") return Fail
          state.rewind(before)
        }
        if (matchControl(state)) {
          const escStepResult = escStep(state)
          if (escStepResult === Fail)
            return isIncomplete(state) ? suspendAt(state, key, start, { out, pos: before }) : Fail
          out += escStepResult
        } else {
          return Resume.done(state, key, start, resumed, out)
        }
      }
      if (state.partial) {
        state.incomplete(0)
        return suspendAt(state, key, start, { out, pos: state.pos })
      }
      return Resume.done(state, key, start, resumed, out)
    },
    "escaped",
    { _tag: "Escaped", normal, control, escape, raw: false, encoding }
  )
}

// -----------------------------------------------------------------------------
// Byte views
// -----------------------------------------------------------------------------

type Bytes<P> =
  P extends Parser.Parser<infer A, infer E, infer R, infer _I>
    ? Parser.Parser<A extends string ? Uint8Array : A, E, R, Uint8Array>
    : never

/**
 * Gives a value the type of another view of the same parsers (see
 * {@link bytes}).
 */
const retype = <T>(value: unknown): T =>
  // SAFETY: callers pass the byte views' parsers, which are the string parsers themselves (below)
  value as T

/**
 * The parsers of this module, typed for `Uint8Array` input. Slices are
 * returned as `Uint8Array`s.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const encode = (s: string) => new TextEncoder().encode(s)
 * const header = Parser.separatedPair(
 *   Ascii.bytes.alpha1,
 *   Token.literal(encode(": ")),
 *   Ascii.bytes.tillLineEnding
 * )
 * ```
 *
 * @since 0.1.0
 * @category byte views
 */
export const bytes: {
  readonly alpha0: Bytes<typeof alpha0>
  readonly alpha1: Bytes<typeof alpha1>
  readonly digit0: Bytes<typeof digit0>
  readonly digit1: Bytes<typeof digit1>
  readonly hexDigit0: Bytes<typeof hexDigit0>
  readonly hexDigit1: Bytes<typeof hexDigit1>
  readonly octDigit0: Bytes<typeof octDigit0>
  readonly octDigit1: Bytes<typeof octDigit1>
  readonly alphanumeric0: Bytes<typeof alphanumeric0>
  readonly alphanumeric1: Bytes<typeof alphanumeric1>
  readonly space0: Bytes<typeof space0>
  readonly space1: Bytes<typeof space1>
  readonly multispace0: Bytes<typeof multispace0>
  readonly multispace1: Bytes<typeof multispace1>
  readonly crlf: Parser.Parser<Uint8Array, never, never, Uint8Array>
  readonly newline: Parser.Parser<Uint8Array, never, never, Uint8Array>
  readonly tab: Parser.Parser<Uint8Array, never, never, Uint8Array>
  readonly lineEnding: Parser.Parser<Uint8Array, never, never, Uint8Array>
  readonly tillLineEnding: Bytes<typeof tillLineEnding>
  readonly decUint: Parser.Parser<number, string, never, Uint8Array>
  readonly decInt: Parser.Parser<number, string, never, Uint8Array>
  readonly decBigUint: Parser.Parser<bigint, never, never, Uint8Array>
  readonly decBigInt: Parser.Parser<bigint, never, never, Uint8Array>
  readonly hexUint: Parser.Parser<number, string, never, Uint8Array>
  readonly float: Parser.Parser<number, never, never, Uint8Array>
} = /*#__PURE__*/ (() => {
  const lit = (text: string) => Token.literal(new TextEncoder().encode(text))
  const crlfB = lit("\r\n")
  const newlineB = lit("\n")
  const views = {
    alpha0,
    alpha1,
    digit0,
    digit1,
    hexDigit0,
    hexDigit1,
    octDigit0,
    octDigit1,
    alphanumeric0,
    alphanumeric1,
    space0,
    space1,
    multispace0,
    multispace1,
    crlf: crlfB,
    newline: newlineB,
    tab: lit("\t"),
    lineEnding: Parser.alt(newlineB, crlfB).pipe(Parser.expected("line ending")),
    tillLineEnding,
    decUint,
    decInt,
    decBigUint,
    decBigInt,
    hexUint,
    float
  }
  // SAFETY: the string parsers run on byte input unchanged (their slices of a `Uint8Array` are `Uint8Array`s),
  // so only their declared input and slice types differ from the byte views'
  return retype<typeof bytes>(views)
})()

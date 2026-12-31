/**
 * The error type produced when running a parser.
 *
 * `ParseError` merges winnow's `ContextError`/`ParseError` and nom's
 * `VerboseError`. It records where parsing failed, what was expected there,
 * the context labels that were active, and an optional typed `cause`
 * produced by `Parser.fail`, `Parser.tryMap` and friends. Its `message`
 * shows the failing position in the input:
 *
 * ```text
 * Parse error at line 1, column 4:
 * 1 | [1,,2]
 *   |    ^
 * expected digit
 * ```
 *
 * `ParseError` is a `Schema.TaggedError`, so it can be yielded directly
 * inside `Effect.gen` and encoded to cross a worker or RPC boundary.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type { Encoding } from "./Encoding.js"
import type { Failure, Input } from "./Input.js"
import * as diagnostics from "./internal/diagnostics.js"
import * as text from "./internal/text.js"

import { at as arrayAt, byteAt, numberAt } from "./internal/array.js"
/**
 * The kind of parser that produced an error, in the spirit of nom's
 * `ErrorKind`.
 *
 * `"TooDeep"` is not produced by a parser: the runners report it when
 * deeply nested input exhausts the call stack (see `Parser.suspend`).
 * `"LeftRecursion"` is a parser that reaches itself without consuming
 * input, where only `Parser.rule` allows it.
 *
 * @since 0.9.1
 * @category schemas
 */
export const ErrorKind = /*#__PURE__*/ Schema.Literals([
  "Alpha",
  "AlphaNumeric",
  "Alt",
  "Assert",
  "Bits",
  "Complete",
  "CrLf",
  "Digit",
  "Dispatch",
  "Eof",
  "Escaped",
  "Fail",
  "Float",
  "HexDigit",
  "Incomplete",
  "LeftRecursion",
  "LineEnding",
  "Literal",
  "Many",
  "MultiSpace",
  "NoneOf",
  "Not",
  "OctDigit",
  "OneOf",
  "Permutation",
  "Separated",
  "Slice",
  "Space",
  "Take",
  "TakeUntil",
  "TakeWhile",
  "Token",
  "TooDeep",
  "Verify"
])

/**
 * The kind of parser that produced an error, derived from {@link ErrorKind}.
 *
 * @since 0.1.0
 * @category models
 */
export type ErrorKind = typeof ErrorKind.Type

/**
 * How a failure propagates (winnow's `ErrMode`, nom's `Err`).
 *
 * - `Backtrack`: recoverable; `alt`, `opt`, `repeat`, ... try something else.
 * - `Cut`: unrecoverable; alternatives are not attempted.
 * - `Incomplete`: a partial (streaming) input ran out; more data is needed.
 *
 * @since 0.9.1
 * @category schemas
 */
export const ErrMode = /*#__PURE__*/ Schema.Literals(["Backtrack", "Cut", "Incomplete"])

/**
 * How a failure propagates (winnow's `ErrMode`, nom's `Err`), derived from
 * {@link ErrMode}.
 *
 * @since 0.1.0
 * @category failure
 */
export type ErrMode = typeof ErrMode.Type

/**
 * @since 0.1.0
 * @category type ids
 */
export const TypeId = "~effect-parse/ParseError" as const

/**
 * What a {@link ParseError} serialises as (`toJSON`): everything but the
 * input it was parsing and the encoding it was read in.
 *
 * @since 0.6.0
 * @category models
 */
export interface ParseErrorJson<out E = never> {
  readonly _tag: "ParseError"
  /** The offset of the failure in the input. */
  readonly offset: number
  /** The 1-based line and column of the failure. */
  readonly position: LineColumn
  readonly kind: ErrorKind
  readonly mode: ErrMode
  readonly expected: ReadonlyArray<string>
  readonly context: ReadonlyArray<string>
  readonly cause: Option.Option<E>
  readonly description: Option.Option<string>
  /** The rendered message, which shows a bounded window of the input around the failure. */
  readonly message: string
}

/**
 * The schema of a {@link LineColumn}.
 *
 * @since 0.7.0
 * @category schemas
 */
export const LineColumn = /*#__PURE__*/ Schema.Struct({ line: Schema.Int, column: Schema.Int })

/** What an error was built from, besides its fields. */
interface Source {
  readonly input: Input
  readonly encoding: Encoding<any> | undefined
}

/**
 * The input of each error built by {@link fromFailure}, its encoding, and
 * where its context labels began.
 * Held beside the error rather than on it, so that nothing that walks the
 * error (its own keys, enumerable or not, the arguments the base class
 * keeps for `toJSON`, or the schema) can reach the input.
 */
const sources = /*#__PURE__*/ new WeakMap<
  ParseError<unknown>,
  Source & { readonly contextFrames: ReadonlyArray<ContextFrame> }
>()

// The position, once computed or decoded: a non-enumerable symbol property,
// not a private field, since decoding assigns `position` in the base
// constructor, before this class's fields exist
const decodedPosition: unique symbol = /*#__PURE__*/ Symbol("effect-parse/ParseError/position")

/**
 * An error produced by running a parser.
 *
 * It is a `Schema.TaggedError`, so it can be yielded in `Effect.gen`,
 * matched with `Effect.catchTag("ParseError", …)`, and encoded with
 * `Schema.encodeSync(ParseError)` to cross a worker or RPC boundary. The
 * encoded form carries the `position` and the rendered `message`, and the
 * `cause` as a defect (`Schema.Defect`); a decoded error has no `input`.
 *
 * A failed parse is an ordinary result, so its error has no stack trace;
 * `Parser.parseSync` adds one, of its caller, before throwing it.
 *
 * The error keeps the whole input alive for as long as it is retained
 * (`input`), but does not serialise it: `input` and `encoding` are
 * accessors, not own properties, `toJSON` (which `JSON.stringify`,
 * Effect's `Cause` rendering and Node's `inspect` use) and the schema leave
 * them out, and `message` shows a bounded window around the failure, never
 * a whole line.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Ascii, ParseError, Parser } from "@thomasfosterau/effect-parse"
 *
 * const result = Parser.parse(Ascii.decInt, "x")
 * if (result._tag === "Failure") {
 *   const wire = Schema.encodeSync(ParseError.ParseError)(result.failure)
 *   const back = Schema.decodeUnknownSync(ParseError.ParseError)(wire)
 *   back.message === result.failure.message // true
 * }
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export class ParseError<out E = never>
  extends /*#__PURE__*/ Schema.TaggedError<ParseError<any>, { readonly ParseError: unique symbol }>()("ParseError", {
    /** The offset of the failure in the input. */
    offset: Schema.Int,
    /** The kind of parser that failed. */
    kind: /*#__PURE__*/ ErrorKind,
    /** How the error propagated before parsing stopped. */
    mode: /*#__PURE__*/ ErrMode,
    /** Descriptions of what was expected at `offset`. */
    expected: /*#__PURE__*/ Schema.Array(Schema.String),
    /** Context labels (`Parser.context`), innermost first. */
    context: /*#__PURE__*/ Schema.Array(Schema.String),
    /** The user supplied cause, if any. */
    cause: /*#__PURE__*/ Schema.OptionFromOptionalKey(/*#__PURE__*/ Schema.Defect()),
    /** An optional free-form description. */
    description: /*#__PURE__*/ Schema.OptionFromOptionalKey(Schema.String),
    /** Computed from the input unless decoded. */
    position: /*#__PURE__*/ Schema.optionalKey(LineColumn),
    /** Rendered from the input unless decoded. */
    message: /*#__PURE__*/ Schema.optionalKey(Schema.String)
  })
{
  /** The user supplied cause, if any. */
  declare readonly cause: Option.Option<E>

  // Rendered on first use, then kept: a function of the fields and the
  // input, which never change, that scans the input up to the failure
  #message: string | undefined
  declare private readonly [decodedPosition]: LineColumn | undefined

  /**
   * The input that was being parsed. The error holds it (for
   * {@link ParseError.position} and the message) and keeps it alive, but it
   * is not one of the error's own properties, so `JSON.stringify`, object
   * spread, `Object.keys`, `toJSON`, the schema and loggers do not see it.
   * `None` for an error that was decoded, which carries its `position`
   * and `message` instead.
   *
   * @since 0.1.0
   */
  get input(): Option.Option<Input> {
    return Option.fromUndefinedOr(sources.get(this)?.input)
  }

  /**
   * For byte inputs parsed by `Text` parsers, the text encoding. Errors
   * then show the input as text, with line and column numbers. Like
   * `input`, it is not an own property.
   *
   * @since 0.1.0
   */
  get encoding(): Option.Option<Encoding<Uint8Array>> {
    return Option.fromUndefinedOr(sources.get(this)?.encoding)
  }

  /**
   * The error without its `input` and `encoding`: what `JSON.stringify`,
   * Effect's `Cause` rendering and Node's `inspect` show.
   *
   * @since 0.6.0
   */
  override toJSON(): ParseErrorJson<E> {
    return {
      _tag: this._tag,
      offset: this.offset,
      position: this.position,
      kind: this.kind,
      mode: this.mode,
      expected: this.expected,
      context: this.context,
      cause: this.cause,
      description: this.description,
      message: this.message
    }
  }

  /**
   * @since 0.1.0
   */
  readonly [TypeId]: typeof TypeId = TypeId

  /**
   * The 1-based line and column of the failure (for strings and encoded
   * text; for other inputs the line is 1 and the column is `offset + 1`).
   *
   * @since 0.1.0
   */
  override get position(): LineColumn {
    const known = this[decodedPosition]
    if (known !== undefined) return known
    const source = sources.get(this)
    const position =
      source === undefined
        ? { line: 1, column: this.offset + 1 }
        : lineColumn(source.input, this.offset, source.encoding)
    this.position = position
    return position
  }

  /** Decoding sets the position the error was encoded with. */
  override set position(position: LineColumn) {
    Object.defineProperty(this, decodedPosition, { value: position, writable: true })
  }

  /**
   * The rendered, human-readable error message.
   *
   * @since 0.1.0
   */
  override get message(): string {
    return (this.#message ??= render(this))
  }

  /**
   * @since 0.1.0
   */
  override toString(): string {
    return `ParseError: ${this.message}`
  }
}

/**
 * @since 0.1.0
 * @category guards
 */
export const isParseError = (input: unknown): input is ParseError<unknown> =>
  Predicate.isObjectOrArray(input) && TypeId in input

/**
 * Runs `build` with stack capture off, as Effect does for its own
 * `SchemaError`: a failed parse is a result, whose stack would show this
 * package's internals, and capturing it took most of a small failing
 * parse's time.
 *
 * @internal
 */
export const withoutStack = <A>(build: () => A): A => {
  const limit = Error.stackTraceLimit
  // Read-only where `Error` is frozen (hardened JavaScript)
  if (!Reflect.set(Error, "stackTraceLimit", 0)) return build()
  try {
    return build()
  } finally {
    Error.stackTraceLimit = limit
  }
}

/**
 * Builds a `ParseError` from the failure details recorded while parsing.
 *
 * @since 0.1.0
 * @category constructors
 */
export const fromFailure = <E = never>(
  input: Input,
  failure: Failure,
  mode: ErrMode,
  encoding?: Encoding<any>
): ParseError<E> => {
  const fields = {
    offset: failure.offset,
    kind: failure.kind,
    mode,
    expected: failure.expected,
    context: failure.context,
    cause: failure.hasCause ? Option.some(failure.cause) : Option.none(),
    description: Option.fromUndefinedOr(failure.message)
  }
  const error: ParseError<E> = withoutStack(() => new ParseError(fields))
  sources.set(error, {
    input,
    encoding: input instanceof Uint8Array ? encoding : undefined,
    contextFrames: failure.contextFrames
  })
  return error
}

/**
 * The user supplied cause of an error, if any.
 *
 * @since 0.1.0
 * @category getters
 */
export const getCause = <E>(self: ParseError<E>): Option.Option<E> => self.cause

/**
 * A context label (`Parser.context`) and the offset where its parser
 * started.
 *
 * @since 0.9.0
 * @category models
 */
export interface ContextFrame {
  readonly label: string
  readonly start: number
}

/**
 * The context of an error with positions: its labels, innermost first, each
 * with the offset where it began. A rule nested in itself has a frame for
 * each level, though `error.context` may name it once. The offsets are not
 * part of the encoded error, so a decoded one has no frames.
 *
 * @example
 * ```ts
 * import { Option, Result } from "effect"
 * import { Ascii, ParseError, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const list = Parser.delimited(Token.literal("["), Ascii.digit1, Token.literal("]")).pipe(Parser.context("list"))
 * const error = Result.getFailure(Parser.parse(Parser.preceded(Token.literal("x="), list), "x=[?]"))
 * Option.map(error, ParseError.contextFrames) // Option.some([{ label: "list", start: 2 }])
 * ```
 *
 * @since 0.9.0
 * @category getters
 */
export const contextFrames = (self: ParseError<unknown>): ReadonlyArray<ContextFrame> =>
  sources.get(self)?.contextFrames ?? []

/**
 * A 1-based line/column position.
 *
 * @since 0.1.0
 * @category models
 */
export type LineColumn = typeof LineColumn.Type

/**
 * Computes the 1-based line and column (in code points) of an offset. Lines
 * are separated by `\n`. Byte inputs are read as text when an `encoding`
 * is given. For other inputs the line is always 1 and the column is
 * `offset + 1`.
 *
 * @since 0.1.0
 * @category utils
 */
export const lineColumn = (input: Input, offset: number, encoding?: Encoding<any>): LineColumn => {
  if (encoding !== undefined && input instanceof Uint8Array) {
    let line = 1
    let column = 1
    text.walk(encoding, input, 0, Math.min(offset, input.length), (cp) => {
      if (cp === 10) {
        line++
        column = 1
      } else {
        column++
      }
    })
    return { line, column }
  }
  if (!Predicate.isString(input)) return { line: 1, column: offset + 1 }
  let line = 1
  let lineStart = 0
  for (let index = 0; index < offset && index < input.length; index++) {
    if (input.charCodeAt(index) === 10) {
      line++
      lineStart = index + 1
    }
  }
  return { line, column: codePointCount(input, lineStart, Math.min(offset, input.length)) + 1 }
}

const codePointCount = (state: string, start: number, end: number): number => {
  let count = 0
  for (let index = start; index < end; index++) {
    const code = state.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
      const delta = state.charCodeAt(index + 1)
      if (delta >= 0xdc00 && delta <= 0xdfff) index++
    }
    count++
  }
  return count
}

/**
 * Formats a list of expectations: `a`, `a or b`, `a, b or c`.
 *
 * @since 0.1.0
 * @category utils
 */
export const formatExpected = (expected: ReadonlyArray<string>): string => {
  if (Array.isReadonlyArrayEmpty(expected)) return ""
  if (expected.length === 1) return arrayAt(expected, 0)
  return `${expected.slice(0, -1).join(", ")} or ${arrayAt(expected, expected.length - 1)}`
}

const hexBytes = (bytes: Uint8Array): string =>
  globalThis.Array.from(bytes, (index) => `0x${index.toString(16).padStart(2, "0")}`).join(" ")

const describeFound = (input: Input, offset: number, encoding: Encoding<any> | undefined): string => {
  if (offset >= input.length) return "end of input"
  if (encoding !== undefined && input instanceof Uint8Array) {
    const cp = encoding.decode(input, offset, input.length)
    if (cp >= 0) return JSON.stringify(String.fromCodePoint(cp))
    const bad = input.subarray(offset, Math.min(input.length, offset + Math.max(encoding.unit, 1)))
    return cp === text.Truncated
      ? `incomplete ${encoding.name} sequence ${hexBytes(input.subarray(offset))}`
      : `invalid ${encoding.name} ${hexBytes(bad)}`
  }
  if (Predicate.isString(input)) {
    const cp = input.codePointAt(offset) ?? Number.NaN
    return JSON.stringify(String.fromCodePoint(cp))
  }
  if (input instanceof Uint8Array) {
    return `0x${byteAt(input, offset).toString(16).padStart(2, "0")}`
  }
  return inspectToken(input[offset])
}

/** @internal */
export const inspectToken = (input: unknown): string => {
  if (Predicate.isString(input)) return JSON.stringify(input)
  if (Predicate.isObjectOrArray(input)) {
    // `JSON.stringify` throws on cycles and `BigInt`s. Fall back to what
    // `String` gives an array (its elements joined) or an object's tag
    // (`[object Map]`), never a user `toString` that might throw in turn.
    return Result.getOrElse(
      Result.try(() => JSON.stringify(input)),
      () => (globalThis.Array.isArray(input) ? input.join(",") : Object.prototype.toString.call(input))
    )
  }
  return String(input)
}

const causeMessage = (cause: unknown): string | undefined => {
  if (cause === undefined) return undefined
  if (Predicate.isString(cause)) return cause
  // An `Error`'s message, or any other object's string `message`
  if (Predicate.isObjectOrArray(cause) && "message" in cause && Predicate.isString(cause.message)) {
    return cause.message
  }
  return inspectToken(cause)
}

/**
 * How many characters of the failing line a message shows on each side of
 * the failure. A line has no length limit (minified JSON is one line), and
 * the input's sender chooses its length, so the message shows a window
 * and marks what it left out with `…`.
 */
const SnippetWindow = 60

const Ellipsis = "…"

/** The two lines of a text snippet: the window of the line, and a caret under the failure. */
const snippetLines = (line: number, window: string, before: number, cutStart: boolean, cutEnd: boolean) => {
  const gutter = String(line)
  const pad = " ".repeat(gutter.length)
  const shown = window.endsWith("\r") && !cutEnd ? window.slice(0, -1) : window
  return [
    `${gutter} | ${cutStart ? Ellipsis : ""}${shown}${cutEnd ? Ellipsis : ""}`,
    `${pad} | ${" ".repeat(before + (cutStart ? 1 : 0))}^`
  ]
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

const renderSnippet = (
  input: Input,
  offset: number,
  encoding: Encoding<any> | undefined,
  line: number
): Array<string> => {
  if (encoding !== undefined && input instanceof Uint8Array) {
    // The window is found in one walk: where the last `SnippetWindow`
    // characters before the failure start (a ring of their offsets), and
    // where the line or the window ends after it
    const ring = new globalThis.Array<number>(SnippetWindow)
    let before = 0
    let lineStart = 0
    let after = 0
    let end = input.length
    let cutEnd = false
    text.walk(encoding, input, 0, input.length, (cp, index, weight) => {
      if (index < offset) {
        if (cp === 10) {
          before = 0
          lineStart = index + weight
        } else {
          ring[before % SnippetWindow] = index
          before++
        }
        return
      }
      if (cp === 10) {
        end = index
        return false
      }
      if (after === SnippetWindow) {
        end = index
        cutEnd = true
        return false
      }
      after++
    })
    const cutStart = before > SnippetWindow
    const start = cutStart ? numberAt(ring, before % SnippetWindow) : lineStart
    const shown = Math.min(before, SnippetWindow)
    return snippetLines(line, text.lenientText(encoding, input, start, end), shown, cutStart, cutEnd)
  }
  if (Predicate.isString(input)) {
    const at = Math.min(offset, input.length)
    let start = at
    let before = 0
    while (start > 0 && input.charCodeAt(start - 1) !== 10 && before < SnippetWindow) {
      start--
      // A surrogate pair is one character of the window, and is never split
      if (start > 0 && isLowSurrogate(input.charCodeAt(start)) && isHighSurrogate(input.charCodeAt(start - 1))) start--
      before++
    }
    const cutStart = start > 0 && input.charCodeAt(start - 1) !== 10
    let end = at
    let after = 0
    while (end < input.length && input.charCodeAt(end) !== 10 && after < SnippetWindow) {
      if (isHighSurrogate(input.charCodeAt(end)) && end + 1 < input.length && isLowSurrogate(input.charCodeAt(end + 1)))
        end++
      end++
      after++
    }
    const cutEnd = end < input.length && input.charCodeAt(end) !== 10
    return snippetLines(line, input.slice(start, end), before, cutStart, cutEnd)
  }
  if (input instanceof Uint8Array) {
    const start = Math.max(0, offset - 8)
    const end = Math.min(input.length, offset + 8)
    const bytes: Array<string> = []
    for (let index = start; index < end; index++) bytes.push(byteAt(input, index).toString(16).padStart(2, "0"))
    const caret = (offset - start) * 3
    return [`${start.toString(16).padStart(8, "0")} | ${bytes.join(" ")}`, `${" ".repeat(8)} | ${" ".repeat(caret)}^`]
  }
  return []
}

/** The first line of a message: where the failure is. */
const heading = (offset: number, position: LineColumn, source: Source | undefined): string => {
  const input = source?.input
  const { column, line } = position
  if (Predicate.isString(input)) return `Parse error at line ${line}, column ${column}:`
  if (input === undefined || source?.encoding !== undefined) {
    return `Parse error at line ${line}, column ${column} (${input === undefined ? "offset" : "byte"} ${offset}):`
  }
  return `Parse error at offset ${offset}:`
}

/** The last line of a message: what was expected, or what was found (if the input is at hand). */
const outcome = (
  error: ParseError<unknown>,
  source: Source | undefined,
  cause: string | undefined
): string | undefined => {
  if (error.mode === "Incomplete") return "unexpected end of input (incomplete)"
  const what = source === undefined ? undefined : describeFound(source.input, error.offset, source.encoding)
  if (Array.isReadonlyArrayNonEmpty(error.expected)) {
    const expected = `expected ${formatExpected(error.expected)}`
    return what === undefined ? expected : `${expected}, found ${what}`
  }
  if (cause !== undefined || Option.isSome(error.description)) return undefined
  return `unexpected ${what ?? "input"} (${error.kind})`
}

/** The end of a message, after the snippet and the context: what went wrong. */
const details = (error: ParseError<unknown>, source: Source | undefined): Array<string> => {
  const cause = causeMessage(Option.getOrUndefined(error.cause))
  return [cause, Option.getOrUndefined(error.description), outcome(error, source, cause)].filter(
    Predicate.isNotUndefined
  )
}

/** The context labels as lines of a message, outermost first. */
const contextLines = (error: ParseError<unknown>): Array<string> => error.context.map(whileParsing).reverse()

const whileParsing = (label: string): string => `while parsing ${label}`

const render = (error: ParseError<unknown>): string => {
  const source = sources.get(error)
  const lines: Array<string> = [heading(error.offset, error.position, source)]
  if (source !== undefined) {
    lines.push(...renderSnippet(source.input, error.offset, source.encoding, error.position.line))
  }
  lines.push(...contextLines(error), ...details(error, source))
  return lines.join("\n")
}

// -----------------------------------------------------------------------------
// Reports
// -----------------------------------------------------------------------------

/**
 * A position in the input with something to say about it, as well as the
 * failure itself.
 *
 * @since 0.9.0
 * @category reports
 */
export interface ReportLabel {
  readonly offset: number
  readonly message: string
}

/**
 * An error to draw with {@link renderReports}: the failure, the labels that
 * point at other places in the input, and notes to print below.
 *
 * @since 0.9.0
 * @category reports
 */
export interface Report {
  readonly error: ParseError<unknown>
  readonly secondary: ReadonlyArray<ReportLabel>
  readonly notes: ReadonlyArray<string>
}

/**
 * Options for {@link report}.
 *
 * @since 0.9.0
 * @category reports
 */
export interface ReportOptions {
  /**
   * `"context"` points at where each context label began. By default the
   * labels are listed below the snippet, as in `ParseError.message`.
   */
  readonly secondary?: "context"
  readonly notes?: ReadonlyArray<string>
}

/**
 * Describes an error for {@link renderReports}.
 *
 * @example
 * ```ts
 * import { Option, Result } from "effect"
 * import { Ascii, ParseError, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const list = Parser.delimited(
 *   Token.literal("["),
 *   Parser.separated(Ascii.digit1, Token.literal(",")),
 *   Token.literal("]")
 * ).pipe(Parser.context("list"))
 * const input = "[1,,2]"
 * const error = Result.getFailure(Parser.parse(list, input))
 * Option.map(error, (error) =>
 *   ParseError.renderReports(input, [ParseError.report(error, { secondary: "context", notes: ["no empty items"] })])
 * )
 * // Parse error at line 1, column 4:
 * // 1 | [1,,2]
 * //   |    ^ expected digit, found ","
 * //   | - while parsing list
 * //   = note: no empty items
 * ```
 *
 * @since 0.9.0
 * @category reports
 */
export const report = (error: ParseError<unknown>, options?: ReportOptions): Report => ({
  error,
  secondary:
    options?.secondary === "context"
      ? contextFrames(error).map(({ label, start }) => ({ offset: start, message: whileParsing(label) }))
      : [],
  notes: options?.notes ?? []
})

/**
 * The parts of a rendered report that {@link RenderOptions.style} can
 * colour: the heading, caret and message of the failure (`"error"`), the
 * secondary labels, the line numbers and margins (`"gutter"`), and the notes.
 *
 * @since 0.9.0
 * @category reports
 */
export type StyleRole = "error" | "label" | "gutter" | "note"

/**
 * Options for {@link renderReports}.
 *
 * @since 0.9.0
 * @category reports
 */
export interface RenderOptions {
  /**
   * Styles a piece of the output, for example with ANSI colours. It must
   * not change the width of the text. Plain by default.
   */
  readonly style?: (role: StyleRole, text: string) => string
  /** The distance between tab stops; tabs are drawn as spaces. 4 by default. */
  readonly tabWidth?: number
  /** How many characters of a line to show on each side of a label. 60 by default. */
  readonly window?: number
}

/**
 * Renders reports on the errors of one input, one after the other. The
 * input is indexed once for all of them, so rendering many errors does not
 * read it again for each, as reading every error's `message` does.
 *
 * `input` is the input the errors came from, which decoded errors no longer
 * hold. Bytes parsed by `Text` parsers are shown as text, other bytes in
 * hexadecimal, and token arrays by offset only. Columns count code points,
 * as `ParseError.position` does.
 *
 * @example
 * ```ts
 * import { Ascii, ParseError, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const item = Ascii.digit1.pipe(Parser.resumeAfter(Token.takeTill(",")))
 * const input = "1,x,y"
 * const { errors } = Parser.parseRecoverable(Parser.separated(item, Token.literal(",")), input)
 * ParseError.renderReports(input, errors.map((error) => ParseError.report(error)), {
 *   style: (role, text) => (role === "error" ? `\u001b[31m${text}\u001b[39m` : text)
 * })
 * ```
 *
 * @since 0.9.0
 * @category reports
 */
export const renderReports = (input: Input, reports: ReadonlyArray<Report>, options?: RenderOptions): string => {
  const encoding =
    input instanceof Uint8Array
      ? reports.map(({ error }) => sources.get(error)?.encoding).find(Predicate.isNotUndefined)
      : undefined
  const source: Source = { input, encoding }
  const index = diagnostics.indexLines(input, encoding)
  const layout: diagnostics.Layout = {
    style: options?.style ?? ((_, text) => text),
    tabWidth: Math.max(1, Math.trunc(options?.tabWidth ?? 4)),
    window: Math.max(0, Math.trunc(options?.window ?? SnippetWindow))
  }
  return reports.map((report) => renderReport(source, index, report, layout).join("\n")).join("\n\n")
}

const renderReport = (
  source: Source,
  index: diagnostics.Index | undefined,
  { error, notes, secondary }: Report,
  layout: diagnostics.Layout
): Array<string> => {
  const { style } = layout
  const { offset } = error
  // Without an index, only the offset is shown
  const position = index === undefined ? { line: 1, column: offset + 1 } : diagnostics.lineColumnAt(index, offset)
  const lines = [style("error", heading(offset, position, source))]
  const what = details(error, source)
  // The context has its own labels when it was asked for
  const context = Array.isReadonlyArrayEmpty(secondary) ? contextLines(error) : []
  if (index === undefined) {
    lines.push(
      ...renderSnippet(source.input, offset, undefined, 1),
      ...secondary.map((label) => style("label", `${label.message} (offset ${label.offset})`)),
      ...context,
      ...what.map((line) => style("error", line))
    )
  } else {
    const marks: Array<diagnostics.Mark> = secondary.map((label) => ({
      role: "label",
      offset: label.offset,
      text: label.message
    }))
    marks.push({ role: "error", offset, text: what.join("\n") })
    lines.push(...diagnostics.snippet(index, marks, layout), ...context)
  }
  for (const note of notes) lines.push(style("note", `  = note: ${note.replaceAll("\n", "\n    ")}`))
  return lines
}

// -----------------------------------------------------------------------------
// Language Server Protocol
// -----------------------------------------------------------------------------

/**
 * How an LSP client and server count `character`s: the protocol's
 * [`PositionEncodingKind`](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#positionEncodingKind).
 *
 * @since 0.9.0
 * @category lsp
 */
export type PositionEncoding = "utf-8" | "utf-16" | "utf-32"

/**
 * A 0-based line, and the `character` on it in the negotiated encoding.
 *
 * @since 0.9.0
 * @category lsp
 */
export interface LspPosition {
  readonly line: number
  readonly character: number
}

/**
 * @since 0.9.0
 * @category lsp
 */
export interface LspRange {
  readonly start: LspPosition
  readonly end: LspPosition
}

/**
 * A [`Diagnostic`](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#diagnostic)
 * as the protocol has it on the wire, so what is absent is left out rather
 * than an `Option`.
 *
 * @since 0.9.0
 * @category lsp
 */
export interface LspDiagnostic {
  readonly range: LspRange
  /** `DiagnosticSeverity.Error`. */
  readonly severity: 1
  readonly source?: string
  readonly message: string
  readonly relatedInformation?: ReadonlyArray<{
    readonly location: { readonly uri: string; readonly range: LspRange }
    readonly message: string
  }>
}

/**
 * Options for {@link toLspDiagnostic}.
 *
 * @since 0.9.0
 * @category lsp
 */
export interface LspOptions {
  /** The negotiated position encoding: `"utf-16"`, the protocol's default, unless given. */
  readonly encoding?: PositionEncoding
  /** The name shown with the diagnostic, such as the language's. */
  readonly source?: string
  /**
   * The document's URI. With it, the context labels become
   * `relatedInformation` pointing at where each began; without it, they are
   * lines of the message.
   */
  readonly uri?: string
}

/**
 * Converts an error to an LSP `Diagnostic`. The range is the character at
 * the failure, or empty at the end of a line or of the input. Lines end
 * where the protocol says they do: at `\n`, `\r\n` or a lone `\r`.
 *
 * For input that isn't text (bytes no `Text` parser read, token arrays) the
 * line is 0 and the character is the offset. A decoded error has only its
 * `position`, whose column counts code points as `"utf-32"` does. For all
 * the errors of a syntax tree, `Syntax.lspDiagnostics` reads the input once.
 *
 * @example
 * ```ts
 * import { Option, Result } from "effect"
 * import { ParseError, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const error = Result.getFailure(Parser.parse(Parser.seq(Token.literal("😀"), Token.literal("!")), "😀?"))
 * Option.map(error, (error) => ParseError.toLspDiagnostic(error, { source: "demo" }))
 * // Option.some({
 * //   range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } },
 * //   severity: 1,
 * //   source: "demo",
 * //   message: 'expected "!", found "?"'
 * // })
 * ```
 *
 * @since 0.9.0
 * @category lsp
 */
export const toLspDiagnostic = (error: ParseError<unknown>, options?: LspOptions): LspDiagnostic =>
  lspDiagnostic(error, lspIndex(sources.get(error), options), options)

/**
 * {@link toLspDiagnostic} for errors that share one input.
 *
 * @internal
 */
export const toLspDiagnostics = (
  errors: ReadonlyArray<ParseError<unknown>>,
  options: LspOptions | undefined
): ReadonlyArray<LspDiagnostic> => {
  const [first] = errors
  if (first === undefined) return []
  const index = lspIndex(sources.get(first), options)
  return errors.map((error) => lspDiagnostic(error, index, options))
}

const lspIndex = (source: Source | undefined, options: LspOptions | undefined): diagnostics.Index | undefined =>
  source === undefined
    ? undefined
    : diagnostics.indexText(source.input, source.encoding, diagnostics.codeUnits[options?.encoding ?? "utf-16"], true)

const lspDiagnostic = (
  error: ParseError<unknown>,
  index: diagnostics.Index | undefined,
  options: LspOptions | undefined
): LspDiagnostic => {
  const uri = options?.uri
  const frames = uri === undefined ? [] : contextFrames(error)
  const rangeAt = (offset: number): LspRange =>
    index === undefined ? characterRange(0, offset) : diagnostics.rangeAt(index, offset)
  const { column, line } = error.position
  const context = Array.isReadonlyArrayEmpty(frames) ? contextLines(error) : []
  const diagnostic: Types.Mutable<LspDiagnostic> = {
    range: index === undefined ? characterRange(line - 1, column - 1) : rangeAt(error.offset),
    severity: 1,
    message: [...context, ...details(error, sources.get(error))].join("\n")
  }
  if (options?.source !== undefined) diagnostic.source = options.source
  if (uri !== undefined && Array.isReadonlyArrayNonEmpty(frames)) {
    diagnostic.relatedInformation = frames.map(({ label, start }) => ({
      location: { uri, range: rangeAt(start) },
      message: whileParsing(label)
    }))
  }
  return diagnostic
}

const characterRange = (line: number, character: number): LspRange => ({
  start: { line, character },
  end: { line, character: character + 1 }
})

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
import * as Arr from "effect/Array"
import * as P from "effect/Predicate"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { Encoding } from "./Encoding.js"
import type { ErrMode, Failure, Input } from "./Input.js"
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
 * @since 0.1.0
 * @category models
 */
export type ErrorKind =
  | "Alpha"
  | "AlphaNumeric"
  | "Alt"
  | "Assert"
  | "Bits"
  | "Complete"
  | "CrLf"
  | "Digit"
  | "Dispatch"
  | "Eof"
  | "Escaped"
  | "Fail"
  | "Float"
  | "HexDigit"
  | "Incomplete"
  | "LeftRecursion"
  | "LineEnding"
  | "Literal"
  | "Many"
  | "MultiSpace"
  | "NoneOf"
  | "Not"
  | "OctDigit"
  | "OneOf"
  | "Permutation"
  | "Separated"
  | "Slice"
  | "Space"
  | "Take"
  | "TakeUntil"
  | "TakeWhile"
  | "Token"
  | "TooDeep"
  | "Verify"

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

/** The kinds a {@link ParseError} can have, for its schema. */
const errorKinds: ReadonlyArray<ErrorKind> = [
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
]

/**
 * The schema of a {@link LineColumn}.
 *
 * @since 0.7.0
 * @category schemas
 */
export const LineColumn = /*#__PURE__*/ Schema.Struct({ line: Schema.Int, column: Schema.Int })

/**
 * The input of each error built by {@link fromFailure}, and its encoding.
 * Held beside the error rather than on it, so that nothing that walks the
 * error (its own keys, enumerable or not, the arguments the base class
 * keeps for `toJSON`, or the schema) can reach the input.
 */
const sources = /*#__PURE__*/ new WeakMap<
  ParseError<unknown>,
  { readonly input: Input; readonly encoding: Encoding<Uint8Array> | undefined }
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
    kind: /*#__PURE__*/ Schema.Literals(errorKinds),
    /** How the error propagated before parsing stopped. */
    mode: /*#__PURE__*/ Schema.Literals(["Backtrack", "Cut", "Incomplete"]),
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
export const isParseError = (u: unknown): u is ParseError<unknown> => P.isObjectOrArray(u) && TypeId in u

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
  sources.set(error, { input, encoding: input instanceof Uint8Array ? encoding : undefined })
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
  if (!P.isString(input)) return { line: 1, column: offset + 1 }
  let line = 1
  let lineStart = 0
  for (let i = 0; i < offset && i < input.length; i++) {
    if (input.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: codePointCount(input, lineStart, Math.min(offset, input.length)) + 1 }
}

const codePointCount = (s: string, start: number, end: number): number => {
  let n = 0
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < end) {
      const d = s.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) i++
    }
    n++
  }
  return n
}

/**
 * Formats a list of expectations: `a`, `a or b`, `a, b or c`.
 *
 * @since 0.1.0
 * @category utils
 */
export const formatExpected = (expected: ReadonlyArray<string>): string => {
  if (Arr.isReadonlyArrayEmpty(expected)) return ""
  if (expected.length === 1) return arrayAt(expected, 0)
  return `${expected.slice(0, -1).join(", ")} or ${arrayAt(expected, expected.length - 1)}`
}

const hexBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => `0x${b.toString(16).padStart(2, "0")}`).join(" ")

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
  if (P.isString(input)) {
    const cp = input.codePointAt(offset) ?? Number.NaN
    return JSON.stringify(String.fromCodePoint(cp))
  }
  if (input instanceof Uint8Array) {
    return `0x${byteAt(input, offset).toString(16).padStart(2, "0")}`
  }
  return inspectToken(input[offset])
}

/** @internal */
export const inspectToken = (u: unknown): string => {
  if (P.isString(u)) return JSON.stringify(u)
  if (P.isObjectOrArray(u)) {
    // `JSON.stringify` throws on cycles and `BigInt`s. Fall back to what
    // `String` gives an array (its elements joined) or an object's tag
    // (`[object Map]`), never a user `toString` that might throw in turn.
    return Result.getOrElse(
      Result.try(() => JSON.stringify(u)),
      () => (Array.isArray(u) ? u.join(",") : Object.prototype.toString.call(u))
    )
  }
  return String(u)
}

const causeMessage = (cause: unknown): string | undefined => {
  if (cause === undefined) return undefined
  if (P.isString(cause)) return cause
  // An `Error`'s message, or any other object's string `message`
  if (P.isObjectOrArray(cause) && "message" in cause && P.isString(cause.message)) {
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

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff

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
    const ring = new Array<number>(SnippetWindow)
    let before = 0
    let lineStart = 0
    let after = 0
    let end = input.length
    let cutEnd = false
    text.walk(encoding, input, 0, input.length, (cp, i, w) => {
      if (i < offset) {
        if (cp === 10) {
          before = 0
          lineStart = i + w
        } else {
          ring[before % SnippetWindow] = i
          before++
        }
        return
      }
      if (cp === 10) {
        end = i
        return false
      }
      if (after === SnippetWindow) {
        end = i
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
  if (P.isString(input)) {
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
    for (let i = start; i < end; i++) bytes.push(byteAt(input, i).toString(16).padStart(2, "0"))
    const caret = (offset - start) * 3
    return [`${start.toString(16).padStart(8, "0")} | ${bytes.join(" ")}`, `${" ".repeat(8)} | ${" ".repeat(caret)}^`]
  }
  return []
}

/** The first line of a message: where the failure is. */
const heading = (error: ParseError<unknown>): string => {
  const { offset } = error
  const source = sources.get(error)
  const input = source?.input
  const encoding = source?.encoding
  if (P.isString(input)) return `Parse error at line ${error.position.line}, column ${error.position.column}:`
  if (input === undefined || encoding !== undefined) {
    const { column, line } = error.position
    return `Parse error at line ${line}, column ${column} (${input === undefined ? "offset" : "byte"} ${offset}):`
  }
  return `Parse error at offset ${offset}:`
}

/** What was found at the failure, if the input is at hand. */
const found = (error: ParseError<unknown>): string | undefined => {
  const source = sources.get(error)
  return source === undefined ? undefined : describeFound(source.input, error.offset, source.encoding)
}

/** The last line of a message: what was expected, or what was found. */
const outcome = (error: ParseError<unknown>, cause: string | undefined): string | undefined => {
  if (error.mode === "Incomplete") return "unexpected end of input (incomplete)"
  const what = found(error)
  if (Arr.isReadonlyArrayNonEmpty(error.expected)) {
    const expected = `expected ${formatExpected(error.expected)}`
    return what === undefined ? expected : `${expected}, found ${what}`
  }
  if (cause !== undefined || Option.isSome(error.description)) return undefined
  return `unexpected ${what ?? "input"} (${error.kind})`
}

const render = (error: ParseError<unknown>): string => {
  const source = sources.get(error)
  const lines: Array<string> = [heading(error)]
  if (source !== undefined) {
    lines.push(...renderSnippet(source.input, error.offset, source.encoding, error.position.line))
  }
  for (let i = error.context.length - 1; i >= 0; i--) {
    lines.push(`while parsing ${error.context[i]}`)
  }
  const cause = causeMessage(Option.getOrUndefined(error.cause))
  if (cause !== undefined) lines.push(cause)
  if (Option.isSome(error.description)) lines.push(error.description.value)
  const last = outcome(error, cause)
  if (last !== undefined) lines.push(last)
  return lines.join("\n")
}

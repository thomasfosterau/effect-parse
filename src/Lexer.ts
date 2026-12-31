/**
 * Whitespace, comments, lexemes and indentation, after megaparsec's
 * [`Text.Megaparsec.Char.Lexer`](https://hackage.haskell.org/package/megaparsec/docs/Text-Megaparsec-Char-Lexer.html).
 *
 * A grammar describes once what may separate its tokens, its *space
 * consumer* ({@link space}), and gives it to the rest of this module.
 * {@link lexeme} and {@link symbol} build tokens that skip the space after
 * them, so only the start of the input needs skipping by hand:
 *
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const sc = Lexer.space({
 *   whitespace: Ascii.multispace1,
 *   lineComment: Lexer.lineComment("//"),
 *   blockComment: Lexer.blockComment("/*", "*\/", { nested: true })
 * })
 * const symbol = Lexer.symbol(sc)
 * const integer = Lexer.lexeme(sc)(Ascii.decInt)
 * const list = Parser.delimited(symbol("["), Parser.separated(integer, symbol(",")), symbol("]"))
 * Parser.parse(Parser.preceded(sc, list), "[1, 2 /* two *\/, 3] // done") // Result.succeed([1, 2, 3])
 * ```
 *
 * Layout-sensitive grammars use {@link indentBlock} for a header with an
 * indented block below it, {@link lineFold} for a construct continued on
 * indented lines, and {@link column} and {@link indentGuard} for the rest.
 * They usually need two space consumers: one that skips newlines, for the
 * layout functions, and one that doesn't, for the tokens within a line.
 *
 * @since 0.9.0
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { Encoding } from "./Encoding.js"
import type { ErrMode, Input, State } from "./Input.js"
import { Fail } from "./Input.js"
import { withoutStack } from "./ParseError.js"
import * as Parser from "./Parser.js"
import * as Token from "./Token.js"
import { numberAt } from "./internal/array.js"
import { Key } from "./internal/key.js"
import { checkCount } from "./internal/node.js"
import * as Resume from "./internal/resume.js"
import * as text from "./internal/text.js"
import { describeLiteral } from "./internal/tokens.js"

// -----------------------------------------------------------------------------
// White space
// -----------------------------------------------------------------------------

/**
 * What {@link space} skips.
 *
 * @since 0.9.0
 * @category models
 */
export interface SpaceOptions<out E = never, out R = never, in I extends Input = string> {
  /** One run of white space. It must consume something: `Ascii.multispace1`, not `multispace0`. */
  readonly whitespace: Parser.Parser<unknown, E, R, I>
  /** See {@link lineComment}. */
  readonly lineComment?: Parser.Parser<unknown, E, R, I>
  /** See {@link blockComment}. */
  readonly blockComment?: Parser.Parser<unknown, E, R, I>
}

/**
 * A space consumer: skips any amount of white space and comments, including
 * none. It is quiet (see `Parser.quiet`), so what it would have skipped is
 * never listed among what an error expected.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer } from "@thomasfosterau/effect-parse"
 *
 * // Spaces, tabs, newlines and shell comments
 * const scn = Lexer.space({ whitespace: Ascii.multispace1, lineComment: Lexer.lineComment("#") })
 * // The same without newlines, for the tokens of a line
 * const sc = Lexer.space({ whitespace: Ascii.space1, lineComment: Lexer.lineComment("#") })
 * ```
 *
 * @since 0.9.0
 * @category white space
 */
export const space = <E, R, I extends Input>(options: SpaceOptions<E, R, I>): Parser.Parser<void, E, R, I> => {
  const skippers = [options.whitespace, options.lineComment, options.blockComment].filter(Predicate.isNotUndefined)
  const skipper = skippers.length === 1 ? options.whitespace : Parser.alt(...skippers)
  return Parser.quiet(Parser.asVoid(Parser.repeat(skipper))).pipe(Parser.named("space"))
}

type TextInput = string | Uint8Array

const checkDelimiter = (delimiter: TextInput, what: string): void => {
  if (text.isEmptyUnits(delimiter)) throw new RangeError(`invalid comment: its ${what} is empty`)
}

/**
 * The overloads of {@link lineComment}.
 *
 * @since 0.9.0
 * @category white space
 */
export interface LineCommentFn {
  (prefix: string): Parser.Parser<void, never, never, string>
  (prefix: Uint8Array): Parser.Parser<void, never, never, Uint8Array>
}

/**
 * A comment from `prefix` to the end of the line. The newline is left for
 * the white space around it, so a space consumer that doesn't skip newlines
 * stops at the end of the line.
 *
 * @example
 * ```ts
 * import { Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parsePeek(Lexer.lineComment("//"), "// one\ntwo") // Result.succeed(["\ntwo", undefined])
 * ```
 *
 * @since 0.9.0
 * @category white space
 */
export const lineComment: LineCommentFn = (prefix: any): Parser.Parser<void, never, never, any> => {
  checkDelimiter(prefix, "prefix")
  return Parser.asVoid(Parser.preceded(Token.literal(prefix), tillNewline))
}

/** On strings and bytes: a set given as a string matches its ASCII characters in bytes too. */
const tillNewline: Parser.Parser<unknown, never, never, any> = /*#__PURE__*/ Token.takeTill("\n")

/**
 * The overloads of {@link blockComment}.
 *
 * @since 0.9.0
 * @category white space
 */
export interface BlockCommentFn {
  (open: string, close: string, options?: { readonly nested?: boolean }): Parser.Parser<void, never, never, string>
  (
    open: Uint8Array,
    close: Uint8Array,
    options?: { readonly nested?: boolean }
  ): Parser.Parser<void, never, never, Uint8Array>
}

/**
 * A comment between two delimiters. With `nested`, comments inside it are
 * matched too, so it ends at the `close` that balances its `open`; nesting
 * is counted, not recursive, so its depth is not limited.
 *
 * A comment that is never closed fails unrecoverably, at the end of the
 * input, rather than as an unexpected `open`.
 *
 * @example
 * ```ts
 * import { Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const comment = Lexer.blockComment("(*", "*)", { nested: true })
 * Parser.parsePeek(comment, "(* a (* b *) c *) d") // Result.succeed([" d", undefined])
 * ```
 *
 * @since 0.9.0
 * @category white space
 */
export const blockComment: BlockCommentFn = (
  open: any,
  close: any,
  options?: { readonly nested?: boolean }
): Parser.Parser<void, never, never, any> => {
  checkDelimiter(open, "opening delimiter")
  checkDelimiter(close, "closing delimiter")
  const start = Token.literal(open)
  const end = Token.literal(close)
  if (options?.nested !== true) {
    return Parser.asVoid(Parser.preceded(start, Parser.cut(Parser.preceded(Token.takeUntil(close), end))))
  }
  const skip = Token.takeUntilAny([open, close])
  const unterminated = [describeLiteral(close)]
  return Parser.combinator(
    [start, end, skip],
    ([startStep, endStep, skipStep]) =>
      (state): void | Fail => {
        if (startStep(state) === Fail) return Fail
        let depth = 1
        while (depth > 0) {
          if (skipStep(state) === Fail) {
            return state.mode === "Incomplete" ? Fail : state.cut("TakeUntil", unterminated, state.end)
          }
          // One of them is here; if both are, the comment ends
          if (endStep(state) !== Fail) depth--
          else if (startStep(state) !== Fail) depth++
          else return Fail
        }
      },
    "blockComment"
  )
}

// -----------------------------------------------------------------------------
// Lexemes
// -----------------------------------------------------------------------------

/**
 * Makes a token parser skip the space after it. `sc` must be able to match
 * nothing, as {@link space} does.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const lexeme = Lexer.lexeme(Lexer.space({ whitespace: Ascii.multispace1 }))
 * const word = lexeme(Ascii.alpha1)
 * Parser.parse(Parser.repeat(word), "a few words ") // Result.succeed(["a", "few", "words"])
 * ```
 *
 * @since 0.9.0
 * @category lexemes
 */
export const lexeme =
  <E2, R2, I2 extends Input>(sc: Parser.Parser<unknown, E2, R2, I2>) =>
  <A, E, R, I extends Input>(self: Parser.Parser<A, E, R, I>): Parser.Parser<A, E | E2, R | R2, I & I2> =>
    Parser.terminated(self, sc)

/**
 * The literals {@link symbol} makes, as those of `Token.literal`.
 *
 * @since 0.9.0
 * @category lexemes
 */
export interface SymbolFn<out E, out R, in I extends Input> {
  <const L extends string>(literal: L): Parser.Parser<L, E, R, I & string>
  (literal: Uint8Array): Parser.Parser<Uint8Array, E, R, I & Uint8Array>
}

/**
 * A parser of literals that skips the space after them: {@link lexeme} of
 * `Token.literal`.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const sc = Lexer.space({ whitespace: Ascii.multispace1 })
 * const symbol = Lexer.symbol(sc)
 * const parens = Parser.delimited(symbol("("), Lexer.lexeme(sc)(Ascii.decInt), symbol(")"))
 * Parser.parse(parens, "( 1 ) ") // Result.succeed(1)
 * ```
 *
 * @since 0.9.0
 * @category lexemes
 */
export const symbol = <E, R, I extends Input>(sc: Parser.Parser<unknown, E, R, I>): SymbolFn<E, R, I> => {
  const skipping = lexeme(sc)
  return (literal: any): Parser.Parser<any, E, R, any> => skipping(Token.literal(literal))
}

/**
 * The overloads of {@link signed}.
 *
 * @since 0.9.0
 * @category lexemes
 */
export interface SignedFn {
  <E2, R2, I2 extends Input, E, R, I extends Input>(
    sc: Parser.Parser<unknown, E2, R2, I2>,
    self: Parser.Parser<number, E, R, I>
  ): Parser.Parser<number, E | E2, R | R2, I & I2>
  <E2, R2, I2 extends Input, E, R, I extends Input>(
    sc: Parser.Parser<unknown, E2, R2, I2>,
    self: Parser.Parser<bigint, E, R, I>
  ): Parser.Parser<bigint, E | E2, R | R2, I & I2>
}

/**
 * A number with an optional `+` or `-` before it, and space allowed between
 * the two. The number's own parser should be unsigned (`Ascii.decUint`, not
 * `Ascii.decInt`), or it takes a second sign.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const sc = Lexer.space({ whitespace: Ascii.multispace1 })
 * const integer = Lexer.lexeme(sc)(Lexer.signed(sc, Ascii.decUint))
 * Parser.parse(integer, "- 12 ") // Result.succeed(-12)
 * ```
 *
 * @since 0.9.0
 * @category lexemes
 */
export const signed: SignedFn = (
  sc: Parser.Parser<unknown, any, any, any>,
  self: Parser.Parser<any, any, any, any>
): Parser.Parser<any, any, any, any> => {
  const minus = Parser.alt(Token.literal("-").pipe(Parser.as(true)), Token.literal("+").pipe(Parser.as(false)))
  return Parser.zipWith(Parser.optional(lexeme(sc)(minus)), self, (negative, node) =>
    negative === true ? -node : node
  )
}

// -----------------------------------------------------------------------------
// Columns
// -----------------------------------------------------------------------------

/**
 * How {@link column} and the layout parsers count columns.
 *
 * @since 0.9.0
 * @category models
 */
export interface ColumnOptions {
  /**
   * How far apart tab stops are: a tab moves to the next column that is one
   * more than a multiple of it. Defaults to 1, where a tab is one column
   * like any other character, as in the columns of a `ParseError`.
   */
  readonly tabWidth?: number
  /** The encoding of byte input. Defaults to UTF-8; string input ignores it. */
  readonly encoding?: Encoding<Uint8Array>
}

/**
 * How to count columns. It is also the key under which a state remembers
 * the last column counted, as `[offset, column, start of the line]`: a line
 * is read once, not once per token.
 */
class Columns {
  readonly tabWidth: number
  readonly encoding: Encoding<any>
  constructor(options: ColumnOptions | undefined) {
    this.tabWidth = checkCount(options?.tabWidth ?? 1, "tabWidth")
    if (this.tabWidth === 0) throw new RangeError("invalid tabWidth: expected a positive integer, got 0")
    this.encoding = options?.encoding ?? text.utf8
  }
}

const defaultColumns = /*#__PURE__*/ new Columns(undefined)

const columnsOf = (options: ColumnOptions | undefined): Columns =>
  options === undefined ? defaultColumns : new Columns(options)

/** The start of the line of the latest {@link columnAt}, kept here to avoid allocating. */
let lineStart = 0

/** The 1-based column of the cursor; {@link lineStart} is where its line starts. */
const columnAt = (state: State<any>, columns: Columns): number => {
  const pos = state.pos
  const input: TextInput = state.input
  const encoding: Encoding<any> = Predicate.isString(input) ? text.string : columns.encoding
  const { unit } = encoding
  const searches = (state.searches ??= new Map())
  let last = searches.get(columns)
  if (last === undefined) searches.set(columns, (last = [0, 1, 0]))
  // Count on from the last column counted, or from its line's start, unless a newline comes first
  let from = 0
  let column = 1
  let line = 0
  if (pos >= numberAt(last, 2)) {
    line = numberAt(last, 2)
    from = line
    if (pos >= numberAt(last, 0)) {
      from = numberAt(last, 0)
      column = numberAt(last, 1)
    }
  }
  let start = pos
  while (start > from && encoding.decode(input, start - unit, pos) !== 10) start -= unit
  if (start > from) {
    column = 1
    line = start
  }
  text.walk(encoding, input, start, pos, (cp) => {
    column += cp === 9 ? columns.tabWidth - ((column - 1) % columns.tabWidth) : 1
  })
  last[0] = pos
  last[1] = column
  last[2] = line
  lineStart = line
  // The newline before the line was read too, or, on the first line, that there is none
  state.syntax?.readBack(line - unit)
  return column
}

/**
 * The 1-based column of the current offset, in code points: that of
 * `ParseError.lineColumn`, unless `tabWidth` says otherwise. It consumes
 * nothing.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parse(Parser.preceded(Ascii.multispace0, Lexer.column), "\n  ") // Result.succeed(3)
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const column: Parser.Parser<number, never, never, TextInput> = /*#__PURE__*/ Parser.described(
  (state: State<TextInput>) => columnAt(state, defaultColumns),
  "column",
  { _tag: "Combinator", parsers: [], build: () => (state) => columnAt(state, defaultColumns) }
)

/**
 * {@link column}, counted as `options` says.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const column = Lexer.columnWith({ tabWidth: 8 })
 * Parser.parse(Parser.preceded(Ascii.space0, column), "\t") // Result.succeed(9)
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const columnWith = (options: ColumnOptions): Parser.Parser<number, never, never, TextInput> => {
  const columns = columnsOf(options)
  const step = (state: State<any>) => columnAt(state, columns)
  return Parser.described(step, "column", { _tag: "Combinator", parsers: [], build: () => step })
}

// -----------------------------------------------------------------------------
// Indentation
// -----------------------------------------------------------------------------

/**
 * How a column must compare with a reference column: less than, equal to or
 * greater than it.
 *
 * @since 0.9.0
 * @category models
 */
export type Ordering = "lt" | "eq" | "gt"

const orderings: Readonly<Record<Ordering, string>> = { lt: "less than", eq: "equal to", gt: "greater than" }

/**
 * The cause of a layout parser's failure: the column `actual` should have
 * compared with `reference` as `ordering` says.
 *
 * @example
 * ```ts
 * import { Option, Result } from "effect"
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const result = Parser.parse(Lexer.nonIndented(Ascii.multispace0, Ascii.alpha1), "  a")
 * if (Result.isFailure(result) && Option.isSome(result.failure.cause)) {
 *   result.failure.cause.value.actual // 3
 * }
 * ```
 *
 * @since 0.9.0
 * @category errors
 */
export class IncorrectIndent
  extends /*#__PURE__*/ Schema.TaggedError<IncorrectIndent, { readonly IncorrectIndent: unique symbol }>()(
    "IncorrectIndent",
    {
      /** How `actual` should have compared with `reference`. */
      ordering: /*#__PURE__*/ Schema.Literals(["lt", "eq", "gt"]),
      /** The column it was compared with. */
      reference: Schema.Int,
      /** The column found. */
      actual: Schema.Int
    }
  )
{
  override get message(): string {
    return `incorrect indentation: column ${this.actual} should be ${orderings[this.ordering]} ${this.reference}`
  }
}

const incorrect = (state: State<any>, mode: ErrMode, ordering: Ordering, reference: number, actual: number): Fail => {
  if (state.compiledRun) {
    state.mode = mode
    return Fail
  }
  return state.failCause(
    mode,
    "Verify",
    withoutStack(() => new IncorrectIndent({ ordering, reference, actual }))
  )
}

const compares = (ordering: Ordering, column: number, reference: number): boolean =>
  ordering === "eq" ? column === reference : ordering === "gt" ? column > reference : column < reference

/**
 * Skips space, then checks the column it stops at against `reference`,
 * returning it. Fails recoverably, with an {@link IncorrectIndent} cause,
 * when it doesn't compare as `ordering` says.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const indented = Parser.preceded(Lexer.indentGuard(Ascii.multispace0, "gt", 1), Ascii.alpha1)
 * Parser.parse(indented, "\n  a") // Result.succeed("a")
 * Parser.parse(indented, "\na") // Result.fail: incorrect indentation: column 1 should be greater than 1
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const indentGuard = <E, R, I extends TextInput>(
  sc: Parser.Parser<unknown, E, R, I>,
  ordering: Ordering,
  reference: number,
  options?: ColumnOptions
): Parser.Parser<number, E | IncorrectIndent, R, I> => {
  const columns = columnsOf(options)
  return Parser.combinator(
    [sc],
    ([skip]) =>
      (state) => {
        if (skip(state) === Fail) return Fail
        const actual = columnAt(state, columns)
        return compares(ordering, actual, reference)
          ? actual
          : incorrect(state, "Backtrack", ordering, reference, actual)
      },
    "indentGuard"
  )
}

/**
 * Skips space, then runs a parser that must start in column 1, such as a
 * top-level declaration.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const declaration = Lexer.nonIndented(Ascii.multispace0, Ascii.alpha1)
 * Parser.parse(declaration, "\n\na") // Result.succeed("a")
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const nonIndented = <E2, R2, I2 extends TextInput, A, E, R, I extends Input>(
  sc: Parser.Parser<unknown, E2, R2, I2>,
  self: Parser.Parser<A, E, R, I>,
  options?: ColumnOptions
): Parser.Parser<A, E | E2 | IncorrectIndent, R | R2, I & I2> =>
  Parser.preceded(indentGuard(sc, "eq", 1, options), self)

/**
 * The options of {@link indentBlock}.
 *
 * @since 0.9.0
 * @category models
 */
export interface IndentBlockOptions extends ColumnOptions {
  /** Whether the header must be followed by at least one item. Defaults to `false`. */
  readonly required?: boolean
}

/** A block being parsed; also its checkpoint, when a streaming parse runs out of input. */
interface Block<A, B> {
  readonly header: A
  readonly reference: number
  readonly items: Array<B>
  /** The column of the items, or 0 before the first. */
  level: number
  /** Where the header, or the last item, starts. */
  start: number
  /** Where it ends. */
  end: number
}

/**
 * A header, then a block of items on the lines below it, each indented
 * further than the header and all in the same column. Returns the header's
 * output and the items'. An item can be a block itself, through
 * `Parser.suspend`.
 *
 * `sc` skips the space before the header and between items, so it must skip
 * newlines; the header and the item must not, or the lines after them are
 * taken for part of them. The block ends at the first token that is not
 * indented further than the header, which is where the parser stops, or
 * that is on the same line as the item before it.
 *
 * An indented line in another column than the items before it belongs to no
 * block, and fails unrecoverably, with an {@link IncorrectIndent} cause.
 * With `required`, a header with no items fails recoverably.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const block = Lexer.indentBlock(
 *   Ascii.multispace0,
 *   Parser.terminated(Ascii.alpha1, Token.literal(":")),
 *   Ascii.alpha1
 * )
 * Parser.parse(block, "fruit:\n  apple\n  pear\n") // Result.succeed(["fruit", ["apple", "pear"]])
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const indentBlock = <E3, R3, I3 extends TextInput, A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
  sc: Parser.Parser<unknown, E3, R3, I3>,
  header: Parser.Parser<A, E, R, I>,
  item: Parser.Parser<B, E2, R2, I2>,
  options?: IndentBlockOptions
): Parser.Parser<[header: A, items: Array<B>], E | E2 | E3 | IncorrectIndent, R | R2 | R3, I & I2 & I3> => {
  const columns = columnsOf(options)
  const required = options?.required === true
  const key = new Key()

  /** Skips space and parses the header. */
  const open = (
    state: State<any>,
    skip: (state: State<any>) => unknown,
    headerStep: (state: State<any>) => A | Fail
  ): Block<A, B> | Fail => {
    if (skip(state) === Fail) return Fail
    const start = state.pos
    const reference = columnAt(state, columns)
    const headerStepResult = headerStep(state)
    return headerStepResult === Fail
      ? Fail
      : { header: headerStepResult, reference, items: [], level: 0, start, end: state.pos }
  }

  /**
   * Skips to the next item: whether there is one, or `Fail`. The cursor is
   * left at the token after the space.
   */
  const next = (state: State<any>, skip: (state: State<any>) => unknown, block: Block<A, B>): boolean | Fail => {
    if (skip(state) === Fail) return Fail
    // More input might be another item
    if (state.pos >= state.end) return state.partial ? state.incomplete(1) : false
    const actual = columnAt(state, columns)
    if (actual <= block.reference || lineStart <= block.start) return false
    if (block.level === 0) block.level = actual
    return actual === block.level ? true : incorrect(state, "Cut", "eq", block.level, actual)
  }

  /** Parses the items that are left. */
  const fill = (
    state: State<any>,
    skip: (state: State<any>) => unknown,
    itemStep: (state: State<any>) => B | Fail,
    block: Block<A, B>
  ): Fail | undefined => {
    while (true) {
      const more = next(state, skip, block)
      if (more === Fail) return Fail
      if (!more) return undefined
      const start = state.pos
      const itemStepResult = itemStep(state)
      if (itemStepResult === Fail) return Fail
      block.items.push(itemStepResult)
      block.start = start
      block.end = state.pos
    }
  }

  /** Fails a block that has no items, at the token where the first should be. */
  const missing = (state: State<any>, block: Block<A, B>): Fail => {
    if (state.pos < state.end) {
      const actual = columnAt(state, columns)
      if (actual <= block.reference) return incorrect(state, "Backtrack", "gt", block.reference, actual)
    }
    return state.backtrack("Verify", expectedBlock)
  }

  return sequential([sc, header, item], ([skip, headerStep, itemStep]) => (state) => {
    const entry = state.pos
    // SAFETY: `key` belongs to this parser, which saves only its blocks and, through `Resume.done`, its results
    const saved = Resume.take(state, key, entry) as Block<A, B> | Resume.Done | undefined
    if (saved instanceof Resume.Done) {
      // SAFETY: a `Done` under `key` holds the result given to `Resume.done` below
      return Resume.restore(state, saved) as [A, Array<B>]
    }
    if (saved !== undefined) state.pos = saved.end
    const block = saved ?? open(state, skip, headerStep)
    if (block === Fail) return Fail
    if (fill(state, skip, itemStep, block) === Fail) {
      if (state.mode === "Incomplete") Resume.save(state, key, entry, block)
      return Fail
    }
    if (required && Array.isArrayEmpty(block.items)) return missing(state, block)
    return Resume.done(state, key, entry, saved !== undefined, [block.header, block.items])
  })
}

const expectedBlock = ["indented block"]

/**
 * `Parser.combinator` for parsers that run in order, each from where the one
 * before it stopped, so that only the first is at the start of the input
 * (see `internal/leftmost.ts`).
 */
const sequential = <const Ps extends ReadonlyArray<Parser.Parser.Any>, A, E>(
  parsers: Ps,
  build: (steps: Parser.Parser.Steps<Ps>) => (state: State<any>) => A | Fail
): Parser.Parser<A, E, any, any> => {
  const untyped = (steps: ReadonlyArray<(state: State<any>) => unknown>) =>
    // SAFETY: `steps` holds each parser's step, or an equivalent compiled step, in order
    build(steps as Parser.Parser.Steps<Ps>)
  return Parser.described(untyped(parsers.map((parser) => parser.step)), "layout", {
    _tag: "Combinator",
    parsers,
    build: untyped,
    sequential: true
  })
}

/**
 * A construct that continues on the lines below it for as long as they are
 * indented further than it starts. `transform` is given a space consumer to use
 * before each of the construct's tokens: it skips `sc`, then fails
 * recoverably, with an {@link IncorrectIndent} cause, at a token after the
 * first that is not indented further.
 *
 * `sc` must skip newlines. Use the space consumer before tokens, not after
 * them ({@link lexeme}): the space after the last one is followed by a token
 * of something else. It can match nothing, so it can't be the separator of
 * `Parser.separated`; repeat a token with the space before it instead. `transform`
 * is called once, when the parser is built.
 *
 * @example
 * ```ts
 * import { Ascii, Lexer, Parser } from "@thomasfosterau/effect-parse"
 *
 * const words = Lexer.lineFold(Ascii.multispace0, (sc) => Parser.repeat(Parser.preceded(sc, Ascii.alpha1)))
 * Parser.parsePeek(words, "one two\n  three\nfour") // Result.succeed(["\nfour", ["one", "two", "three"]])
 * ```
 *
 * @since 0.9.0
 * @category indentation
 */
export const lineFold = <E2, R2, I2 extends TextInput, A, E, R, I extends Input>(
  sc: Parser.Parser<unknown, E2, R2, I2>,
  transform: (sc: Parser.Parser<void, E2 | IncorrectIndent, R2, I2>) => Parser.Parser<A, E, R, I>,
  options?: ColumnOptions
): Parser.Parser<A, E | E2, R | R2, I & I2> => {
  const columns = columnsOf(options)
  // The fold that is running: where it starts and its column. Shared by the
  // interpreted and compiled steps, which may run inside one another.
  let start = 0
  let reference = 0
  const fold = Parser.combinator(
    [sc],
    ([skip]) =>
      (state): void | Fail => {
        if (skip(state) === Fail) return Fail
        const actual = columnAt(state, columns)
        state.syntax?.dependsOn(start)
        return actual > reference || state.pos === start
          ? undefined
          : incorrect(state, "Backtrack", "gt", reference, actual)
      },
    "lineFold"
  )
  return sequential([sc, transform(fold)], ([skip, body]) => (state) => {
    if (skip(state) === Fail) return Fail
    const outerStart = start
    const outerReference = reference
    start = state.pos
    reference = columnAt(state, columns)
    const bodyResult = body(state)
    start = outerStart
    reference = outerReference
    return bodyResult
  })
}

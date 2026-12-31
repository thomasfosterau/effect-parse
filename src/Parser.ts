/**
 * The `Parser` data type and its general-purpose combinators.
 *
 * A `Parser<A, E, R, I>` consumes input of type `I` and produces a value of
 * type `A`. It may fail with a `ParseError<E>`, where `E` is the type of
 * user supplied error causes, and it may require services `R` from an Effect
 * `Context`.
 *
 * Under the hood a parser is a function over a mutable cursor (`Input.State`),
 * as in winnow. Failure is cheap and backtracking is a matter of resetting an
 * offset. On the surface the API follows Effect's conventions: parsers are
 * pipeable, combinators are dual (data-first or data-last), and parsers can
 * be written with generators:
 *
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const point = Parser.gen(function*() {
 *   yield* Token.literal("(")
 *   const x = yield* Ascii.decInt
 *   yield* Token.literal(",")
 *   const y = yield* Ascii.decInt
 *   yield* Token.literal(")")
 *   return { x, y }
 * })
 *
 * Parser.parse(point, "(1,-2)") // Result.succeed({ x: 1, y: -2 })
 * ```
 *
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Array from "effect/Array"
import * as Equal from "effect/Equal"
import { dual } from "effect/Function"
import { NodeInspectSymbol } from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import type { Pipeable } from "effect/Pipeable"
import { pipeArguments } from "effect/Pipeable"
import * as Result from "effect/Result"
import type { Contravariant, Covariant, Simplify } from "effect/Types"
import type { ErrMode, Input, Slice, Source, TraceEvent } from "./Input.js"
import { Fail, Failure, mergeExpected, mergeFailures, mergeTiedFailures, State } from "./Input.js"
import type { ErrorKind } from "./ParseError.js"
import * as ParseError from "./ParseError.js"
import * as Registry from "./internal/compiler/registry.js"
import * as Entries from "./internal/entries.js"
import * as Leftmost from "./internal/leftmost.js"
import * as Recursion from "./internal/recursion.js"
import { Key } from "./internal/key.js"
import * as Resume from "./internal/resume.js"
import * as Run from "./internal/run.js"
import * as Stack from "./internal/stack.js"
import { TiedFailures } from "./internal/ties.js"
import { tupleStep } from "./internal/tuple.js"
import type { Node, NodeOf } from "./internal/node.js"
import { bounds, Defer as DeferSymbol, describedNode, labelOf, markNamed, NodeId } from "./internal/node.js"

import { at as arrayAt, recordAt } from "./internal/array.js"
// -----------------------------------------------------------------------------
// Models
// -----------------------------------------------------------------------------

/**
 * @since 0.1.0
 * @category type ids
 */
export const TypeId = "~effect-parse/Parser" as const

/**
 * A parser that consumes input of type `I`, producing a value of type `A`,
 * possibly failing with a user cause of type `E`, and requiring services `R`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Parser<out A, out E = never, out R = never, in I extends Input = string> extends Pipeable {
  readonly [TypeId]: Parser.Variance<A, E, R, I>
  /**
   * Runs one parsing step against a cursor. Returns the parsed value, or the
   * `Fail` sentinel after recording the failure on the state.
   *
   * Calling `step` directly is how custom combinators built with
   * {@link make} invoke other parsers.
   */
  readonly step: (state: State<I>) => A | Fail
  /** A human-readable name, used by `toString` and tracing. */
  readonly name: Option.Option<string>
  [Symbol.iterator](): ParserIterator<Parser<A, E, R, I>>
  /** Describes the parser: `Parser(<name>)`, or `Parser` when it has no name. */
  toString(): string
}

/**
 * The iterator used by `yield*` inside {@link gen}.
 *
 * @since 0.1.0
 * @category models
 */
export interface ParserIterator<P extends Parser.Any> {
  next(...args: ReadonlyArray<any>): IteratorResult<P, Parser.Success<P>>
}

/**
 * @since 0.1.0
 * @category models
 */
export declare namespace Parser {
  /**
   * @since 0.1.0
   */
  export interface Variance<A, E, R, I> {
    readonly _A: Covariant<A>
    readonly _E: Covariant<E>
    readonly _R: Covariant<R>
    readonly _I: Contravariant<I>
  }
  /**
   * Any parser.
   *
   * @since 0.1.0
   */
  export type Any = Parser<any, any, any, any>
  /**
   * The output type of a parser.
   *
   * @since 0.1.0
   */
  export type Success<P> = P extends Parser<infer A, infer _E, infer _R, infer _I> ? A : never
  /**
   * The user error type of a parser.
   *
   * @since 0.1.0
   */
  export type Error<P> = P extends Parser<infer _A, infer E, infer _R, infer _I> ? E : never
  /**
   * The services required by a parser.
   *
   * @since 0.1.0
   */
  export type Services<P> = P extends Parser<infer _A, infer _E, infer R, infer _I> ? R : never
  /**
   * The input accepted by a parser (or by every member of a union of
   * parsers).
   *
   * @since 0.1.0
   */
  export type InputOf<P> = [P] extends [never]
    ? Input
    : [P] extends [Parser<infer _A, infer _E, infer _R, infer I>]
      ? I
      : never
  /**
   * The steps {@link combinator}'s `build` receives: one per parser, in
   * order, each returning its parser's output or `Fail`.
   *
   * @since 0.5.0
   */
  export type Steps<Ps extends ReadonlyArray<Any>> = {
    readonly [K in keyof Ps]: (state: State<InputOf<Ps[number]>>) => Success<Ps[K]> | Fail
  }
}

/**
 * A repetition range, in the spirit of winnow's `impl Into<Range>`:
 *
 * - `n`: exactly `n` times
 * - `{ min, max }`: between `min` and `max` times (inclusive); `min`
 *   defaults to 0 and `max` to unbounded.
 *
 * A count and both bounds must be non-negative integers (`max` may be
 * `Infinity`) with `min <= max`. Every combinator that takes a range
 * throws a `RangeError` otherwise, when the parser is built: a range that
 * comes from data (a config file, a query parameter) is checked there,
 * whatever its static type says.
 *
 * @since 0.1.0
 * @category models
 */
export type Range = number | { readonly min?: number; readonly max?: number }

/**
 * The output of a repetition: a non-empty array when the range has a literal
 * positive minimum.
 *
 * @since 0.1.0
 * @category models
 */
export type Repeated<A, Rg> = Rg extends number
  ? number extends Rg
    ? Array<A>
    : Rg extends 0
      ? Array<A>
      : NonEmpty<A>
  : Rg extends { readonly min: infer M extends number }
    ? number extends M
      ? Array<A>
      : M extends 0
        ? Array<A>
        : NonEmpty<A>
    : Array<A>

type NonEmpty<A> = [A, ...Array<A>]

/**
 * A span of input offsets, `[start, end)`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Span {
  readonly start: number
  readonly end: number
}

// -----------------------------------------------------------------------------
// Internals
// -----------------------------------------------------------------------------

const variance: Parser.Variance<never, never, never, unknown> = {
  _A: (_) => _,
  _E: (_) => _,
  _R: (_) => _,
  _I: (_) => {}
}

/**
 * Yields its parser once, then returns the value sent back. It is its own
 * iterator result, updated in place: `yield*` reads each result before asking
 * for the next, and one object per `yield*` rather than three halves what a
 * `Parser.gen` body allocates.
 */
class SingleShotGen<T> {
  value: any = undefined
  done: boolean | undefined = undefined
  constructor(readonly self: T) {}
  next(value: any): IteratorResult<T, any> {
    if (this.done === undefined) {
      this.value = this.self
      this.done = false
    } else {
      this.value = value
      this.done = true
    }
    // SAFETY: `value` is the parser while `done` is false, and the completion value once it is true
    return this as IteratorResult<T, any>
  }
  return(value: any): IteratorResult<T, any> {
    return { value, done: true }
  }
  throw(entry: unknown): never {
    throw entry
  }
  [Symbol.iterator](): SingleShotGen<T> {
    return new SingleShotGen(this.self)
  }
}

class ParserImpl<A, E, R, I extends Input> implements Parser<A, E, R, I> {
  readonly [TypeId]: Parser.Variance<A, E, R, I> = variance
  /** The description used by the compiler; `undefined` for `Opaque`. */
  readonly [NodeId]: Node | undefined
  readonly name: Option.Option<string>
  constructor(
    readonly step: (state: State<I>) => A | Fail,
    name: string | undefined,
    node: Node | undefined
  ) {
    this.name = Option.fromUndefinedOr(name)
    this[NodeId] = node
  }
  pipe() {
    return pipeArguments(this, arguments)
  }
  [Symbol.iterator](): ParserIterator<Parser<A, E, R, I>> {
    return new SingleShotGen(this)
  }
  toString() {
    return Option.match(this.name, { onNone: () => "Parser", onSome: (name) => `Parser(${name})` })
  }
  toJSON() {
    return { _id: "Parser", name: Option.getOrUndefined(this.name) }
  }
  [NodeInspectSymbol]() {
    return this.toJSON()
  }
}

/**
 * Tests whether a value is a `Parser`.
 *
 * @since 0.1.0
 * @category guards
 */
export const isParser = (input: unknown): input is Parser<unknown, unknown, unknown, never> =>
  Predicate.isObjectOrArray(input) && TypeId in input

const isParserArg = (args: IArguments) => isParser(args[0])
const isTwoParserArgs = (args: IArguments) => isParser(args[0]) && isParser(args[1])

// -----------------------------------------------------------------------------
// Constructors
// -----------------------------------------------------------------------------

/**
 * Creates a parser from a step function over the mutable {@link State}
 * cursor. This is the escape hatch for writing low-level parsers, much like
 * passing a plain function as a parser in winnow.
 *
 * The step function must either return the parsed value, having advanced
 * `state.pos` past the consumed input, or return the result of one of
 * `state.backtrack`, `state.cut`, `state.incomplete`, ... to signal failure.
 * A step that moves the cursor backwards (to retry, or after a lookahead)
 * calls `state.rewind(offset)` rather than assigning `state.pos`.
 *
 * @example
 * ```ts
 * import { Parser } from "@thomasfosterau/effect-parse"
 *
 * // Parses a single ASCII uppercase letter
 * const upper = Parser.make<string>((state) => {
 *   const c = state.input.charCodeAt(state.pos)
 *   if (state.pos < state.end && c >= 65 && c <= 90) {
 *     state.pos++
 *     return String.fromCharCode(c)
 *   }
 *   return state.pos >= state.end
 *     ? state.eoi("Token", ["uppercase letter"], 1)
 *     : state.backtrack("Token", ["uppercase letter"])
 * })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = <A, E = never, R = never, I extends Input = string>(
  step: (state: State<I>) => A | Fail,
  name?: string
): Parser<A, E, R, I> => new ParserImpl(step, name, undefined)

/**
 * Creates a parser together with its description, used by the compiler.
 *
 * @internal
 */
export const described = <A, E = never, R = never, I extends Input = string>(
  step: (state: State<I>) => A | Fail,
  name: string | undefined,
  node: Node
): Parser<A, E, R, I> => new ParserImpl(step, name, node)

/**
 * Creates a combinator over `parsers` that compiles: `build` makes the
 * combinator's step from the parsers' steps. Write combinators with it
 * rather than with {@link make} when they run other parsers: a `make`
 * parser is opaque to the compilers, so in a compiled grammar it runs
 * interpreted, and so does every parser it runs. Interpreted, `build`
 * receives the parsers' own steps; compiled (see the `Compiler` module), it
 * receives their compiled steps, so the parsers inside compile with the
 * grammar.
 *
 * Each step runs its parser on the state it is given, as `Parser.run` does,
 * and returns the parser's output or `Fail`. The steps must run on the
 * combinator's own state (they are compiled for its input kind): a
 * combinator that runs a parser on another input, as {@link mapParser}
 * does, is written with `make`. `build` may be called more than once (once
 * interpreted, and once for each compiled build), so state its step shares
 * between calls belongs inside `build`.
 *
 * @example
 * ```ts
 * import { Ascii, Input, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * // One or more `item`s separated by `sep`, returning their count
 * const count = <A, B>(item: Parser.Parser<A>, sep: Parser.Parser<B>) =>
 *   Parser.combinator([item, sep], ([itemStep, sepStep]) => (state) => {
 *     if (itemStep(state) === Input.Fail) return Input.Fail
 *     let n = 1
 *     while (true) {
 *       const start = state.pos
 *       if (sepStep(state) === Input.Fail || itemStep(state) === Input.Fail) {
 *         if (state.mode !== "Backtrack") return Input.Fail
 *         state.rewind(start)
 *         return n
 *       }
 *       n++
 *     }
 *   })
 *
 * Parser.parse(count(Ascii.digit1, Token.literal(",")), "1,22,333") // Result.succeed(3)
 * ```
 *
 * @since 0.5.0
 * @category constructors
 */
export const combinator = <const Ps extends ReadonlyArray<Parser.Any>, A, E = never>(
  parsers: Ps,
  build: (steps: Parser.Steps<Ps>) => (state: State<Parser.InputOf<Ps[number]>>) => A | Fail,
  name?: string
): Parser<A, E | Parser.Error<Ps[number]>, Parser.Services<Ps[number]>, Parser.InputOf<Ps[number]>> => {
  const untyped = (steps: ReadonlyArray<(state: State<any>) => unknown>) =>
    // SAFETY: `steps` holds each parser's step (or, compiled, an equivalent
    // compiled step), in order, which returns that parser's output or `Fail`
    build(steps as Parser.Steps<Ps>)
  return described(untyped(parsers.map((parser) => parser.step)), name, { _tag: "Combinator", parsers, build: untyped })
}

/**
 * Gives a parser a name, used by `toString`, and by the `Grammar` module,
 * where a named parser is a rule of its grammar.
 *
 * @since 0.1.0
 * @category utils
 */
export const named: {
  (name: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I> =>
  markNamed(new ParserImpl<A, E, R, I>(self.step, name, describedNode(self)))
)

/**
 * A parser that consumes nothing and succeeds with the given value.
 *
 * @since 0.1.0
 * @category constructors
 */
export const succeed = <A>(value: A): Parser<A, never, never, Input> =>
  described(() => value, "succeed", { _tag: "Succeed", value })

/**
 * A parser that consumes nothing and succeeds with the result of a thunk.
 *
 * @since 0.1.0
 * @category constructors
 */
export const sync = <A>(evaluate: () => A): Parser<A, never, never, Input> =>
  described(() => evaluate(), "sync", { _tag: "Sync", evaluate })

/**
 * A parser that consumes nothing and succeeds with `undefined` (winnow's
 * `empty`, nom's `success(())`).
 *
 * @since 0.1.0
 * @category constructors
 */
export const empty: Parser<void, never, never, Input> = /*#__PURE__*/ described(() => undefined, "empty", {
  _tag: "Succeed",
  value: undefined
})

/**
 * Alias of {@link empty}, following Effect's `Effect.void`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const void_: Parser<void, never, never, Input> = empty

export {
  /**
   * @since 0.1.0
   * @category constructors
   */
  void_ as void
}

/**
 * A parser that always fails (backtracks) with the given user error as its
 * cause.
 *
 * @since 0.1.0
 * @category constructors
 */
export const fail = <E>(error: E): Parser<never, E, never, Input> =>
  described<never, E, never, Input>((state) => state.failCause("Backtrack", "Fail", error), "fail", failBacktrack)

const failBacktrack: Node = { _tag: "Fail", mode: "Backtrack" }

/**
 * A parser that fails (backtracks) with the given user error, reporting it
 * at `offset` rather than where the parser runs. Use it for a check that
 * can only run once a whole construct has parsed but should point at the
 * part at fault: return it from a {@link flatMap} continuation, with an
 * offset taken from {@link location} or {@link withSpan}. Like any failure,
 * one at a later offset is preferred over the failures of other
 * alternatives (the furthest failure wins). The offset is clamped to the
 * input.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const tag = (open: string) => Parser.delimited(Token.literal(open), Ascii.alpha1, Token.literal(">"))
 * const element = Parser.seq(tag("<"), Parser.location, tag("</")).pipe(
 *   Parser.flatMap(([start, at, end]) =>
 *     start === end ? Parser.succeed(start) : Parser.failAt(at, `expected </${start}>`)
 *   )
 * )
 * // The error points at the end tag (offset 3), not at the start of the element
 * Parser.parse(element, "<a></b>")
 * ```
 *
 * @since 0.5.0
 * @category constructors
 */
export const failAt = <E>(offset: number, error: E): Parser<never, E, never, Input> =>
  described<never, E, never, Input>(
    (state) => state.failCause("Backtrack", "Fail", error, offset < 0 ? 0 : offset > state.end ? state.end : offset),
    "failAt",
    failBacktrack
  )

/**
 * A parser that always fails (backtracks) without a cause. This is winnow's
 * `fail` and nom's `fail()`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const reject: Parser<never, never, never, Input> = /*#__PURE__*/ described<never, never, never, Input>(
  (state) => state.backtrack("Fail"),
  "reject",
  failBacktrack
)

/**
 * A parser that always fails with a message.
 *
 * @since 0.1.0
 * @category constructors
 */
export const failMessage = (message: string): Parser<never, never, never, Input> =>
  described<never, never, never, Input>(
    (state) => state.failMessage("Backtrack", "Fail", message),
    "failMessage",
    failBacktrack
  )

/**
 * A placeholder parser that fails with an unrecoverable error (winnow's
 * `todo`).
 *
 * @since 0.1.0
 * @category constructors
 */
export const todo: Parser<never, never, never, Input> = /*#__PURE__*/ described<never, never, never, Input>(
  (state) => state.failMessage("Cut", "Assert", "`todo` parser reached"),
  "todo",
  { _tag: "Fail", mode: "Cut" }
)

/**
 * Lazily constructs a parser, which is needed to define recursive grammars.
 * The thunk is evaluated once, on first use.
 *
 * Each level of recursion uses some of the call stack, interpreted or
 * compiled, so input nested a few thousand levels deep exhausts it. The
 * runners catch the overflow and fail with an unrecoverable `ParseError` of
 * kind `"TooDeep"` at the offset reached, instead of throwing.
 *
 * A parser that reaches itself again before consuming any input (`expr` in
 * `expr = expr "-" term | term`) recurses forever, whatever the input, which
 * the runners report as kind `"LeftRecursion"`, with the names of the
 * parsers it goes through. Define such a parser with {@link rule}.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * type Nested = ReadonlyArray<Nested>
 * const nested: Parser.Parser<Nested> = Parser.delimited(
 *   Token.literal("["),
 *   Parser.repeat(Parser.suspend(() => nested)),
 *   Token.literal("]")
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const suspend = <A, E = never, R = never, I extends Input = string>(
  evaluate: () => Parser<A, E, R, I>
): Parser<A, E, R, I> => {
  let parser: Parser<A, E, R, I> | undefined
  const node: Node = { _tag: "Suspend", resolve: () => (parser ??= evaluate()) }
  return described(
    (state) => {
      const part = (parser ??= evaluate())
      return Recursion.isProbing()
        ? Recursion.probeStep(state, part, Leftmost.nameOf(part), part.step)
        : part.step(state)
    },
    "suspend",
    node
  )
}

/**
 * Defines a named rule that may be left-recursive: one that refers to
 * itself, directly or through other rules, before consuming any input. Such
 * rules are how many grammars write left-associative operators and postfix
 * chains (`a.b(c)[d]`). The thunk is evaluated once, on first use.
 *
 * The rule first matches without its left-recursive alternatives, then
 * again with that match in place of the reference to itself, for as long as
 * the match gets longer (bounded left recursion), so `1-2-3` groups to the
 * left. Put the left-recursive alternatives of an `alt` first, as the first
 * alternative to match wins, and refer to a tighter rule on the right of an
 * operator: in `expr = expr "-" expr | digit`, the `expr` on the right
 * takes all that follows, grouping to the right.
 *
 * A rule that isn't left-recursive runs exactly like {@link suspend}, so a
 * grammar can define all its rules this way. In a compiled parser (see the
 * `Compiler` module) a left-recursive rule runs as closures, whichever
 * compiler is used. The body runs once more than the match grew, so its
 * callbacks should be pure. For a table of operators, `Expression.make`
 * does less work.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const difference: Parser.Parser<number> = Parser.rule("difference", () =>
 *   Parser.alt(
 *     Parser.separatedPair(difference, Token.literal("-"), Ascii.decUint).pipe(Parser.map(([l, r]) => l - r)),
 *     Ascii.decUint
 *   )
 * )
 *
 * Parser.parse(difference, "9-3-2") // Result.succeed(4)
 * ```
 *
 * @since 0.9.0
 * @category constructors
 */
export const rule = <A, E = never, R = never, I extends Input = string>(
  name: string,
  evaluate: () => Parser<A, E, R, I>
): Parser<A, E, R, I> => {
  let body: Parser<A, E, R, I> | undefined
  let parser: Parser<A, E, R, I> | undefined
  const bodyOf = () => (body ??= evaluate())
  const resolve = (): Parser<A, E, R, I> =>
    (parser ??= Leftmost.mayGrow(node) ? growing(node, name, bodyOf()) : bodyOf())
  const node: NodeOf<"Suspend"> = { _tag: "Suspend", resolve, rule: { name, body: bodyOf } }
  return described((state) => (parser ?? resolve()).step(state), name, node)
}

/** The parser of a rule that may be left-recursive. Its interpreted and compiled steps grow the same rule, `owner`. */
const growing = <A, E, R, I extends Input>(owner: Node, name: string, body: Parser<A, E, R, I>): Parser<A, E, R, I> =>
  // SAFETY: `grow` returns what the step it is given returns, which is the body's
  combinator([body], ([step]) => Recursion.grow(owner, name, step) as (state: State<I>) => A | Fail, name)

/**
 * A left-recursive rule found by {@link leftRecursion}.
 *
 * @since 0.9.0
 * @category models
 */
export interface LeftRecursion {
  /** The rule's name: a {@link rule}'s, or that of the parser a {@link suspend} stands for. */
  readonly rule: string
  /** The rules it goes through to reach itself, starting and ending with it. */
  readonly path: ReadonlyArray<string>
}

/**
 * Finds the left-recursive rules of a grammar without running it: those
 * that can reach themselves before consuming any input. A {@link rule} in
 * the list parses as written; a parser reached through {@link suspend} alone
 * can recurse forever, so a test can check that none is listed. Name such
 * parsers with {@link named} to recognise them.
 *
 * What `make`, `gen` and the functions given to `flatMap` and `dispatch` run
 * can't be seen, so a rule that is left-recursive only through one of them
 * is not listed. Very large grammars (thousands of parsers) are searched
 * only in part.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const list: Parser.Parser<string> = Parser.rule("list", () =>
 *   Parser.alt(Parser.preceded(Parser.seq(list, Token.literal(",")), Ascii.digit1), Ascii.digit1)
 * )
 *
 * Parser.leftRecursion(list) // [{ rule: "list", path: ["list", "list"] }]
 * ```
 *
 * @since 0.9.0
 * @category utils
 */
export const leftRecursion = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): ReadonlyArray<LeftRecursion> =>
  Leftmost.loops(self)

/**
 * The current offset into the input (winnow's `Location`).
 *
 * @since 0.1.0
 * @category constructors
 */
export const location: Parser<number, never, never, Input> = /*#__PURE__*/ described((state) => state.pos, "location", {
  _tag: "Location"
})

/**
 * Succeeds (with `undefined`) only at the end of the input; nom's and
 * winnow's `eof`. On partial input, reaching the end of the available data
 * is reported as `Incomplete` since more data may follow.
 *
 * @since 0.1.0
 * @category constructors
 */
export const eof: Parser<void, never, never, Input> = /*#__PURE__*/ described(
  (state) => {
    if (state.pos < state.end) return state.backtrack("Eof", expectedEof)
    if (state.partial) return state.incomplete(1, expectedEof)
    return undefined
  },
  "eof",
  { _tag: "Eof" }
)

const expectedEof = ["end of input"]

// -----------------------------------------------------------------------------
// Mapping
// -----------------------------------------------------------------------------

/**
 * Transforms the output of a parser.
 *
 * @since 0.1.0
 * @category mapping
 */
export const map: {
  <A, B>(f: (a: A) => B): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, f: (a: A) => B): Parser<B, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, transform: (a: A) => B): Parser<B, E, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const stepResult = step(state)
        return stepResult === Fail ? Fail : transform(stepResult)
      },
      labelOf(self),
      { _tag: "Map", self, f: transform }
    )
  }
)

/**
 * Builds an object from the `[key, value]` entries a parser returns, as
 * `Object.fromEntries` does: `fromEntries(self)` is
 * `map(self, Object.fromEntries)`.
 *
 * Compiled parsers build the object directly when `self` repeats a pair
 * (`separated` or `repeat` of `separatedPair` or a two-element `seq`,
 * possibly inside `preceded`, `terminated`, `delimited` or `cut`), without
 * the pairs and the array. They do the same for `map(Object.fromEntries)`.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const entry = Parser.separatedPair(Ascii.alpha1, Token.literal("="), Ascii.decUint)
 * const record = Parser.fromEntries(Parser.separated(entry, Token.literal(",")))
 * Parser.parse(record, "a=1,b=2") // Result.succeed({ a: 1, b: 2 })
 * ```
 *
 * @since 0.2.0
 * @category mapping
 */
export const fromEntries = <K extends PropertyKey, V, E, R, I extends Input>(
  self: Parser<Iterable<readonly [K, V]>, E, R, I>
): Parser<{ [P in K]: V }, E, R, I> => map(self, Entries.fromEntries)

/**
 * Replaces the output of a parser with a constant (winnow's `value`, nom's
 * `value`).
 *
 * @since 0.1.0
 * @category mapping
 */
export const as: {
  <B>(value: B): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, value: B): Parser<B, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, value: B): Parser<B, E, R, I> => {
  const step = self.step
  return described((state) => (step(state) === Fail ? Fail : value), labelOf(self), { _tag: "As", self, value })
})

/**
 * Discards the output of a parser (winnow's `void`).
 *
 * @since 0.1.0
 * @category mapping
 */
export const asVoid = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<void, E, R, I> => as(self, undefined)

/**
 * Replaces the output of a parser with `Option.some(output)`.
 *
 * @since 0.1.0
 * @category mapping
 */
export const asSome = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<Option.Option<A>, E, R, I> =>
  map(self, Option.some)

/**
 * Runs a side effect on the output of a parser, keeping the output.
 *
 * @since 0.1.0
 * @category mapping
 */
export const tap: {
  <A>(f: (a: A) => void): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, f: (a: A) => void): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, transform: (a: A) => void): Parser<A, E, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const stepResult = step(state)
        if (stepResult !== Fail) transform(stepResult)
        return stepResult
      },
      labelOf(self),
      { _tag: "Tap", self, f: transform }
    )
  }
)

/**
 * Uses the output of a parser to choose the parser that consumes the rest
 * of the input (winnow's `flat_map`, nom's `flat_map`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const flatMap: {
  <A, B, E2, R2, I2 extends Input>(
    f: (a: A) => Parser<B, E2, R2, I2>
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    f: (a: A) => Parser<B, E2, R2, I2>
  ): Parser<B, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    transform: (a: A) => Parser<B, E2, R2, I2>
  ): Parser<B, E | E2, R | R2, I & I2> => {
    const step = self.step
    return described(
      (state) => {
        const stepResult = step(state)
        return stepResult === Fail ? Fail : transform(stepResult).step(state)
      },
      undefined,
      { _tag: "FlatMap", self, f: transform }
    )
  }
)

/**
 * Applies a second parser to the *output* of the first (winnow's
 * `and_then`, nom's `map_parser`). The output of the first parser must
 * itself be an input, e.g. a slice produced by {@link taken} or
 * `Token.take`.
 *
 * Error offsets reported by the inner parser are translated relative to the
 * start of the outer parser.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * // Take exactly 4 characters, then require them all to be digits
 * const year = Token.take(4).pipe(Parser.mapParser(Parser.allConsuming(Ascii.decUint)))
 * ```
 *
 * @since 0.1.0
 * @category sequencing
 */
export const mapParser: {
  <A extends Input, B, E2, R2>(
    inner: Parser<B, E2, R2, A>
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E | E2, R | R2, I>
  <A extends Input, E, R, I extends Input, B, E2, R2>(
    self: Parser<A, E, R, I>,
    inner: Parser<B, E2, R2, A>
  ): Parser<B, E | E2, R | R2, I>
} = /*#__PURE__*/ dual(
  2,
  <A extends Input, E, R, I extends Input, B, E2, R2>(
    self: Parser<A, E, R, I>,
    inner: Parser<B, E2, R2, A>
  ): Parser<B, E | E2, R | R2, I> => {
    const step = self.step
    return make((state) => {
      const start = state.pos
      const firstStepResult = step(state)
      if (firstStepResult === Fail) return Fail
      const sub = new State(firstStepResult, { context: state.context })
      sub.tracer = state.tracer
      sub.depth = state.depth
      sub.recovered = state.recovered
      const secondStepResult = inner.step(sub)
      if (secondStepResult === Fail) {
        const failure = sub.failure
        if (sub.encoding !== undefined) state.encoding = sub.encoding
        // The inner input is usually a slice ending where the outer parser stopped
        const base = Math.max(start, state.pos - firstStepResult.length)
        const offset = Math.min(base + failure.offset, state.pos)
        return state.failWith(
          sub.mode === "Incomplete" ? "Backtrack" : sub.mode,
          new Failure(
            offset,
            failure.kind,
            failure.expected,
            failure.context,
            failure.hasCause,
            failure.cause,
            failure.message,
            0,
            failure.contextFrames.map(({ label, start }) => ({ label, start: Math.min(base + start, offset) }))
          )
        )
      }
      return secondStepResult
    })
  }
)

/**
 * Transforms the output of a parser with a function that may fail with a
 * `Result` (winnow's `try_map`, nom's `map_res`). On failure the parser
 * backtracks to where it started and the error becomes the `cause` of the
 * `ParseError`.
 *
 * @since 0.1.0
 * @category mapping
 */
export const tryMap: {
  <A, B, E2>(
    f: (a: A) => Result.Result<B, E2>
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E | E2, R, I>
  <A, E, R, I extends Input, B, E2>(
    self: Parser<A, E, R, I>,
    f: (a: A) => Result.Result<B, E2>
  ): Parser<B, E | E2, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2>(
    self: Parser<A, E, R, I>,
    transform: (a: A) => Result.Result<B, E2>
  ): Parser<B, E | E2, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail) return Fail
        const result = transform(stepResult)
        if (Result.isSuccess(result)) return result.success
        state.rewind(start)
        return state.failCause("Backtrack", "Verify", result.failure)
      },
      labelOf(self),
      { _tag: "TryMap", self, f: transform }
    )
  }
)

/**
 * Transforms the output of a parser with a function that returns
 * `Input.Fail` to reject it: the allocation-free form of {@link tryMap} and
 * {@link filterMap}, for checks that run on nearly every token. Compiled
 * code compares the result with the sentinel instead of allocating and
 * unwrapping a `Result` or an `Option` on every success.
 *
 * On failure the parser backtracks to where it started. With `orFailWith`,
 * the user error it builds (only on failure) becomes the `cause` of the
 * `ParseError`, as with `tryMap`; without, the failure has no cause, as
 * with `filterMap`.
 *
 * @example
 * ```ts
 * import { Ascii, Input, Parser } from "@thomasfosterau/effect-parse"
 *
 * const byte = Ascii.decUint.pipe(
 *   Parser.mapOrFail(
 *     (n) => (n < 256 ? n : Input.Fail),
 *     (n) => `${n} is not a byte`
 *   )
 * )
 * Parser.parse(byte, "300") // fails with the cause "300 is not a byte"
 * ```
 *
 * @since 0.5.0
 * @category mapping
 */
export const mapOrFail: {
  <A, B>(f: (a: A) => B | Fail): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Exclude<B, Fail>, E, R, I>
  <A, B, E2>(
    f: (a: A) => B | Fail,
    orFailWith: (a: A) => E2
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Exclude<B, Fail>, E | E2, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, f: (a: A) => B | Fail): Parser<Exclude<B, Fail>, E, R, I>
  <A, E, R, I extends Input, B, E2>(
    self: Parser<A, E, R, I>,
    f: (a: A) => B | Fail,
    orFailWith: (a: A) => E2
  ): Parser<Exclude<B, Fail>, E | E2, R, I>
} = /*#__PURE__*/ dual(
  (args) => isParser(args[0]),
  <A, E, R, I extends Input, B, E2>(
    self: Parser<A, E, R, I>,
    transform: (a: A) => B | Fail,
    orFailWith?: (a: A) => E2
  ): Parser<B, E | E2, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail) return Fail
        const second = transform(stepResult)
        if (second !== Fail) return second
        state.rewind(start)
        return orFailWith === undefined
          ? state.backtrack("Verify")
          : state.failCause("Backtrack", "Verify", orFailWith(stepResult))
      },
      labelOf(self),
      { _tag: "MapOrFail", self, f: transform }
    )
  }
)

/**
 * Like {@link tryMap}, but the function may throw. Thrown values become the
 * `cause` of the error.
 *
 * This is the escape hatch for code that throws, such as `JSON.parse` or
 * `new URL`, and its error type is `unknown`. Prefer {@link tryMap} with a
 * function that returns a `Result` failing with a tagged error, so that
 * the error stays typed.
 *
 * @since 0.1.0
 * @category mapping
 */
export const tryMapUnknown: {
  <A, B>(f: (a: A) => B): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, unknown, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, f: (a: A) => B): Parser<B, unknown, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, transform: (a: A) => B): Parser<B, unknown, R, I> =>
    tryMap(self, (value) => {
      try {
        return Result.succeed(transform(value))
      } catch (error) {
        if (Stack.isStackOverflow(error)) throw error
        return Result.fail(error)
      }
    })
)

/**
 * Transforms the output of a parser with a function returning an `Option`;
 * `None` makes the parser backtrack (winnow's `verify_map`, nom's
 * `map_opt`).
 *
 * @since 0.1.0
 * @category filtering
 */
export const filterMap: {
  <A, B>(f: (a: A) => Option.Option<B>): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, f: (a: A) => Option.Option<B>): Parser<B, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(
    self: Parser<A, E, R, I>,
    transform: (a: A) => Option.Option<B>
  ): Parser<B, E, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail) return Fail
        const option = transform(stepResult)
        if (Option.isSome(option)) return option.value
        state.rewind(start)
        return state.backtrack("Verify")
      },
      labelOf(self),
      { _tag: "FilterMap", self, f: transform }
    )
  }
)

/**
 * Keeps the output of a parser only if it satisfies a predicate, otherwise
 * backtracks (winnow's and nom's `verify`).
 *
 * @since 0.1.0
 * @category filtering
 */
export const filter: {
  <A, B extends A>(
    refinement: (a: NoInfer<A>) => a is B
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A>(predicate: (a: NoInfer<A>) => boolean): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input, B extends A>(self: Parser<A, E, R, I>, refinement: (a: A) => a is B): Parser<B, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, predicate: (a: A) => boolean): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, predicate: (a: A) => boolean) => {
  const step = self.step
  return described<A, E, R, I>(
    (state) => {
      const start = state.pos
      const stepResult = step(state)
      if (stepResult === Fail) return Fail
      if (predicate(stepResult)) return stepResult
      state.rewind(start)
      return state.backtrack("Verify")
    },
    labelOf(self),
    { _tag: "Filter", self, predicate }
  )
})

/**
 * Keeps the output of a parser only if it satisfies a predicate, otherwise
 * backtracks with the given user error.
 *
 * @since 0.1.0
 * @category filtering
 */
export const filterOrFail: {
  <A, B extends A, E2>(
    refinement: (a: NoInfer<A>) => a is B,
    orFailWith: (a: NoInfer<A>) => E2
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E | E2, R, I>
  <A, E2>(
    predicate: (a: NoInfer<A>) => boolean,
    orFailWith: (a: NoInfer<A>) => E2
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E | E2, R, I>
  <A, E, R, I extends Input, B extends A, E2>(
    self: Parser<A, E, R, I>,
    refinement: (a: A) => a is B,
    orFailWith: (a: A) => E2
  ): Parser<B, E | E2, R, I>
  <A, E, R, I extends Input, E2>(
    self: Parser<A, E, R, I>,
    predicate: (a: A) => boolean,
    orFailWith: (a: A) => E2
  ): Parser<A, E | E2, R, I>
} = /*#__PURE__*/ dual(
  3,
  <A, E, R, I extends Input, E2>(self: Parser<A, E, R, I>, predicate: (a: A) => boolean, orFailWith: (a: A) => E2) => {
    const step = self.step
    return described<A, E | E2, R, I>(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail) return Fail
        if (predicate(stepResult)) return stepResult
        state.rewind(start)
        return state.failCause("Backtrack", "Verify", orFailWith(stepResult))
      },
      labelOf(self),
      { _tag: "Filter", self, predicate }
    )
  }
)

// -----------------------------------------------------------------------------
// Consumed input
// -----------------------------------------------------------------------------

/**
 * Returns the slice of input consumed by a parser instead of its output
 * (winnow's `take`, nom's `recognize`).
 *
 * @since 0.1.0
 * @category consumed input
 */
export const taken = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<Slice<I>, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      return step(state) === Fail ? Fail : state.slice(start, state.pos)
    },
    labelOf(self),
    { _tag: "Taken", self, encoding: undefined }
  )
}

/**
 * Returns both the output of a parser and the slice of input it consumed
 * (winnow's `with_taken`; nom's `consumed` returns them in the other order).
 *
 * @since 0.1.0
 * @category consumed input
 */
export const withTaken = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>
): Parser<[output: A, taken: Slice<I>], E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const stepResult = step(state)
      return stepResult === Fail ? Fail : [stepResult, state.slice(start, state.pos)]
    },
    labelOf(self),
    { _tag: "WithTaken", self }
  )
}

/**
 * Returns the span (`[start, end)` offsets) consumed by a parser instead of
 * its output (winnow's `span`).
 *
 * @since 0.1.0
 * @category consumed input
 */
export const span = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<Span, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      return step(state) === Fail ? Fail : { start, end: state.pos }
    },
    labelOf(self),
    { _tag: "Span", self }
  )
}

/**
 * Returns both the output of a parser and the span it consumed (winnow's
 * `with_span`).
 *
 * @since 0.1.0
 * @category consumed input
 */
export const withSpan = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>
): Parser<[output: A, span: Span], E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const stepResult = step(state)
      return stepResult === Fail ? Fail : [stepResult, { start, end: state.pos }]
    },
    labelOf(self),
    { _tag: "WithSpan", self }
  )
}

/**
 * Transforms the output of a parser together with the offsets it consumed,
 * `[start, end)`: the allocation-free spelling of
 * `map(withSpan(p), ([a, span]) => f(a, span.start, span.end))`, which
 * builds a tuple and a span object on every success. Compiled code passes
 * the offsets to `transform` directly.
 *
 * @example
 * ```ts
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * const name = Ascii.alpha1.pipe(Parser.mapSpan((text, start, end) => ({ text, start, end })))
 * Parser.parse(name, "abc") // Result.succeed({ text: "abc", start: 0, end: 3 })
 * ```
 *
 * @since 0.5.0
 * @category consumed input
 */
export const mapSpan: {
  <A, B>(
    f: (a: A, start: number, end: number) => B
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A, E, R, I extends Input, B>(
    self: Parser<A, E, R, I>,
    f: (a: A, start: number, end: number) => B
  ): Parser<B, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(
    self: Parser<A, E, R, I>,
    transform: (a: A, start: number, end: number) => B
  ): Parser<B, E, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        return stepResult === Fail ? Fail : transform(stepResult, start, state.pos)
      },
      labelOf(self),
      { _tag: "MapSpan", self, f: transform }
    )
  }
)

// -----------------------------------------------------------------------------
// Error management
// -----------------------------------------------------------------------------

const changeMode = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  from: ErrMode,
  to: ErrMode
): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const stepResult = step(state)
      if (stepResult === Fail && state.mode === from) state.mode = to
      return stepResult
    },
    labelOf(self),
    { _tag: "Mode", self, from, to }
  )
}

/**
 * Commits to the current branch: recoverable failures of the parser become
 * unrecoverable, so enclosing `alt`, `opt`, `repeat`, ... do not try
 * alternatives (winnow's `cut_err`, nom's `cut`).
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * // Once we have seen "-", a number must follow
 * const negative = Parser.preceded(Token.literal("-"), Parser.cut(Ascii.decUint))
 * ```
 *
 * @since 0.1.0
 * @category error management
 */
export const cut = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      // A committed failure is reported where it happened (winnow's
      // `cut_err`): only failures recorded inside `self` can outrank it as the
      // furthest failure, not ones from abandoned branches or lookaheads before
      // the commit.
      const deepest = state.deepest
      state.deepest = undefined
      const stepResult = step(state)
      if (stepResult === Fail && state.mode !== "Incomplete") {
        state.mode = "Cut"
        return stepResult
      }
      // SAFETY: `state.deepest` is declared `Failure | undefined`; the
      // assertion only undoes the narrowing to `undefined` from the
      // assignment above, which misses that `step` may have recorded a failure
      const inner = state.deepest as Failure | undefined
      if (deepest !== undefined && (inner === undefined || deepest.offset > inner.offset)) state.deepest = deepest
      return stepResult
    },
    labelOf(self),
    { _tag: "Mode", self, from: "Backtrack", to: "Cut" }
  )
}

/**
 * Turns unrecoverable failures back into recoverable ones (winnow's
 * `backtrack_err`).
 *
 * @since 0.1.0
 * @category error management
 */
export const backtrack = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> =>
  changeMode(self, "Cut", "Backtrack")

/**
 * Turns `Incomplete` failures into recoverable ones, treating the input as
 * complete for this parser (winnow's `complete_err`, nom's `complete`).
 *
 * @since 0.1.0
 * @category error management
 */
export const complete = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const stepResult = step(state)
      if (stepResult === Fail && state.mode === "Incomplete") {
        state.rewind(start)
        return state.backtrack("Complete")
      }
      return stepResult
    },
    labelOf(self),
    { _tag: "Mode", self, from: "Incomplete", to: "Backtrack" }
  )
}

/** `failure` with a context label added, for a parser that started at `start`. */
const labelled = (failure: Failure, label: string, start: number): Failure =>
  new Failure(
    failure.offset,
    failure.kind,
    failure.expected,
    [...failure.context, label],
    failure.hasCause,
    failure.cause,
    failure.message,
    failure.needed,
    [...failure.contextFrames, { label, start }]
  )

/**
 * Adds a context label to failures of a parser (winnow's
 * `context(StrContext::Label(..))`, nom's `context`). Labels are rendered as
 * "while parsing <label>" in the error message. A failure swallowed by
 * backtracking inside the parser gets the label too, in case it is reported
 * as the furthest failure.
 * The offset where the parser started is kept with the label
 * (`ParseError.contextFrames`), so a report can point at it.
 *
 * @since 0.1.0
 * @category error management
 */
export const context: {
  (label: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, label: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, label: string): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const before = state.deepest
      const stepResult = step(state)
      if (stepResult === Fail) {
        // A furthest failure recorded inside `self` may have been swallowed by
        // backtracking before it got here, and is labelled too
        const deepest = state.deepest
        if (deepest !== undefined && deepest !== before && deepest !== state.failure) {
          state.deepest = labelled(deepest, label, start)
        }
        if (state.mode !== "Incomplete") state.replaceFailure(labelled(state.failure, label, start))
      }
      return stepResult
    },
    labelOf(self) ?? label,
    { _tag: "Context", self, label }
  )
})

/**
 * Names what a parser expects. When the parser fails without consuming any
 * input, its expectations are replaced with `description`, so a failure is
 * reported as `expected <description>` rather than in terms of the parser's
 * internals (Parsec's `<?>`, winnow's `StrContext::Expected`).
 *
 * @since 0.1.0
 * @category error management
 */
export const expected: {
  (description: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, description: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, description: string): Parser<A, E, R, I> => {
    const step = self.step
    const desc = [description]
    return described(
      (state) => {
        const start = state.pos
        const hintOffset = state.hintOffset
        const hintExpected = state.hintExpected
        const stepResult = step(state)
        if (stepResult === Fail && state.failure.offset === start) {
          const failure = state.failure
          const expected = hintOffset === start ? mergeExpected(hintExpected, desc) : desc
          state.replaceFailure(
            new Failure(
              failure.offset,
              failure.kind,
              expected,
              failure.context,
              failure.hasCause,
              failure.cause,
              failure.message,
              failure.needed,
              failure.contextFrames
            )
          )
        }
        return stepResult
      },
      description,
      { _tag: "Expected", self, description }
    )
  }
)

/**
 * Runs a parser without letting it add to the expectations of later errors
 * (chumsky's `quiet`). Use it on skippers, such as whitespace and comments,
 * that may appear between any two tokens: they stop by failing, and without
 * `quiet` what they would have accepted (`" "`, `"(:"`, ...) is listed in
 * every error raised after them.
 *
 * When the parser succeeds, the hints and the furthest failure it recorded
 * are forgotten, as after a lookahead that succeeded. When it fails
 * recoverably without consuming input, its failure expects nothing, so an
 * enclosing `alt` or `opt` reports only the other alternatives. A failure
 * after consuming input (an unterminated comment) or an unrecoverable one
 * is kept as it is. `Parser.expected` cannot do this: it relabels a failure,
 * and a skipper that matches zero or more times never fails.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const comment = Parser.delimited(Token.literal("(:"), Token.takeTill(":"), Token.literal(":)"))
 * const skip = Parser.quiet(Parser.repeat(Parser.alt(Ascii.multispace1, comment)))
 * const number = Parser.preceded(skip, Ascii.digit1)
 * // Fails expecting only a digit: without `quiet`, also whitespace and "(:"
 * Parser.parse(number, " (: one :) x")
 * ```
 *
 * @since 0.5.0
 * @category error management
 */
export const quiet = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const hintOffset = state.hintOffset
      const hintExpected = state.hintExpected
      const deepest = state.deepest
      const stepResult = step(state)
      if (stepResult !== Fail) {
        state.hintOffset = hintOffset
        state.hintExpected = hintExpected
        state.deepest = deepest
        return stepResult
      }
      if (state.mode === "Backtrack" && state.failure.offset === start) {
        const failure = state.failure
        const expected = hintOffset === start ? hintExpected : []
        state.hintOffset = hintOffset
        state.hintExpected = hintExpected
        state.deepest = deepest
        state.failure = new Failure(
          failure.offset,
          failure.kind,
          expected,
          failure.context,
          failure.hasCause,
          failure.cause,
          failure.message,
          failure.needed,
          failure.contextFrames
        )
      }
      return stepResult
    },
    labelOf(self),
    { _tag: "Quiet", self }
  )
}

/**
 * What a fast path (see {@link withFastPath}) returns to leave the input at
 * the current offset to its grammar.
 *
 * @since 0.5.0
 * @category fast paths
 */
export const Defer: typeof DeferSymbol = DeferSymbol

/**
 * The type of {@link Defer}.
 *
 * @since 0.5.0
 * @category fast paths
 */
export type Defer = typeof DeferSymbol

/**
 * Puts a hand-written fast path in front of a grammar, which stays the
 * specification: `fast` runs on the state, at the offset where the grammar
 * would, and either returns the value the grammar would return, with
 * `state.pos` where the grammar would stop, or returns {@link Defer}, and
 * the grammar runs from that offset instead. Use it where a scanner written
 * by hand (`indexOf`, a lookup table, interned names) beats compiled code on
 * the tokens that dominate an input, and let the grammar handle everything
 * else.
 *
 * The fast path runs in compiled code only (see the `Compiler` module).
 * Interpreted runs, and so every error, every `Syntax` tree and every trace,
 * come from the grammar alone, so they are exactly the grammar's. It must
 * defer wherever it would not return exactly what the grammar returns, and
 * on partial input wherever the grammar might report `Incomplete`; check it
 * against the grammar with {@link verifyFastPath}.
 *
 * @example
 * ```ts
 * import { Compiler, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const text = Token.takeTill("<", { min: 1 })
 * // The same run, found with `indexOf`; anything else (an empty run, the end of a partial input) defers
 * const fastText = Compiler.jit(
 *   Parser.withFastPath(text, (state) => {
 *     const end = state.input.indexOf("<", state.pos)
 *     if (end <= state.pos || end > state.end) return Parser.Defer
 *     const value = state.input.slice(state.pos, end)
 *     state.pos = end
 *     return value
 *   })
 * )
 * ```
 *
 * @since 0.5.0
 * @category fast paths
 */
export const withFastPath: {
  <A, I extends Input>(fast: (state: State<I>) => A | Defer): <E, R>(grammar: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(grammar: Parser<A, E, R, I>, fast: (state: State<I>) => A | Defer): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input>(grammar: Parser<A, E, R, I>, fast: (state: State<I>) => A | Defer): Parser<A, E, R, I> =>
    // The interpreter runs the grammar alone: it is the reference, and it builds every error
    described(grammar.step, labelOf(grammar), { _tag: "FastPath", self: grammar, fast })
)

/**
 * A place where a fast path disagrees with its grammar (see
 * {@link verifyFastPath}).
 *
 * @since 0.5.0
 * @category fast paths
 */
export interface FastPathMismatch<A, I extends Input> {
  readonly input: I
  readonly offset: number
  readonly partial: boolean
  /** What the fast path returned, and where it stopped. */
  readonly fast: { readonly value: A; readonly end: number }
  /** What the grammar returned, and where it stopped, or how it failed. */
  readonly grammar: { readonly value: A; readonly end: number } | { readonly failed: ErrMode }
}

/**
 * Checks a fast path against its grammar (see {@link withFastPath}): on
 * every input, at every offset, on complete and on partial input, wherever
 * `fast` returns a value, the grammar (run interpreted) must return an
 * equal value (by `Equal.equals`, or `options.equivalence`) and stop at the
 * same offset. Returns every place where it doesn't, so a test asserts that
 * the result is empty; generated inputs, mutated and truncated, find the
 * most. Grammars that use services are not supported.
 *
 * @example
 * ```ts
 * import { Input, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const text = Token.takeTill("<", { min: 1 })
 * const fast = (state: Input.State<string>) => {
 *   const end = state.input.indexOf("<", state.pos)
 *   if (end <= state.pos || end > state.end) return Parser.Defer
 *   const value = state.input.slice(state.pos, end)
 *   state.pos = end
 *   return value
 * }
 * Parser.verifyFastPath(text, fast, ["a<b", "<", "abc"]) // []
 * ```
 *
 * @since 0.5.0
 * @category fast paths
 */
export const verifyFastPath = <A, E, I extends Input>(
  grammar: Parser<A, E, never, I>,
  fast: (state: State<I>) => A | Defer,
  inputs: Iterable<I>,
  options?: { readonly equivalence?: (a: A, b: A) => boolean }
): ReadonlyArray<FastPathMismatch<A, I>> => {
  const equivalence = options?.equivalence ?? Equal.equals
  const mismatches: Array<FastPathMismatch<A, I>> = []
  for (const input of inputs) {
    const length = new State(input).end
    for (let offset = 0; offset <= length; offset++) {
      for (const partial of [false, true]) {
        const mismatch = checkFastPath(grammar, fast, input, offset, partial, equivalence)
        if (mismatch !== undefined) mismatches.push(mismatch)
      }
    }
  }
  return mismatches
}

/** Where `fast` disagrees with `grammar` at `offset`, if it does (see {@link verifyFastPath}). */
const checkFastPath = <A, E, I extends Input>(
  grammar: Parser<A, E, never, I>,
  fast: (state: State<I>) => A | Defer,
  input: I,
  offset: number,
  partial: boolean,
  equivalence: (a: A, b: A) => boolean
): FastPathMismatch<A, I> | undefined => {
  const state = new State(input, { offset, partial })
  const fastResult = fast(state)
  if (fastResult === Defer) return undefined
  const expected = new State(input, { offset, partial })
  const second = Stack.run(grammar.step, expected, grammar)
  if (second !== Fail && expected.pos === state.pos && equivalence(fastResult, second)) return undefined
  const grammarOutcome = second === Fail ? { failed: expected.mode } : { value: second, end: expected.pos }
  return { input, offset, partial, fast: { value: fastResult, end: state.pos }, grammar: grammarOutcome }
}

/**
 * Transforms the user error (cause) of a parser's failures.
 *
 * @since 0.1.0
 * @category error management
 */
export const mapError: {
  <E, E2>(f: (e: E) => E2): <A, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E2, R, I>
  <A, E, R, I extends Input, E2>(self: Parser<A, E, R, I>, f: (e: E) => E2): Parser<A, E2, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, E2>(self: Parser<A, E, R, I>, transform: (e: E) => E2): Parser<A, E2, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const stepResult = step(state)
        if (stepResult === Fail && state.failure.hasCause) {
          const failure = state.failure
          // SAFETY: a failure with `hasCause` from `self` carries a cause raised
          // by a `fail` / `mapError` inside it, whose user error type is `E`
          state.replaceFailure(
            new Failure(
              failure.offset,
              failure.kind,
              failure.expected,
              failure.context,
              true,
              transform(failure.cause as E),
              failure.message,
              failure.needed,
              failure.contextFrames
            )
          )
        }
        return stepResult
      },
      labelOf(self),
      { _tag: "MapError", self }
    )
  }
)

/**
 * Replaces any failure of a parser with the given user error, keeping the
 * failure's position and mode.
 *
 * @since 0.1.0
 * @category error management
 */
export const orFail: {
  <E2>(error: () => E2): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E2, R, I>
  <A, E, R, I extends Input, E2>(self: Parser<A, E, R, I>, error: () => E2): Parser<A, E2, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, E2>(self: Parser<A, E, R, I>, error: () => E2): Parser<A, E2, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail && state.mode !== "Incomplete") {
          const failure = state.failure
          state.replaceFailure(
            new Failure(start, failure.kind, [], failure.context, true, error(), undefined, 0, failure.contextFrames)
          )
        }
        return stepResult
      },
      labelOf(self),
      { _tag: "OrFail", self }
    )
  }
)

/**
 * If the parser fails recoverably, tries `that` from the same position.
 * `p.pipe(Parser.orElse(() => q))` is equivalent to `Parser.alt(p, q)`.
 *
 * @since 0.1.0
 * @category error management
 */
export const orElse: {
  <B, E2, R2, I2 extends Input>(
    that: () => Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A | B, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: () => Parser<B, E2, R2, I2>
  ): Parser<A | B, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: () => Parser<B, E2, R2, I2>
  ): Parser<A | B, E | E2, R | R2, I & I2> => alt(self, suspend(that))
)

/**
 * If the parser fails recoverably, succeeds with the given value without
 * consuming input.
 *
 * @since 0.1.0
 * @category error management
 */
export const orElseSucceed: {
  <B>(value: () => B): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A | B, E, R, I>
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, value: () => B): Parser<A | B, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(self: Parser<A, E, R, I>, value: () => B): Parser<A | B, E, R, I> => {
    const step = self.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult !== Fail) return stepResult
        if (state.mode !== "Backtrack") return Fail
        recover(state, start)
        return value()
      },
      labelOf(self),
      { _tag: "OrElseSucceed", self, value }
    )
  }
)

/** Rewinds after a recoverable failure, remembering it as a hint. */
const recover = (state: State<any>, start: number): void => {
  state.rewind(start)
  const failure = state.failure
  if (failure.offset === start) {
    state.hintOffset = start
    state.hintExpected = failure.expected
  }
}

// -----------------------------------------------------------------------------
// Control
// -----------------------------------------------------------------------------

/**
 * Makes a parser optional: returns `Option.none()` without consuming input if
 * it fails recoverably (winnow's and nom's `opt`).
 *
 * @since 0.1.0
 * @category control
 */
export const opt = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<Option.Option<A>, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const stepResult = step(state)
      if (stepResult !== Fail) return Option.some(stepResult)
      if (state.mode !== "Backtrack") return Fail
      recover(state, start)
      return Option.none()
    },
    labelOf(self),
    { _tag: "Opt", self }
  )
}

/**
 * Like {@link opt}, but returns `undefined` instead of `None`.
 *
 * @since 0.1.0
 * @category control
 */
export const optional = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A | undefined, E, R, I> =>
  orElseSucceed(self, () => undefined)

/**
 * Runs the parser only if `condition` holds, otherwise succeeds with
 * `Option.none()` (winnow's and nom's `cond`).
 *
 * @since 0.1.0
 * @category control
 */
export const cond = <A, E, R, I extends Input>(
  condition: boolean,
  self: Parser<A, E, R, I>
): Parser<Option.Option<A>, E, R, I> => (condition ? asSome(self) : succeed(Option.none()))

/**
 * Runs a parser without consuming input (winnow's and nom's `peek`).
 *
 * @since 0.1.0
 * @category control
 */
export const peek = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const hintOffset = state.hintOffset
      const hintExpected = state.hintExpected
      const deepest = state.deepest
      const stepResult = step(state)
      if (stepResult !== Fail) {
        // Failures inside a lookahead that succeeded are about input that was
        // never consumed, so they are not reported as the furthest failure
        state.rewind(start)
        state.hintOffset = hintOffset
        state.hintExpected = hintExpected
        state.deepest = deepest
      }
      return stepResult
    },
    labelOf(self),
    { _tag: "Peek", self }
  )
}

/**
 * Succeeds, without consuming input, only if the parser fails recoverably
 * (winnow's and nom's `not`).
 *
 * @since 0.1.0
 * @category control
 */
export const not = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<void, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const start = state.pos
      const hintOffset = state.hintOffset
      const hintExpected = state.hintExpected
      const deepest = state.deepest
      const stepResult = step(state)
      if (stepResult !== Fail) {
        // The failures inside `self` are not this parser's failure
        state.rewind(start)
        state.deepest = deepest
        return state.backtrack("Not")
      }
      if (state.mode !== "Backtrack") return Fail
      state.rewind(start)
      state.hintOffset = hintOffset
      state.hintExpected = hintExpected
      state.deepest = deepest
      return undefined
    },
    labelOf(self),
    { _tag: "Not", self }
  )
}

/**
 * Requires the parser to consume the whole input (nom's `all_consuming`).
 *
 * @since 0.1.0
 * @category control
 */
export const allConsuming = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Parser<A, E, R, I> =>
  terminated(self, eof)

// -----------------------------------------------------------------------------
// Sequencing
// -----------------------------------------------------------------------------

/**
 * Runs parsers in sequence, collecting their outputs in a tuple (winnow's
 * and nom's tuple parsers, winnow's `seq!`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const seq = <const Ps extends ReadonlyArray<Parser.Any>>(
  ...parsers: Ps
): Parser<
  { -readonly [K in keyof Ps]: Parser.Success<Ps[K]> },
  Parser.Error<Ps[number]>,
  Parser.Services<Ps[number]>,
  Parser.InputOf<Ps[number]>
> => {
  type Out = { -readonly [K in keyof Ps]: Parser.Success<Ps[K]> }
  // SAFETY: the tuple has one slot per parser, and slot `i` holds the
  // output of `parsers[i]`, which is `Parser.Success<Ps[i]>`
  const step = tupleStep(parsers.map((parser) => parser.step)) as (state: State<any>) => Out | Fail
  return described(step, "seq", { _tag: "Seq", parsers, output: "tuple" })
}

/**
 * Runs parsers in sequence and combines their outputs with `transform`, which
 * receives one argument per parser: the allocation-free spelling of
 * `map(seq(...parsers), ([a, b, ...]) => f(a, b, ...))`, which builds a
 * tuple on every success. Compiled code calls `transform` with the values directly.
 * {@link zipWith} is the two-parser, pipeable form.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const point = Parser.seqWith(
 *   [Ascii.decInt, Token.literal(","), Ascii.decInt],
 *   (x, _, y) => ({ x, y })
 * )
 * Parser.parse(point, "3,-4") // Result.succeed({ x: 3, y: -4 })
 * ```
 *
 * @since 0.5.0
 * @category sequencing
 */
export const seqWith = <const Ps extends ReadonlyArray<Parser.Any>, B>(
  parsers: Ps,
  transform: (...values: { -readonly [K in keyof Ps]: Parser.Success<Ps[K]> }) => B
): Parser<B, Parser.Error<Ps[number]>, Parser.Services<Ps[number]>, Parser.InputOf<Ps[number]>> => {
  const steps = parsers.map((parser) => parser.step)
  const count = steps.length
  const next: (...values: Array<any>) => B = transform
  return described(
    (state: State<any>) => {
      const values = new globalThis.Array<unknown>(count)
      for (let index = 0; index < count; index++) {
        const arrayAtResult = arrayAt(steps, index)(state)
        if (arrayAtResult === Fail) return Fail
        values[index] = arrayAtResult
      }
      return next(...values)
    },
    "seqWith",
    { _tag: "SeqWith", parsers, f: transform }
  )
}

/**
 * Runs a record of parsers in sequence (in key order), collecting their
 * outputs in a record. This is the Effect counterpart to winnow's
 * `seq!(Struct { .. })`.
 *
 * @since 0.1.0
 * @category sequencing
 */
export const struct = <const Fields extends Readonly<Record<string, Parser.Any>>>(
  fields: Fields
): Parser<
  Simplify<{ -readonly [K in keyof Fields]: Parser.Success<Fields[K]> }>,
  Parser.Error<Fields[keyof Fields]>,
  Parser.Services<Fields[keyof Fields]>,
  Parser.InputOf<Fields[keyof Fields]>
> => {
  type Out = Simplify<{ -readonly [K in keyof Fields]: Parser.Success<Fields[K]> }>
  const keys = Record.keys(fields)
  const steps = keys.map((key) => recordAt(fields, key).step)
  const count = keys.length
  return described(
    (state: State<any>) => {
      const out: Record<string, Parser.Success<Fields[keyof Fields]>> = {}
      for (let index = 0; index < count; index++) {
        const arrayAtResult = arrayAt(steps, index)(state)
        if (arrayAtResult === Fail) return Fail
        out[arrayAt(keys, index)] = arrayAtResult
      }
      // SAFETY: the loop has set every own key of `fields`, each to the
      // output of that key's parser, `Parser.Success<Fields[K]>`
      return out as Out
    },
    "struct",
    { _tag: "Struct", keys, parsers: keys.map((key) => recordAt(fields, key)) }
  )
}

/**
 * Runs two parsers in sequence and returns both outputs.
 *
 * @since 0.1.0
 * @category sequencing
 */
export const zip: {
  <B, E2, R2, I2 extends Input>(
    that: Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<[A, B], E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<[A, B], E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<[A, B], E | E2, R | R2, I & I2> => zipWith(self, that, (first, second) => [first, second])
)

/**
 * Runs two parsers in sequence and combines their outputs.
 *
 * @since 0.1.0
 * @category sequencing
 */
export const zipWith: {
  <B, E2, R2, I2 extends Input, A, C>(
    that: Parser<B, E2, R2, I2>,
    f: (a: A, b: B) => C
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<C, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input, C>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>,
    f: (a: A, b: B) => C
  ): Parser<C, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  3,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input, C>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>,
    transform: (a: A, b: B) => C
  ): Parser<C, E | E2, R | R2, I & I2> => {
    const s1 = self.step
    const s2 = that.step
    return described(
      (state) => {
        const first = s1(state)
        if (first === Fail) return Fail
        const second = s2(state)
        if (second === Fail) return Fail
        return transform(first, second)
      },
      undefined,
      { _tag: "ZipWith", self, that, f: transform }
    )
  }
)

/**
 * Runs two parsers in sequence, keeping the output of the first.
 *
 * @since 0.1.0
 * @category sequencing
 */
export const zipLeft: {
  <B, E2, R2, I2 extends Input>(
    that: Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<A, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<A, E | E2, R | R2, I & I2> => terminated(self, that)
)

/**
 * Runs two parsers in sequence, keeping the output of the second.
 *
 * @since 0.1.0
 * @category sequencing
 */
export const zipRight: {
  <B, E2, R2, I2 extends Input>(
    that: Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<B, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    that: Parser<B, E2, R2, I2>
  ): Parser<B, E | E2, R | R2, I & I2> => preceded(self, that)
)

/**
 * Runs `prefix` then `parser`, keeping the output of `parser` (winnow's and
 * nom's `preceded`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const preceded = <A1, E1, R1, I1 extends Input, A2, E2, R2, I2 extends Input>(
  prefix: Parser<A1, E1, R1, I1>,
  parser: Parser<A2, E2, R2, I2>
): Parser<A2, E1 | E2, R1 | R2, I1 & I2> => {
  const s1 = prefix.step
  const s2 = parser.step
  return described((state) => (s1(state) === Fail ? Fail : s2(state)), labelOf(parser), {
    _tag: "Seq",
    parsers: [prefix, parser],
    output: 1
  })
}

/**
 * Runs `parser` then `suffix`, keeping the output of `parser` (winnow's and
 * nom's `terminated`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const terminated = <A1, E1, R1, I1 extends Input, A2, E2, R2, I2 extends Input>(
  parser: Parser<A1, E1, R1, I1>,
  suffix: Parser<A2, E2, R2, I2>
): Parser<A1, E1 | E2, R1 | R2, I1 & I2> => {
  const s1 = parser.step
  const s2 = suffix.step
  return described(
    (state) => {
      const value = s1(state)
      if (value === Fail) return Fail
      return s2(state) === Fail ? Fail : value
    },
    labelOf(parser),
    { _tag: "Seq", parsers: [parser, suffix], output: 0 }
  )
}

/**
 * Runs `open`, `parser` and `close`, keeping the output of `parser`
 * (winnow's and nom's `delimited`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const delimited = <A1, E1, R1, I1 extends Input, A2, E2, R2, I2 extends Input, A3, E3, R3, I3 extends Input>(
  open: Parser<A1, E1, R1, I1>,
  parser: Parser<A2, E2, R2, I2>,
  close: Parser<A3, E3, R3, I3>
): Parser<A2, E1 | E2 | E3, R1 | R2 | R3, I1 & I2 & I3> => {
  const s1 = open.step
  const s2 = parser.step
  const s3 = close.step
  return described(
    (state) => {
      if (s1(state) === Fail) return Fail
      const value = s2(state)
      if (value === Fail) return Fail
      return s3(state) === Fail ? Fail : value
    },
    labelOf(parser),
    { _tag: "Seq", parsers: [open, parser, close], output: 1 }
  )
}

/**
 * Runs `first`, `separator` and `second`, keeping the outputs of `first` and
 * `second` (winnow's and nom's `separated_pair`).
 *
 * @since 0.1.0
 * @category sequencing
 */
export const separatedPair = <A1, E1, R1, I1 extends Input, A2, E2, R2, I2 extends Input, A3, E3, R3, I3 extends Input>(
  first: Parser<A1, E1, R1, I1>,
  separator: Parser<A2, E2, R2, I2>,
  second: Parser<A3, E3, R3, I3>
): Parser<[A1, A3], E1 | E2 | E3, R1 | R2 | R3, I1 & I2 & I3> => {
  const s1 = first.step
  const s2 = separator.step
  const s3 = second.step
  return described(
    (state) => {
      const value = s1(state)
      if (value === Fail) return Fail
      if (s2(state) === Fail) return Fail
      const innerSecond = s3(state)
      return innerSecond === Fail ? Fail : [value, innerSecond]
    },
    undefined,
    { _tag: "Seq", parsers: [first, separator, second], output: [0, 2] }
  )
}

/**
 * Writes a parser in imperative style with a generator, Effect style:
 * `yield*` a parser to run it and get its output.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const keyValue = Parser.gen(function*() {
 *   const key = yield* Ascii.alpha1
 *   yield* Token.literal("=")
 *   const value = yield* Ascii.decInt
 *   return [key, value] as const
 * })
 * ```
 *
 * The body runs on every parse, so parsers created inside it, like
 * `Token.literal("=")` above, are rebuilt on every run. On hot paths, build
 * them once outside the body:
 *
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const equals = Token.literal("=")
 *
 * const keyValue = Parser.gen(function*() {
 *   const key = yield* Ascii.alpha1
 *   yield* equals
 *   const value = yield* Ascii.decInt
 *   return [key, value] as const
 * })
 * ```
 *
 * @since 0.1.0
 * @category sequencing
 */
export const gen = <Eff extends Parser.Any, AEff>(
  transform: () => Generator<Eff, AEff, never>
): Parser<AEff, Parser.Error<Eff>, Parser.Services<Eff>, Parser.InputOf<Eff>> =>
  make((state: State<any>) => {
    const iterator = transform()
    let next = iterator.next()
    while (!next.done) {
      const stepResult = next.value.step(state)
      if (stepResult === Fail) {
        // SAFETY: the value passed to `return` only becomes the completion value
        // of the abandoned generator, which nothing reads
        iterator.return?.(undefined as AEff)
        return Fail
      }
      // SAFETY: `a` is the output of the parser just yielded, which is what its
      // `yield*` evaluates to (typed by `ParserIterator`'s return value, not by
      // the generator's `never` next type)
      next = iterator.next(stepResult as never)
    }
    return next.value
  }, "gen")

/**
 * The starting point for Do notation.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const range = Parser.Do.pipe(
 *   Parser.bind("start", () => Ascii.decUint),
 *   Parser.zipLeft(Token.literal("..")),
 *   Parser.bind("end", () => Ascii.decUint)
 * )
 * ```
 *
 * @since 0.1.0
 * @category do notation
 */
export const Do: Parser<Record<never, never>, never, never, Input> = /*#__PURE__*/ succeed({})

/**
 * Binds the output of a parser to a field of the Do record.
 *
 * @since 0.1.0
 * @category do notation
 */
export const bind: {
  <N extends string, A extends object, B, E2, R2, I2 extends Input>(
    name: Exclude<N, keyof A>,
    f: (a: NoInfer<A>) => Parser<B, E2, R2, I2>
  ): <E, R, I extends Input>(
    self: Parser<A, E, R, I>
  ) => Parser<Simplify<Omit<A, N> & { [K in N]: B }>, E | E2, R | R2, I & I2>
  <A extends object, E, R, I extends Input, N extends string, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    name: Exclude<N, keyof A>,
    f: (a: NoInfer<A>) => Parser<B, E2, R2, I2>
  ): Parser<Simplify<Omit<A, N> & { [K in N]: B }>, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(3, (self: Parser.Any, name: string, transform: (a: any) => Parser.Any): Parser.Any =>
  flatMap(self, (value) => map(transform(value), (other) => ({ ...value, [name]: other })))
)

/**
 * Wraps the output of a parser in a record with a single field.
 *
 * @since 0.1.0
 * @category do notation
 */
export const bindTo: {
  <N extends string>(name: N): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<{ [K in N]: A }, E, R, I>
  <A, E, R, I extends Input, N extends string>(self: Parser<A, E, R, I>, name: N): Parser<{ [K in N]: A }, E, R, I>
} = /*#__PURE__*/ dual(2, (self: Parser.Any, name: string): Parser.Any => map(self, (value) => ({ [name]: value })))

const let_: {
  <N extends string, A extends object, B>(
    name: Exclude<N, keyof A>,
    f: (a: NoInfer<A>) => B
  ): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Simplify<Omit<A, N> & { [K in N]: B }>, E, R, I>
  <A extends object, E, R, I extends Input, N extends string, B>(
    self: Parser<A, E, R, I>,
    name: Exclude<N, keyof A>,
    f: (a: NoInfer<A>) => B
  ): Parser<Simplify<Omit<A, N> & { [K in N]: B }>, E, R, I>
} = /*#__PURE__*/ dual(3, (self: Parser.Any, name: string, transform: (a: any) => unknown): Parser.Any =>
  map(self, (value) => ({ ...value, [name]: transform(value) }))
)

export {
  /**
   * Adds a computed field to the Do record.
   *
   * @since 0.1.0
   * @category do notation
   */
  let_ as let
}

// -----------------------------------------------------------------------------
// Choice
// -----------------------------------------------------------------------------

/**
 * Tries each parser in turn and returns the output of the first that
 * succeeds (winnow's and nom's `alt`).
 *
 * Unrecoverable (`Cut`) and `Incomplete` failures stop the search
 * immediately. If every alternative fails recoverably, the failures are
 * merged: the one that got furthest wins, and failures at the same offset
 * combine their expectations, e.g. `expected "true", "false" or "null"`.
 *
 * @since 0.1.0
 * @category choice
 */
export const alt = <const Ps extends ReadonlyArray<Parser.Any>>(
  ...parsers: Ps
): Parser<
  Parser.Success<Ps[number]>,
  Parser.Error<Ps[number]>,
  Parser.Services<Ps[number]>,
  Parser.InputOf<Ps[number]>
> => {
  const steps = parsers.map((parser) => parser.step)
  const count = steps.length
  if (count === 0) return reject
  if (count === 1) return arrayAt(parsers, 0)
  return described(
    (state: State<any>) => {
      const start = state.pos
      // The branches' failures merged left to right, as `mergeFailures` would,
      // except that the last two failures tied with `failure` wait in `tie1`
      // and `tie2` and are merged only when needed: when a third tie arrives,
      // when a succeeding branch stops where they failed (for the hint), or
      // when the merge is read from the state after `failTies`. An `alt` whose
      // later branch consumes input discards them unmerged.
      let failure: Failure | undefined
      let tie1: Failure | undefined
      let tie2: Failure | undefined
      for (let index = 0; index < count; index++) {
        const arrayAtResult = arrayAt(steps, index)(state)
        if (arrayAtResult !== Fail) {
          if (failure !== undefined && failure.offset === state.pos) {
            let expected = failure.expected
            if (tie1 !== undefined) expected = mergeExpected(expected, tie1.expected)
            if (tie2 !== undefined) expected = mergeExpected(expected, tie2.expected)
            state.setHint(failure.offset, expected)
          }
          return arrayAtResult
        }
        if (state.mode !== "Backtrack") return Fail
        state.rewind(start)
        // The branch's failure, whose own ties (from a nested `alt`) can be taken over unmerged
        const head = state.failureHead
        if (failure === undefined || head.offset > failure.offset) {
          failure = head
          tie1 = state.failureTie1
          tie2 = state.failureTie2
        } else if (head.offset === failure.offset) {
          const stateFailure = state.failure
          if (tie1 === undefined) tie1 = stateFailure
          else if (tie2 === undefined) tie2 = stateFailure
          else {
            failure = mergeTiedFailures(failure, tie1, mergeExpected(failure.expected, tie1.expected))
            tie1 = tie2
            tie2 = stateFailure
          }
        }
      }
      // `failure` is set: there are at least two alternatives, and each one that fails sets it
      if (failure === undefined) return state.failWith("Backtrack", state.failure)
      return tie1 === undefined ? state.failWith("Backtrack", failure) : state.failTies(failure, tie1, tie2)
    },
    "alt",
    { _tag: "Alt", parsers }
  )
}

/**
 * The overloads of {@link dispatch}.
 *
 * @since 0.5.0
 * @category choice
 */
export interface DispatchFn {
  <K, E, R, I extends Input, P extends Parser.Any>(
    selector: Parser<K, E, R, I>,
    cases: (key: K) => P | undefined
  ): Parser<Parser.Success<P>, E | Parser.Error<P>, R | Parser.Services<P>, I & Parser.InputOf<P>>
  <
    K extends PropertyKey,
    E,
    R,
    I extends Input,
    const Cases extends { readonly [key in K]?: Parser.Any },
    Otherwise extends Parser.Any = never
  >(
    selector: Parser<K, E, R, I>,
    cases: Cases,
    otherwise?: Otherwise
  ): Parser<
    Parser.Success<NonNullable<Cases[keyof Cases]> | Otherwise>,
    E | Parser.Error<NonNullable<Cases[keyof Cases]> | Otherwise>,
    R | Parser.Services<NonNullable<Cases[keyof Cases]> | Otherwise>,
    I & Parser.InputOf<NonNullable<Cases[keyof Cases]> | Otherwise>
  >
}

/**
 * Selects the parser to run next based on the output of `selector`, like a
 * `match` over the input (winnow's `dispatch!`). If no case matches, the
 * parser backtracks to where it started.
 *
 * Cases are given either as a record keyed by the selector's output (with
 * an optional `otherwise` parser for unlisted keys, like winnow's `_ =>`
 * arm), or as a function returning a parser (or `undefined` for no match).
 *
 * Prefer a record where the keys are known. Compiled code (see the
 * `Compiler` module) switches on the key and runs every case compiled; the
 * parser a function returns always runs interpreted, and one the function
 * builds (`(c) => Parser.cut(p)`) is rebuilt on every run.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const escape = Parser.preceded(
 *   Token.literal("\\"),
 *   Parser.dispatch(Token.any, {
 *     n: Parser.succeed("\n"),
 *     t: Parser.succeed("\t"),
 *     u: Parser.preceded(Token.literal("{"), Ascii.hexUint).pipe(
 *       Parser.zipLeft(Token.literal("}")),
 *       Parser.map((cp) => String.fromCodePoint(cp))
 *     )
 *   })
 * )
 * ```
 *
 * @since 0.1.0
 * @category choice
 */
export const dispatch: DispatchFn = (
  selector: Parser.Any,
  cases: ((key: any) => Parser.Any | undefined) | Record<PropertyKey, Parser.Any>,
  otherwise?: Parser.Any
) => {
  const choose = Predicate.isFunction(cases)
    ? cases
    : (key: PropertyKey) => (Object.prototype.hasOwnProperty.call(cases, key) ? cases[key] : otherwise)
  const step = selector.step
  return described(
    (state: State<any>) => {
      const start = state.pos
      const key = step(state)
      if (key === Fail) return Fail
      const parser = choose(key)
      if (parser === undefined) {
        state.rewind(start)
        return state.backtrack("Dispatch")
      }
      return parser.step(state)
    },
    "dispatch",
    {
      _tag: "Dispatch",
      selector,
      cases: Predicate.isFunction(cases) ? undefined : cases,
      otherwise: Predicate.isFunction(cases) ? undefined : otherwise,
      choose
    }
  )
}

/**
 * Applies every parser exactly once, in whatever order they match, and
 * returns their outputs in the order the parsers were given (winnow's and
 * nom's `permutation`).
 *
 * @since 0.1.0
 * @category choice
 */
export const permutation = <const Ps extends ReadonlyArray<Parser.Any>>(
  ...parsers: Ps
): Parser<
  { -readonly [K in keyof Ps]: Parser.Success<Ps[K]> },
  Parser.Error<Ps[number]>,
  Parser.Services<Ps[number]>,
  Parser.InputOf<Ps[number]>
> => {
  type Out = { -readonly [K in keyof Ps]: Parser.Success<Ps[K]> }
  const count = parsers.length
  // The parsers inside compile: the step is built from theirs (see `combinator`)
  return combinator(
    parsers,
    (steps) => (state: State<any>) => {
      // A round's failures, merged only if no parser matches in it.
      const ties = new TiedFailures()
      const done = new globalThis.Array<boolean>(count).fill(false)
      const out = new globalThis.Array(count)
      let remaining = count
      while (remaining > 0) {
        ties.clear()
        let matched = false
        for (let index = 0; index < count; index++) {
          if (done[index]) continue
          const start = state.pos
          const arrayAtResult = arrayAt(steps, index)(state)
          if (arrayAtResult !== Fail) {
            out[index] = arrayAtResult
            done[index] = true
            remaining--
            matched = true
            break
          }
          if (state.mode !== "Backtrack") return Fail
          state.rewind(start)
          ties.add(state)
        }
        // Some parser is not done yet, and each one that fails is folded in
        if (!matched) return ties.fail(state)
      }
      // SAFETY: every parser has matched once (`remaining` is 0), and slot
      // `i` holds the output of `parsers[i]`, which is `Parser.Success<Ps[i]>`
      return out as Out
    },
    "permutation"
  )
}

// -----------------------------------------------------------------------------
// Repetition
// -----------------------------------------------------------------------------

const normalizeRange = (range: Range | undefined): [min: number, max: number] => {
  const { max, min } = bounds(range)
  return [min, max]
}

const assertConsumes = (state: State<any>, name: string): Fail =>
  state.failMessage("Cut", "Assert", `\`${name}\` parsers must always consume`)

/** How far a repetition got before a streaming parse ran out of input. */
interface FoldCheckpoint<B> {
  readonly acc: B
  readonly count: number
  /** Where the next element starts. */
  readonly pos: number
}

const saveFold = <B>(state: State<any>, key: Key, entry: number, acc: B, pos: number): void =>
  Resume.save(state, key, entry, { acc, count: 0, pos } satisfies FoldCheckpoint<B>)

const foldImpl = <A, B, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  range: Range | undefined,
  init: () => B,
  transform: (acc: B, a: A) => B,
  name: string,
  node?: Node,
  cond?: (acc: B) => boolean
): Parser<B, E, R, I> => {
  const [min, max] = normalizeRange(range)
  const step = self.step
  // Bounded or not, the repetition checks progress below.
  const key = new Key()
  return described(
    (state) => {
      const entry = state.pos
      let acc: B
      let count = 0
      // SAFETY: `key` belongs to this parser, which saves only
      // `FoldCheckpoint<B>`s under it (and a `Resume.Done`, narrowed below)
      const resumed = state.resume === undefined ? undefined : (Resume.take(state, key, entry) as FoldCheckpoint<B>)
      if (resumed instanceof Resume.Done) {
        state.pos = resumed.pos
        // SAFETY: a `Done` under `key` is recorded by `Resume.done` below,
        // with this fold's result, a `B`
        return resumed.value as B
      }
      if (resumed !== undefined) {
        acc = resumed.acc
        count = resumed.count
        state.pos = resumed.pos
      } else {
        acc = init()
      }
      for (; count < max; count++) {
        if (cond !== undefined && count >= min && !cond(acc)) break
        const start = state.pos
        const stepResult = step(state)
        if (stepResult === Fail) {
          if (state.mode === "Incomplete" && state.resume !== undefined) {
            Resume.save(state, key, entry, { acc, count, pos: start } satisfies FoldCheckpoint<B>)
          }
          if (state.mode !== "Backtrack" || count < min) return Fail
          recover(state, start)
          return Resume.done(state, key, entry, resumed !== undefined, acc)
        }
        if (state.pos === start) return assertConsumes(state, name)
        acc = transform(acc, stepResult)
      }
      return Resume.done(state, key, entry, resumed !== undefined, acc)
    },
    name,
    node ?? { _tag: "Fold", self, init, f: transform, while: cond, name, ...bounds(range) }
  )
}

/**
 * Applies a parser repeatedly, collecting the outputs in an array (winnow's
 * `repeat`, nom's `many0`, `many1`, `many_m_n` and `count`).
 *
 * The range defaults to `{ min: 0 }` (zero or more). A number repeats
 * exactly that many times. With a literal positive `min`, the output is
 * typed as a non-empty array.
 *
 * A parser that succeeds without consuming input fails the repetition with
 * an unrecoverable `Assert` failure, whatever the range (winnow checks only
 * unbounded ones): a bound can come from the input (`Binary.lengthRepeat`).
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const abs = Parser.repeat(Token.literal("ab"), { min: 1 })
 * Parser.parse(abs, "ababab") // Result.succeed(["ab", "ab", "ab"])
 * ```
 *
 * @since 0.1.0
 * @category repetition
 */
export const repeat: {
  <const Rg extends Range = { readonly min: 0 }>(
    range?: Rg
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Repeated<A, Rg>, E, R, I>
  <A, E, R, I extends Input, const Rg extends Range = { readonly min: 0 }>(
    self: Parser<A, E, R, I>,
    range?: Rg
  ): Parser<Repeated<A, Rg>, E, R, I>
} = /*#__PURE__*/ dual(isParserArg, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, range?: Range) =>
  foldImpl<A, Array<A>, E, R, I>(
    self,
    range,
    () => [],
    (acc, value) => {
      acc.push(value)
      return acc
    },
    "repeat",
    { _tag: "Repeat", self, ...bounds(range) }
  )
)

/**
 * Applies a parser repeatedly, folding the outputs into an accumulator
 * (winnow's `repeat(..).fold(..)`, nom's `fold_many0`/`fold_many1`/
 * `fold_many_m_n`).
 *
 * With `while`, the repetition also stops, successfully and without
 * consuming more input, as soon as the predicate is false of the
 * accumulator. It is checked before each element once `range.min` elements
 * have been folded, so `min` still holds.
 *
 * @example
 * ```ts
 * import { Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * // Keeps the first two digits, leaving the rest unparsed
 * const two = Parser.fold(Token.oneOf("0123456789"), {
 *   init: () => "",
 *   f: (acc, d) => acc + d,
 *   while: (acc) => acc.length < 2
 * })
 * Parser.parsePeek(two, "1234") // Result.succeed(["34", "12"])
 * ```
 *
 * @since 0.1.0
 * @category repetition
 */
export const fold: {
  <A, B>(options: {
    readonly init: () => B
    readonly f: (acc: B, a: A) => B
    readonly range?: Range
    readonly while?: (acc: B) => boolean
  }): <E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<B, E, R, I>
  <A, E, R, I extends Input, B>(
    self: Parser<A, E, R, I>,
    options: {
      readonly init: () => B
      readonly f: (acc: B, a: A) => B
      readonly range?: Range
      readonly while?: (acc: B) => boolean
    }
  ): Parser<B, E, R, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B>(
    self: Parser<A, E, R, I>,
    options: {
      readonly init: () => B
      readonly f: (acc: B, a: A) => B
      readonly range?: Range
      readonly while?: (acc: B) => boolean
    }
  ): Parser<B, E, R, I> => foldImpl(self, options.range, options.init, options.f, "fold", undefined, options.while)
)

/**
 * Applies `self` repeatedly until `end` succeeds, returning the collected
 * outputs and the output of `end` (winnow's `repeat_till`, nom's
 * `many_till`).
 *
 * @since 0.1.0
 * @category repetition
 */
export const repeatTill: {
  <B, E2, R2, I2 extends Input, const Rg extends Range = { readonly min: 0 }>(
    end: Parser<B, E2, R2, I2>,
    range?: Rg
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<[Repeated<A, Rg>, B], E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input, const Rg extends Range = { readonly min: 0 }>(
    self: Parser<A, E, R, I>,
    end: Parser<B, E2, R2, I2>,
    range?: Rg
  ): Parser<[Repeated<A, Rg>, B], E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  isTwoParserArgs,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    end: Parser<B, E2, R2, I2>,
    range?: Range
  ): Parser<[Array<A>, B], E | E2, R | R2, I & I2> => {
    const [min, max] = normalizeRange(range)
    const step = self.step
    const endStep = end.step
    return described(
      (state) => {
        const acc: Array<A> = []
        while (true) {
          const start = state.pos
          let endFailure: Failure | undefined
          if (acc.length >= min) {
            const endStepResult = endStep(state)
            if (endStepResult !== Fail) return [acc, endStepResult]
            if (state.mode !== "Backtrack") return Fail
            endFailure = state.failure
            state.rewind(start)
            if (acc.length >= max) return Fail
          }
          const stepResult = step(state)
          if (stepResult === Fail) {
            if (endFailure !== undefined && state.mode === "Backtrack") {
              state.failWith("Backtrack", mergeFailures(endFailure, state.failure))
            }
            return Fail
          }
          if (state.pos === start) return assertConsumes(state, "repeatTill")
          acc.push(stepResult)
        }
      },
      "repeatTill",
      { _tag: "RepeatTill", self, end, ...bounds(range) }
    )
  }
)

/** How far `separated` got: the elements so far, and where the next separator starts. */
interface SeparatedCheckpoint<A> {
  readonly acc: Array<A>
  readonly pos: number
}

/**
 * Applies `self` repeatedly, separated by `separator`, collecting the
 * outputs of `self` (winnow's `separated`, nom's `separated_list0` and
 * `separated_list1`). A trailing separator is not consumed.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const csv = Parser.separated(Ascii.decInt, Token.literal(","))
 * Parser.parse(csv, "1,2,3") // Result.succeed([1, 2, 3])
 * ```
 *
 * @since 0.1.0
 * @category repetition
 */
export const separated: {
  <S, E2, R2, I2 extends Input, const Rg extends Range = { readonly min: 0 }>(
    separator: Parser<S, E2, R2, I2>,
    range?: Rg
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Repeated<A, Rg>, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, S, E2, R2, I2 extends Input, const Rg extends Range = { readonly min: 0 }>(
    self: Parser<A, E, R, I>,
    separator: Parser<S, E2, R2, I2>,
    range?: Rg
  ): Parser<Repeated<A, Rg>, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  isTwoParserArgs,
  <A, E, R, I extends Input, S, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    separator: Parser<S, E2, R2, I2>,
    range?: Range
  ): Parser<Array<A>, E | E2, R | R2, I & I2> => {
    const [min, max] = normalizeRange(range)
    const step = self.step
    const sepStep = separator.step
    // Bounded or not, the repetition checks progress below.
    const key = new Key()
    return described(
      (state) => {
        const entry = state.pos
        let acc: Array<A>
        // SAFETY: `key` belongs to this parser, which saves only
        // `SeparatedCheckpoint<A>`s under it (and a `Resume.Done`, narrowed below)
        const resumed =
          state.resume === undefined ? undefined : (Resume.take(state, key, entry) as SeparatedCheckpoint<A>)
        if (resumed instanceof Resume.Done) {
          state.pos = resumed.pos
          // SAFETY: a `Done` under `key` is recorded by `Resume.done` below,
          // with the elements collected, an `Array<A>`
          return resumed.value as Array<A>
        }
        if (resumed !== undefined) {
          acc = resumed.acc
          state.pos = resumed.pos
        } else {
          acc = []
          if (max === 0) return acc
          const start = state.pos
          const first = step(state)
          if (first === Fail) {
            if (state.mode !== "Backtrack" || min > 0) return Fail
            recover(state, start)
            return acc
          }
          acc.push(first)
        }
        while (acc.length < max) {
          const start = state.pos
          if (sepStep(state) === Fail) {
            if (state.mode === "Incomplete" && state.resume !== undefined) {
              Resume.save(state, key, entry, { acc, pos: start } satisfies SeparatedCheckpoint<A>)
            }
            if (state.mode !== "Backtrack" || acc.length < min) return Fail
            recover(state, start)
            return Resume.done(state, key, entry, resumed !== undefined, acc)
          }
          if (state.pos === start) return assertConsumes(state, "separated")
          const stepResult = step(state)
          if (stepResult === Fail) {
            if (state.mode === "Incomplete" && state.resume !== undefined) {
              Resume.save(state, key, entry, { acc, pos: start } satisfies SeparatedCheckpoint<A>)
            }
            if (state.mode !== "Backtrack" || acc.length < min) return Fail
            state.rewind(start)
            return Resume.done(state, key, entry, resumed !== undefined, acc)
          }
          acc.push(stepResult)
        }
        return Resume.done(state, key, entry, resumed !== undefined, acc)
      },
      "separated",
      { _tag: "Separated", self, separator, ...bounds(range) }
    )
  }
)

/**
 * Parses one or more `self` separated by `separator`, folding them from the
 * left with the separator's output: `((a op b) op c)` (winnow's
 * `separated_foldl1`). This is the classic way to parse left-associative
 * binary operators.
 *
 * @example
 * ```ts
 * import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const sum = Parser.separatedFoldl1(
 *   Ascii.decInt,
 *   Parser.alt(Token.literal("+"), Token.literal("-")),
 *   (l, op, r) => op === "+" ? l + r : l - r
 * )
 * Parser.parse(sum, "10-3+2") // Result.succeed(9)
 * ```
 *
 * @since 0.1.0
 * @category repetition
 */
export const separatedFoldl1 = <A, E, R, I extends Input, S, E2, R2, I2 extends Input>(
  self: Parser<A, E, R, I>,
  separator: Parser<S, E2, R2, I2>,
  op: (left: A, separator: S, right: A) => A
): Parser<A, E | E2, R | R2, I & I2> => {
  const step = self.step
  const sepStep = separator.step
  const key = new Key()
  return described(
    (state) => {
      const entry = state.pos
      // SAFETY: `key` belongs to this parser, which saves only
      // `FoldCheckpoint<A>`s under it, through `saveFold` (and a
      // `Resume.Done`, narrowed below)
      const resumed = state.resume === undefined ? undefined : (Resume.take(state, key, entry) as FoldCheckpoint<A>)
      let acc: A | Fail
      if (resumed instanceof Resume.Done) {
        state.pos = resumed.pos
        // SAFETY: a `Done` under `key` is recorded by `Resume.done` below,
        // with the folded value, an `A`
        return resumed.value as A
      }
      if (resumed !== undefined) {
        acc = resumed.acc
        state.pos = resumed.pos
      } else {
        acc = step(state)
        if (acc === Fail) return Fail
      }
      while (true) {
        const start = state.pos
        const sepStepResult = sepStep(state)
        if (sepStepResult === Fail) {
          if (state.mode === "Incomplete" && state.resume !== undefined) saveFold(state, key, entry, acc, start)
          if (state.mode !== "Backtrack") return Fail
          recover(state, start)
          return Resume.done(state, key, entry, resumed !== undefined, acc)
        }
        if (state.pos === start) return assertConsumes(state, "separatedFoldl1")
        const stepResult = step(state)
        if (stepResult === Fail) {
          if (state.mode === "Incomplete" && state.resume !== undefined) saveFold(state, key, entry, acc, start)
          if (state.mode !== "Backtrack") return Fail
          state.rewind(start)
          return Resume.done(state, key, entry, resumed !== undefined, acc)
        }
        acc = op(acc, sepStepResult, stepResult)
      }
    },
    "separatedFoldl1",
    { _tag: "SeparatedFold", self, separator, op, right: false }
  )
}

/**
 * Parses one or more `self` separated by `separator`, folding them from the
 * right with the separator's output: `(a op (b op c))` (winnow's
 * `separated_foldr1`). Useful for right-associative operators such as
 * exponentiation.
 *
 * @since 0.1.0
 * @category repetition
 */
export const separatedFoldr1 = <A, E, R, I extends Input, S, E2, R2, I2 extends Input>(
  self: Parser<A, E, R, I>,
  separator: Parser<S, E2, R2, I2>,
  op: (left: A, separator: S, right: A) => A
): Parser<A, E | E2, R | R2, I & I2> => {
  const step = self.step
  const sepStep = separator.step
  return described(
    (state) => {
      const first = step(state)
      if (first === Fail) return Fail
      const values: NonEmpty<A> = [first]
      const seps: Array<S> = []
      while (true) {
        const start = state.pos
        const sepStepResult = sepStep(state)
        if (sepStepResult === Fail) {
          if (state.mode !== "Backtrack") return Fail
          recover(state, start)
          break
        }
        if (state.pos === start) return assertConsumes(state, "separatedFoldr1")
        const stepResult = step(state)
        if (stepResult === Fail) {
          if (state.mode !== "Backtrack") return Fail
          state.rewind(start)
          break
        }
        seps.push(sepStepResult)
        values.push(stepResult)
      }
      let acc: A = Array.lastNonEmpty(values)
      for (let index = seps.length - 1; index >= 0; index--) {
        acc = op(Array.getUnsafe(values, index), Array.getUnsafe(seps, index), acc)
      }
      return acc
    },
    "separatedFoldr1",
    { _tag: "SeparatedFold", self, separator, op, right: true }
  )
}

// -----------------------------------------------------------------------------
// Services
// -----------------------------------------------------------------------------

/**
 * Accesses a service from the parser's context. Services take the place of
 * winnow's `Stateful` input: they can hold configuration, or mutable state
 * such as an indentation stack or a symbol table.
 *
 * Services are provided with {@link provideService} / {@link provide}, with
 * the `context` option of the runners, or taken from the surrounding Effect
 * by {@link parseEffect}.
 *
 * Mutations made to a service's state are not undone on backtracking (as
 * with winnow's `Stateful`).
 *
 * @example
 * ```ts
 * import { Context } from "effect"
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * class Radix extends Context.Service<Radix, number>()("Radix") {}
 *
 * const number = Parser.service(Radix).pipe(
 *   Parser.flatMap((radix) =>
 *     Ascii.alphanumeric1.pipe(Parser.map((digits) => parseInt(digits, radix)))
 *   )
 * )
 *
 * Parser.parse(Parser.provideService(number, Radix, 16), "ff") // Result.succeed(255)
 * ```
 *
 * @since 0.1.0
 * @category services
 */
export const service = <Id, S>(key: Context.Key<Id, S>): Parser<S, never, Id, Input> =>
  described((state) => Context.getUnsafe(state.context, key), "service", serviceNode)

const serviceNode: Node = { _tag: "Service" }

/**
 * Provides a service to a parser.
 *
 * @since 0.1.0
 * @category services
 */
export const provideService: {
  <Id, S>(
    key: Context.Key<Id, S>,
    service: NoInfer<S>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, Exclude<R, Id>, I>
  <A, E, R, I extends Input, Id, S>(
    self: Parser<A, E, R, I>,
    key: Context.Key<Id, S>,
    service: NoInfer<S>
  ): Parser<A, E, Exclude<R, Id>, I>
} = /*#__PURE__*/ dual(
  3,
  <A, E, R, I extends Input, Id, S>(
    self: Parser<A, E, R, I>,
    key: Context.Key<Id, S>,
    service: S
  ): Parser<A, E, Exclude<R, Id>, I> => {
    const step = self.step
    return described(
      (state) => {
        const prev = state.context
        state.context = Context.add(prev, key, service)
        try {
          return step(state)
        } finally {
          state.context = prev
        }
      },
      labelOf(self),
      { _tag: "Provide", self }
    )
  }
)

/**
 * Provides a context of services to a parser.
 *
 * @since 0.1.0
 * @category services
 */
export const provide: {
  <R2>(
    context: Context.Context<R2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, Exclude<R, R2>, I>
  <A, E, R, I extends Input, R2>(
    self: Parser<A, E, R, I>,
    context: Context.Context<R2>
  ): Parser<A, E, Exclude<R, R2>, I>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, R2>(
    self: Parser<A, E, R, I>,
    context: Context.Context<R2>
  ): Parser<A, E, Exclude<R, R2>, I> => {
    const step = self.step
    return described(
      (state) => {
        const prev = state.context
        state.context = Context.merge(prev, context)
        try {
          return step(state)
        } finally {
          state.context = prev
        }
      },
      labelOf(self),
      { _tag: "Provide", self }
    )
  }
)

// -----------------------------------------------------------------------------
// Error recovery
// -----------------------------------------------------------------------------

/**
 * Error recovery: if the parser fails, record the failure, skip input with
 * `recover`, and continue with `Option.none()` (winnow's `resume_after`).
 * `recover` runs from where `self` started, not from where it failed.
 *
 * Recovery is only active when running with {@link parseRecoverable}. Under
 * the other runners the parser behaves like `Parser.asSome(self)`.
 *
 * @since 0.1.0
 * @category error recovery
 */
export const resumeAfter: {
  <B, E2, R2, I2 extends Input>(
    recover: Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<Option.Option<A>, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    recover: Parser<B, E2, R2, I2>
  ): Parser<Option.Option<A>, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    recover: Parser<B, E2, R2, I2>
  ): Parser<Option.Option<A>, E | E2, R | R2, I & I2> => {
    const step = self.step
    const recoverStep = recover.step
    return described(
      (state) => {
        const start = state.pos
        const stepResult = step(state)
        if (stepResult !== Fail) return Option.some(stepResult)
        if (state.recovered === undefined || state.mode === "Incomplete") return Fail
        const failure = state.failure
        const mode = state.mode
        state.rewind(start)
        if (recoverStep(state) === Fail) return state.failWith(mode, failure)
        state.recovered.push(failure)
        state.syntax?.skipped(start, failure, mode)
        return Option.none()
      },
      labelOf(self),
      { _tag: "ResumeAfter", self, recover }
    )
  }
)

/**
 * Error recovery: if the parser fails, record the failure, skip input with
 * `recover`, and try the parser again (winnow's `retry_after`).
 * `recover` runs from where `self` started, not from where it failed.
 *
 * Recovery is only active when running with {@link parseRecoverable}. Under
 * the other runners the parser behaves like `self`.
 *
 * @since 0.1.0
 * @category error recovery
 */
export const retryAfter: {
  <B, E2, R2, I2 extends Input>(
    recover: Parser<B, E2, R2, I2>
  ): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E | E2, R | R2, I & I2>
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    recover: Parser<B, E2, R2, I2>
  ): Parser<A, E | E2, R | R2, I & I2>
} = /*#__PURE__*/ dual(
  2,
  <A, E, R, I extends Input, B, E2, R2, I2 extends Input>(
    self: Parser<A, E, R, I>,
    recover: Parser<B, E2, R2, I2>
  ): Parser<A, E | E2, R | R2, I & I2> => {
    const step = self.step
    const recoverStep = recover.step
    return described(
      (state) => {
        while (true) {
          const start = state.pos
          const stepResult = step(state)
          if (stepResult !== Fail) return stepResult
          if (state.recovered === undefined || state.mode === "Incomplete") return Fail
          const failure = state.failure
          const mode = state.mode
          state.rewind(start)
          if (recoverStep(state) === Fail || state.pos === start) return state.failWith(mode, failure)
          state.recovered.push(failure)
          state.syntax?.skipped(start, failure, mode)
        }
      },
      labelOf(self),
      { _tag: "RetryAfter", self, recover }
    )
  }
)

// -----------------------------------------------------------------------------
// Debugging
// -----------------------------------------------------------------------------

/**
 * Traces the execution of a parser (winnow's `trace`). When a tracer is
 * installed (see the `trace` option of {@link parse}), `Enter` and `Exit`
 * events are reported for each traced parser; otherwise tracing has no
 * effect.
 *
 * @since 0.1.0
 * @category debugging
 */
export const trace: {
  (name: string): <A, E, R, I extends Input>(self: Parser<A, E, R, I>) => Parser<A, E, R, I>
  <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I>
} = /*#__PURE__*/ dual(2, <A, E, R, I extends Input>(self: Parser<A, E, R, I>, name: string): Parser<A, E, R, I> => {
  const step = self.step
  return described(
    (state) => {
      const tracer = state.tracer
      if (tracer === undefined) return step(state)
      const start = state.pos
      const depth = state.depth
      tracer({ _tag: "Enter", name, depth, offset: start, state })
      state.depth = depth + 1
      const stepResult = step(state)
      state.depth = depth
      tracer({
        _tag: "Exit",
        name,
        depth,
        offset: start,
        endOffset: state.pos,
        result: stepResult === Fail ? state.mode : "Ok",
        state
      })
      return stepResult
    },
    name,
    { _tag: "Trace", self, name }
  )
})

const preview = (state: State<any>, offset: number): string => {
  const input = state.input
  if (Predicate.isString(input)) {
    const sliceText = input.slice(offset, offset + 24)
    return JSON.stringify(sliceText) + (offset + 24 < input.length ? "…" : "∅")
  }
  if (input instanceof Uint8Array) {
    return globalThis.Array.from(input.subarray(offset, offset + 12), (index) =>
      index.toString(16).padStart(2, "0")
    ).join(" ")
  }
  return `[${offset}/${input.length}]`
}

/** One line of the indented trace, as {@link consoleTracer} writes it. */
const formatTraceEvent = (event: TraceEvent): string => {
  const indent = "  ".repeat(event.depth)
  if (Predicate.isTagged(event, "Enter"))
    return `${indent}> ${event.name} @${event.offset} | ${preview(event.state, event.offset)}`
  const consumed = event.endOffset - event.offset
  return `${indent}< ${event.name} | ${event.result === "Ok" ? `+${consumed}` : event.result}`
}

/**
 * A tracer that writes an indented trace to `console.log`, similar to
 * winnow's `debug` feature. To send the trace through Effect's `Logger`
 * instead, use {@link collectingTracer}.
 *
 * @since 0.1.0
 * @category debugging
 */
export const consoleTracer = (event: TraceEvent): void => {
  console.log(formatTraceEvent(event))
}

/**
 * A tracer that records events instead of writing them, returned by
 * {@link collectingTracer}.
 *
 * @since 0.7.0
 * @category debugging
 */
export interface CollectingTracer {
  /** The tracer to pass as the `trace` option of a runner. */
  readonly tracer: (event: TraceEvent) => void
  /**
   * The events reported so far, in order. An event's `state` is the live
   * cursor, which has moved on since: read `offset` and `endOffset` instead.
   */
  readonly events: ReadonlyArray<TraceEvent>
  /**
   * Logs the trace recorded so far with `Effect.logDebug`, one entry per
   * event, in the indented format of {@link consoleTracer}. Debug entries are
   * dropped below the default minimum log level, so lower
   * `References.MinimumLogLevel` to see them.
   */
  readonly log: Effect.Effect<void>
}

/**
 * Makes a tracer that records the trace of a run, to log it through Effect's
 * `Logger` afterwards: the tracer only records each event and its line of
 * trace, with no I/O inside the parse, and `log` writes them with
 * `Effect.logDebug`. Use a new one for each run.
 *
 * @example
 * ```ts
 * import { Effect, References } from "effect"
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * const number = Parser.trace(Ascii.digit1, "number")
 * const { tracer, log } = Parser.collectingTracer()
 * Parser.parse(number, "42", { trace: tracer })
 *
 * // logs `> number @0 | "42"∅` then `< number | +2`
 * Effect.runSync(log.pipe(Effect.provideService(References.MinimumLogLevel, "Debug")))
 * ```
 *
 * @since 0.7.0
 * @category debugging
 */
export const collectingTracer = (): CollectingTracer => {
  const events: Array<TraceEvent> = []
  const lines: Array<string> = []
  return {
    tracer: (event) => {
      events.push(event)
      lines.push(formatTraceEvent(event))
    },
    events,
    log: Effect.suspend(() =>
      Effect.forEach(lines.slice(), (line) => Effect.logDebug(line), { concurrency: 1, discard: true })
    )
  }
}

// -----------------------------------------------------------------------------
// Compiled parsers
// -----------------------------------------------------------------------------

/** Returned by {@link runCompiled} when there is no compiled form to run. */
const NotCompiled: unique symbol = /*#__PURE__*/ Symbol("NotCompiled")

/**
 * Runs the compiled form of `self`, if it has one: returns its value, or
 * `Fail` when it failed (or, with `whole`, did not consume the whole
 * input), in which case the state must be thrown away. `resumable` selects
 * the build that handles partial input.
 */
const runCompiled = <A, I extends Input>(
  self: Parser<A, unknown, unknown, I>,
  state: State<I>,
  whole: boolean,
  resumable = false
): A | Fail | typeof NotCompiled => {
  if (state.tracer !== undefined || state.recovered !== undefined) return NotCompiled
  const compiled = Registry.compiled(self, state.inputKind, resumable)
  if (compiled?.step === undefined) return NotCompiled
  const value = Run.runCompiled(compiled.step, compiled.guarded, state)
  if (value === Fail || (whole && state.pos < state.end)) return Fail
  // SAFETY: the compilers never change semantics (the differential suites
  // check it), so `self`'s compiled step returns what its step returns, an `A`
  return value as A
}

// -----------------------------------------------------------------------------
// Running
// -----------------------------------------------------------------------------

/**
 * Options accepted by the runners.
 *
 * @since 0.1.0
 * @category running
 */
export interface ParseOptions {
  /**
   * Install a tracer for {@link trace}d parsers: `true` uses
   * {@link consoleTracer}.
   */
  readonly trace?: boolean | ((event: TraceEvent) => void)
  /**
   * Where to start parsing (default `0`): in code units for strings, bytes
   * for byte input and elements for arrays. The result is that of parsing
   * `input.slice(offset)`, but without copying the input, and every offset
   * (`parsePartial`'s `Done`, `location`, spans, `ParseError.offset` and its
   * line and column) is a position in the whole input. This is what an
   * incremental driver, such as a lexer reading one token at a time from a
   * buffer, needs: compiled parsers run compiled from any offset.
   *
   * Throws a `RangeError` unless it is an integer from `0` to the input's
   * length.
   */
  readonly offset?: number
}

/**
 * Options accepted by the runners for parsers that require services.
 *
 * @since 0.1.0
 * @category running
 */
export interface ParseOptionsWithContext<R> extends ParseOptions {
  readonly context: Context.Context<R>
}

const makeState = <I extends Input>(
  input: I | Source<I>,
  options: (ParseOptions & { readonly context?: Context.Context<any> }) | undefined,
  partial: boolean
): State<I> => {
  const offset = options?.offset
  const state = new State(input, { partial, context: options?.context ?? Context.empty(), offset: offset ?? 0 })
  if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0 && offset <= state.end)) {
    throw new RangeError(`Invalid offset ${offset} for an input of length ${state.end}`)
  }
  const optionsTrace = options?.trace
  if (optionsTrace !== undefined && optionsTrace !== false)
    state.tracer = optionsTrace === true ? consoleTracer : optionsTrace
  return state
}

const toError = <E>(state: State<any>): ParseError.ParseError<E> =>
  ParseError.fromFailure<E>(state.input, state.reportedFailure(), state.mode, state.encoding)

/** Runs a parser against a complete input, compiled when possible. */
const parseComplete = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options: (ParseOptions & { readonly context?: Context.Context<any> }) | undefined
): Result.Result<A, ParseError.ParseError<E>> => {
  const state = makeState(input, options, false)
  const compiled = runCompiled(self, state, true)
  if (compiled === NotCompiled) return runComplete(self, state)
  if (compiled !== Fail) return Result.succeed(compiled)
  // Re-run interpreted for the diagnostics
  return runComplete(self, makeState(input, options, false))
}

const runComplete = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  state: State<I>
): Result.Result<A, ParseError.ParseError<E>> => {
  const value = Stack.run(self.step, state, self)
  if (value === Fail) return Result.fail(toError(state))
  if (state.pos < state.end) {
    state.backtrack("Eof", expectedEof)
    return Result.fail(toError(state))
  }
  return Result.succeed(value)
}

/**
 * The overloads of {@link parse}.
 *
 * @since 0.5.0
 * @category running
 */
export interface ParseFn {
  <A, E, I extends Input>(
    self: Parser<A, E, never, I>,
    input: NoInfer<Source<I>>,
    options?: ParseOptions
  ): Result.Result<A, ParseError.ParseError<E>>
  <A, E, R, I extends Input>(
    self: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): Result.Result<A, ParseError.ParseError<E>>
}

/**
 * Runs a parser against a complete input, requiring the whole input to be
 * consumed (winnow's `Parser::parse`).
 *
 * @example
 * ```ts
 * import { Result } from "effect"
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parse(Ascii.decInt, "-42") // Result.succeed(-42)
 * Result.isFailure(Parser.parse(Ascii.decInt, "42x")) // true
 * ```
 *
 * @since 0.1.0
 * @category running
 */
export const parse: ParseFn = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): Result.Result<A, ParseError.ParseError<E>> => parseComplete(self, input, options)

/**
 * The overloads of {@link parseSync}.
 *
 * @since 0.5.0
 * @category running
 */
export interface ParseSyncFn {
  <A, E, I extends Input>(self: Parser<A, E, never, I>, input: NoInfer<Source<I>>, options?: ParseOptions): A
  <A, E, R, I extends Input>(
    self: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): A
}

/**
 * Like {@link parse}, but throws the `ParseError` on failure.
 *
 * @since 0.1.0
 * @category running
 */
export const parseSync: ParseSyncFn = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): A => {
  const result = parseComplete(self, input, options)
  if (Result.isSuccess(result)) return result.success
  // A returned error carries no stack; a thrown one points at the caller
  if (Predicate.hasProperty(Error, "captureStackTrace")) Error.captureStackTrace(result.failure, parseSync)
  throw result.failure
}

/**
 * The overloads of {@link parsePeek}.
 *
 * @since 0.5.0
 * @category running
 */
export interface ParsePeekFn {
  <A, E, I extends Input>(
    self: Parser<A, E, never, I>,
    input: NoInfer<Source<I>>,
    options?: ParseOptions
  ): Result.Result<[remaining: Slice<I>, output: A], ParseError.ParseError<E>>
  <A, E, R, I extends Input>(
    self: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): Result.Result<[remaining: Slice<I>, output: A], ParseError.ParseError<E>>
}

/**
 * Runs a parser against the start of an input, returning the remaining
 * input along with the output, nom-style (winnow's `parse_peek`, nom's
 * `IResult`).
 *
 * The parser ended at offset `input.length - remaining.length`, which is
 * how a caller running from an `offset` (see {@link ParseOptions}) finds
 * where to continue.
 *
 * @since 0.1.0
 * @category running
 */
export const parsePeek: ParsePeekFn = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): Result.Result<[remaining: Slice<I>, output: A], ParseError.ParseError<E>> => {
  let state = makeState(input, options, false)
  const compiled = runCompiled(self, state, false)
  if (compiled !== NotCompiled && compiled !== Fail) {
    return Result.succeed([state.slice(state.pos, state.end), compiled])
  }
  if (compiled === Fail) state = makeState(input, options, false)
  const value = Stack.run(self.step, state, self)
  if (value === Fail) return Result.fail(toError(state))
  return Result.succeed([state.slice(state.pos, state.end), value])
}

/**
 * The outcome of parsing a partial (streaming) input.
 *
 * - `Done`: the parser succeeded, consuming input up to `offset`.
 * - `Incomplete`: more input is needed (`needed` tokens, if known).
 *
 * @since 0.1.0
 * @category running
 */
export type PartialResult<A> =
  | { readonly _tag: "Done"; readonly value: A; readonly offset: number }
  | { readonly _tag: "Incomplete"; readonly needed: Option.Option<number> }

/**
 * The overloads of {@link parsePartial}.
 *
 * @since 0.5.0
 * @category running
 */
export interface ParsePartialFn {
  <A, E, I extends Input>(
    self: Parser<A, E, never, I>,
    input: NoInfer<Source<I>>,
    options?: ParseOptions
  ): Result.Result<PartialResult<A>, ParseError.ParseError<E>>
  <A, E, R, I extends Input>(
    self: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): Result.Result<PartialResult<A>, ParseError.ParseError<E>>
}

/**
 * Runs a parser against a *partial* input, i.e. a chunk of a stream that may
 * be followed by more data (winnow's `Partial`, nom's `streaming` parsers).
 * Token parsers that reach the end of the chunk report `Incomplete` instead
 * of failing or succeeding early.
 *
 * The parser does not have to consume the whole input; the returned
 * `offset` says where it stopped. It is a position in the whole input, so
 * with the `offset` option (see {@link ParseOptions}) it is where the next
 * parse starts.
 *
 * A parser compiled with the `Compiler` module runs compiled, with a build
 * that handles partial input. When it fails or needs more input, it runs again
 * interpreted, so `Incomplete`'s `needed` and every `ParseError` are the
 * interpreter's.
 *
 * @example
 * ```ts
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parsePartial(Ascii.digit1, "123")
 * // Result.succeed({ _tag: "Incomplete", needed: Option.some(1) })
 * Parser.parsePartial(Ascii.digit1, "123;")
 * // Result.succeed({ _tag: "Done", value: "123", offset: 3 })
 * ```
 *
 * @since 0.1.0
 * @category running
 */
export const parsePartial: ParsePartialFn = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): Result.Result<PartialResult<A>, ParseError.ParseError<E>> => {
  let state = makeState(input, options, true)
  const compiled = runCompiled(self, state, false, true)
  if (compiled !== NotCompiled && compiled !== Fail) {
    return Result.succeed({ _tag: "Done", value: compiled, offset: state.pos })
  }
  // Compiled code reports `Incomplete` where the interpreter does, with the same failure: the leaf that
  // ran out of input is the interpreter's own step, or records what it would. Only an error needs the re-run.
  if (compiled === Fail && state.mode === "Incomplete") return Result.succeed(incompleteOf(state))
  // Re-run interpreted for `needed` and the diagnostics
  if (compiled === Fail) state = makeState(input, options, true)
  const value = Stack.run(self.step, state, self)
  if (value !== Fail) return Result.succeed({ _tag: "Done", value, offset: state.pos })
  if (state.mode === "Incomplete") return Result.succeed(incompleteOf(state))
  return Result.fail(toError(state))
}

/** The `Incomplete` result of a state whose parse ran out of partial input. */
const incompleteOf = <A>(state: State<any>): PartialResult<A> => {
  const needed = state.failure.needed
  return { _tag: "Incomplete", needed: needed > 0 ? Option.some(needed) : Option.none() }
}

/**
 * Runs a parser against a complete input as an `Effect`. Services required
 * by the parser are taken from the Effect's context.
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { Ascii, Parser } from "@thomasfosterau/effect-parse"
 *
 * const program = Effect.gen(function*() {
 *   const n = yield* Parser.parseEffect(Ascii.decInt, "42")
 *   return n + 1
 * })
 * ```
 *
 * @since 0.1.0
 * @category running
 */
export const parseEffect = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: NoInfer<Source<I>>,
  options?: ParseOptions
): Effect.Effect<A, ParseError.ParseError<E>, R> =>
  Effect.flatMap(Effect.context<R>(), (context) =>
    Effect.fromResult(parseComplete(self, input, { ...options, context }))
  )

/**
 * Runs a parser on a state you own, from `state.pos`, and returns its output
 * or {@link Fail}: like calling `self.step(state)`, but using the parser's
 * compiled form when it has one (see the `Compiler` module). This is the
 * runner for drivers that make many small runs over one buffer, such as a
 * lexer reading one token at a time: keep one `Input.State` and
 * `reset` it (`Input.State.reset`) before each run, and no run allocates a
 * state, a `Result` or a slice.
 *
 * On success the cursor is where the parser stopped. On failure the state
 * holds the interpreter's failure (`mode`, `failure`, and what
 * `reportedFailure()` returns): a compiled run that fails is thrown away and
 * the parser's step runs again from the same position. A partial state
 * (`partial: true`) runs the compiled build that handles partial input, so
 * `Incomplete` is reported as the step would report it. Under a tracer,
 * with recovery on or inside a `Syntax` parse, the step runs interpreted.
 *
 * A driver that only needs to know *that* a parser failed (it tries
 * another, or skips a character) can pass `{ diagnostics: false }` to skip
 * the interpreted re-run; see {@link RunOptions}.
 *
 * Compiled code records no hints or furthest failure when it succeeds, so
 * a later failure on the same state can list fewer expectations than one
 * after interpreted runs would: reset the state between runs (as above) and
 * its errors are the ones {@link parse} reports. Deep nesting fails with an
 * unrecoverable `TooDeep` failure instead of throwing, as in the other
 * runners.
 *
 * @example
 * ```ts
 * import { Ascii, Compiler, Input, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const token = Compiler.jit(Parser.preceded(Ascii.space0, Parser.alt(Ascii.alpha1, Token.oneOf("+-"))))
 *
 * const tokens = (text: string): Array<string> => {
 *   const state = new Input.State(text)
 *   const out: Array<string> = []
 *   while (state.pos < state.end) {
 *     const t = Parser.run(token, state.reset(state.pos))
 *     if (t === Input.Fail) break
 *     out.push(t)
 *   }
 *   return out
 * }
 *
 * tokens("a + b") // ["a", "+", "b"]
 * ```
 *
 * @since 0.2.0
 * @category running
 */
export const run = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  state: State<I>,
  options?: RunOptions
): A | Fail => Run.runOn(self, self.step, state, options?.diagnostics !== false)

/**
 * Options for {@link run}.
 *
 * @since 0.2.0
 * @category running
 */
export interface RunOptions {
  /**
   * Whether a failure records the interpreter's diagnostics (default
   * `true`). With `false`, a compiled run that fails is not run again
   * interpreted: the state's `mode` (`Backtrack`, `Cut` or `Incomplete`)
   * is set and the cursor is back where the run started, but `failure`,
   * hints and the furthest failure are left as they were. For drivers that
   * try a parser and move on when it fails, without reporting why, this
   * halves the cost of each failure. Parsers that run interpreted record
   * their diagnostics either way.
   */
  readonly diagnostics?: boolean
}

/**
 * The outcome of {@link parseRecoverable}.
 *
 * @since 0.1.0
 * @category running
 */
export interface RecoverableResult<A, E> {
  /** The output, if parsing ultimately succeeded. */
  readonly value: Option.Option<A>
  /** Every error encountered: recovered ones, then the fatal one (if any). */
  readonly errors: ReadonlyArray<ParseError.ParseError<E>>
}

/**
 * The overloads of {@link parseRecoverable}.
 *
 * @since 0.5.0
 * @category running
 */
export interface ParseRecoverableFn {
  <A, E, I extends Input>(
    self: Parser<A, E, never, I>,
    input: NoInfer<Source<I>>,
    options?: ParseOptions
  ): RecoverableResult<A, E>
  <A, E, R, I extends Input>(
    self: Parser<A, E, R, I>,
    input: NoInfer<Source<I>>,
    options: ParseOptionsWithContext<R>
  ): RecoverableResult<A, E>
}

/**
 * Runs a parser with error recovery enabled (winnow's `Recoverable`
 * stream). Failures handled by {@link resumeAfter} and {@link retryAfter}
 * are collected instead of aborting the parse.
 *
 * @since 0.1.0
 * @category running
 */
export const parseRecoverable: ParseRecoverableFn = <A, E, R, I extends Input>(
  self: Parser<A, E, R, I>,
  input: I | Source<I>,
  options?: ParseOptions & { readonly context?: Context.Context<R> }
): RecoverableResult<A, E> => {
  const state = makeState(input, options, false)
  const recovered: Array<Failure> = []
  state.recovered = recovered
  const result = runComplete(self, state)
  const errors = recovered.map((failure) =>
    ParseError.fromFailure<E>(state.input, failure, "Backtrack", state.encoding)
  )
  if (Result.isSuccess(result)) return { value: Option.some(result.success), errors }
  errors.push(result.failure)
  return { value: Option.none(), errors }
}

// -----------------------------------------------------------------------------
// Low-level helpers
// -----------------------------------------------------------------------------

/**
 * Records a failure kind for use in custom parsers; re-exported for
 * convenience.
 *
 * @since 0.1.0
 * @category models
 */
export type { ErrorKind }

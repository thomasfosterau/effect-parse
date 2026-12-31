/**
 * Descriptions of parsers, recorded next to their steps so that parsers can
 * be compiled (see `docs/ARCHITECTURE.md`, "Compiled parsers").
 *
 * Nodes refer to their child parsers rather than to child nodes, so a
 * child's own step is always at hand for fallback, and recursion through
 * `Suspend` is just a reference.
 */
import * as Predicate from "effect/Predicate"
import * as Option from "effect/Option"
import type * as Result from "effect/Result"
import type { Encoding } from "../Encoding.js"
import type { ErrMode, Input, State } from "../Input.js"
import type { Key } from "./key.js"

import { recordAt } from "./array.js"
/** The parts of a parser the compiler needs. */
export interface ParserLike {
  readonly step: (state: State<any>) => unknown
  readonly name: Option.Option<string>
}

/** A parser's name, or `undefined` when it has none. */
export const labelOf = (parserLike: ParserLike): string | undefined => Option.getOrUndefined(parserLike.name)

type Predicate = ParserLike
type Step = (state: State<any>) => unknown

/** A repetition range, normalized: `max` may be `Infinity`. */
interface Bounds {
  readonly min: number
  readonly max: number
}

/**
 * For token nodes: `undefined` for the `Token`/`Ascii` parsers (code points
 * of strings with lenient surrogates, bytes, or array elements), or the
 * encoding of a `Text` parser.
 */
type Enc = Encoding<any> | undefined

/**
 * A user callback building a value from parser outputs: `map`, `mapOrFail`
 * (one output), `mapSpan` (an output and its span), `zipWith` and `seqWith`
 * (one argument per parser).
 */
type Mapper = (...values: Array<any>) => unknown

export type Node =
  // Constants
  | { readonly _tag: "Opaque"; readonly step: Step }
  | { readonly _tag: "Succeed"; readonly value: unknown }
  | { readonly _tag: "Sync"; readonly evaluate: () => unknown }
  | { readonly _tag: "Fail"; readonly mode: ErrMode }
  | { readonly _tag: "Eof" }
  | { readonly _tag: "Location" }
  | {
      readonly _tag: "Suspend"
      readonly resolve: () => Predicate
      /**
       * Set for a `Parser.rule`, whose `resolve` gives its body, or a
       * `Combinator` growing it when it may be left-recursive.
       */
      readonly rule?: { readonly name: string; readonly body: () => Predicate } | undefined
    }
  // Tokens
  | { readonly _tag: "Any"; readonly encoding: Enc }
  | { readonly _tag: "Literal"; readonly literal: Input; readonly caseless: boolean; readonly encoding: Enc }
  | { readonly _tag: "OneOf"; readonly set: unknown; readonly negate: boolean; readonly encoding: Enc }
  | { readonly _tag: "Take"; readonly count: number; readonly encoding: Enc }
  | ({
      readonly _tag: "TakeWhile"
      readonly set: unknown
      readonly negate: boolean
      readonly encoding: Enc
      /** The key a streaming scan saves its checkpoints under (see `internal/resume.ts`). */
      readonly key?: Key | undefined
    } & Bounds)
  | ({
      readonly _tag: "TakeUntil"
      readonly literal: Input
      readonly encoding: Enc
      readonly key?: Key | undefined
    } & Bounds)
  | ({
      readonly _tag: "TakeUntilAny"
      readonly literals: ReadonlyArray<Input>
      readonly encoding: Enc
      readonly key?: Key | undefined
    } & Bounds)
  | { readonly _tag: "Rest"; readonly encoding: Enc }
  // `Binary`'s fixed-size numbers: `read` reads `size` bytes at an offset of the state's bytes
  | {
      readonly _tag: "Fixed"
      readonly size: number
      readonly read: (bytes: Uint8Array, offset: number, state: State<Uint8Array>) => unknown
    }
  | { readonly _tag: "RestLen" }
  | { readonly _tag: "TillLineEnding"; readonly encoding: Enc }
  | { readonly _tag: "Identifier"; readonly encoding: Enc }
  | { readonly _tag: "Bom"; readonly encoding: Enc }
  | {
      readonly _tag: "Escaped"
      readonly normal: Predicate
      /** The control character, as a code point (or a byte / unit for `Ascii`). */
      readonly control: number
      readonly escape: Predicate
      /** `takeEscaped`: return the raw slice instead of the unescaped text. */
      readonly raw: boolean
      readonly encoding: Enc
    }
  // Mapping
  | { readonly _tag: "Map"; readonly self: Predicate; readonly f: Mapper }
  | { readonly _tag: "As"; readonly self: Predicate; readonly value: unknown }
  | { readonly _tag: "Tap"; readonly self: Predicate; readonly f: (a: any) => void }
  | { readonly _tag: "TryMap"; readonly self: Predicate; readonly f: (a: any) => Result.Result<unknown, unknown> }
  | { readonly _tag: "FilterMap"; readonly self: Predicate; readonly f: (a: any) => Option.Option<unknown> }
  /** `mapOrFail`: `f` returns `Fail` to reject the value. */
  | { readonly _tag: "MapOrFail"; readonly self: Predicate; readonly f: Mapper }
  | { readonly _tag: "Filter"; readonly self: Predicate; readonly predicate: (a: any) => boolean }
  | { readonly _tag: "FlatMap"; readonly self: Predicate; readonly f: (a: any) => Predicate }
  // Consumed input
  | { readonly _tag: "Taken"; readonly self: Predicate; readonly encoding: Enc }
  | { readonly _tag: "WithTaken"; readonly self: Predicate }
  | { readonly _tag: "Span"; readonly self: Predicate }
  | { readonly _tag: "WithSpan"; readonly self: Predicate }
  /** `mapSpan`: `f(output, start, end)`. */
  | { readonly _tag: "MapSpan"; readonly self: Predicate; readonly f: Mapper }
  /** `withFastPath`: `fast` runs first in compiled code; `Defer` runs `self`. */
  | { readonly _tag: "FastPath"; readonly self: Predicate; readonly fast: Step }
  // Errors
  | { readonly _tag: "Mode"; readonly self: Predicate; readonly from: ErrMode; readonly to: ErrMode }
  | { readonly _tag: "Context"; readonly self: Predicate; readonly label: string }
  | { readonly _tag: "Expected"; readonly self: Predicate; readonly description: string }
  | { readonly _tag: "Quiet"; readonly self: Predicate }
  | { readonly _tag: "MapError"; readonly self: Predicate }
  | { readonly _tag: "OrFail"; readonly self: Predicate }
  // Control
  | { readonly _tag: "Opt"; readonly self: Predicate }
  | { readonly _tag: "OrElseSucceed"; readonly self: Predicate; readonly value: () => unknown }
  | { readonly _tag: "Peek"; readonly self: Predicate }
  | { readonly _tag: "Not"; readonly self: Predicate }
  // Sequencing
  | {
      readonly _tag: "Seq"
      readonly parsers: ReadonlyArray<Predicate>
      /** Which outputs are kept: all (a tuple), one index, or a pair of indices. */
      readonly output: "tuple" | number | readonly [number, number]
    }
  | { readonly _tag: "Struct"; readonly keys: ReadonlyArray<string>; readonly parsers: ReadonlyArray<Predicate> }
  | { readonly _tag: "ZipWith"; readonly self: Predicate; readonly that: Predicate; readonly f: Mapper }
  /** `seqWith`: `f` receives one output per parser. */
  | { readonly _tag: "SeqWith"; readonly parsers: ReadonlyArray<Predicate>; readonly f: Mapper }
  // Choice
  | { readonly _tag: "Alt"; readonly parsers: ReadonlyArray<Predicate> }
  | {
      readonly _tag: "Dispatch"
      readonly selector: Predicate
      /** A record of cases, when `dispatch` was given one. */
      readonly cases: Readonly<Record<PropertyKey, Predicate>> | undefined
      readonly otherwise: Predicate | undefined
      readonly choose: (key: any) => Predicate | undefined
    }
  // Repetition
  | ({ readonly _tag: "Repeat"; readonly self: Predicate } & Bounds)
  | ({
      readonly _tag: "Fold"
      readonly self: Predicate
      readonly init: () => unknown
      readonly f: (acc: any, a: any) => unknown
      /** Stops the repetition once false of the accumulator (after `min` elements). */
      readonly while: ((acc: any) => boolean) | undefined
      readonly name: string
    } & Bounds)
  | ({ readonly _tag: "RepeatTill"; readonly self: Predicate; readonly end: Predicate } & Bounds)
  | ({ readonly _tag: "Separated"; readonly self: Predicate; readonly separator: Predicate } & Bounds)
  | {
      readonly _tag: "SeparatedFold"
      readonly self: Predicate
      readonly separator: Predicate
      readonly op: (l: any, s: any, r: any) => unknown
      readonly right: boolean
    }
  /**
   * A combinator whose algorithm the compilers don't know (`Expression.make`,
   * `permutation`): `build` makes its step from the steps of `parsers`. The
   * interpreter passes their own steps; the closure compiler (and the JIT,
   * through it) passes their compiled steps, so the parsers inside compile.
   */
  | {
      readonly _tag: "Combinator"
      readonly parsers: ReadonlyArray<Predicate>
      readonly build: (steps: ReadonlyArray<Step>) => Step
      /** For `Expression.make`: how many of `parsers` after the operand are prefix, then postfix, operators; the rest are infix. */
      readonly operators?: { readonly prefix: number; readonly postfix: number }
      /** Whether each parser runs from where the one before it stopped, so that only the first is leftmost. */
      readonly sequential?: true
    }
  // Services, recovery, debugging
  | { readonly _tag: "Service" }
  | { readonly _tag: "Provide"; readonly self: Predicate }
  | { readonly _tag: "ResumeAfter"; readonly self: Predicate; readonly recover: Predicate }
  | { readonly _tag: "RetryAfter"; readonly self: Predicate; readonly recover: Predicate }
  | { readonly _tag: "Trace"; readonly self: Predicate; readonly name: string }
  /** `Syntax.node`, `Syntax.token` and `Syntax.field`: identities outside `Syntax` parses. */
  | {
      readonly _tag: "Syntax"
      readonly self: Predicate
      /** The node kind, or `undefined` for a field. */
      readonly kind: string | undefined
      readonly named: boolean
    }

export type Tag = Node["_tag"]

export type NodeOf<T extends Tag> = Extract<Node, { readonly _tag: T }>

/** What a fast path returns to leave the input to its grammar (`Parser.Defer`). */
export const Defer: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/Parser/Defer")

/** Where a parser's description is stored. */
export const NodeId: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/Parser/node")

/** The description recorded for a parser, if it has one. */
export const describedNode = (parserLike: ParserLike): Node | undefined =>
  // SAFETY: `Parser.described` stores a parser's `Node` under `NodeId`;
  // reading it from any other parser (or one built by `Parser.make`, which
  // stores `undefined`) yields `undefined`
  (parserLike as ParserLike & { readonly [NodeId]?: Node })[NodeId]

/** The description of a parser: `Opaque` when it has none. */
export const nodeOf = (parserLike: ParserLike): Node =>
  describedNode(parserLike) ?? { _tag: "Opaque", step: parserLike.step }

/** The parsers named with `Parser.named`, whose names are the user's: other parsers' are those of their combinators. */
const namedParsers = /*#__PURE__*/ new WeakSet<ParserLike>()

/** Records that `value` was given its name with `Parser.named`. */
export const markNamed = <T extends ParserLike>(value: T): T => {
  namedParsers.add(value)
  return value
}

/** Whether `parserLike` was given its name with `Parser.named`. */
export const isNamed = (parserLike: ParserLike): boolean => namedParsers.has(parserLike)

/** How a rejected argument reads in an error: never the argument's own text. */
const describeArgument = (input: unknown): string =>
  Predicate.isNumber(input) || Predicate.isBigInt(input) || input === undefined || input === null
    ? String(input)
    : Predicate.isString(input)
      ? "a string"
      : "a value that is not a number"

/**
 * `count` as given, which must be a non-negative safe integer, else a
 * `RangeError`. A count is a `number` only in the types, and each backend
 * read a negative, fractional, `NaN` or non-number count its own way: the
 * interpreter moved the cursor backwards, and the JIT wrote the value into
 * the source it compiles.
 */
export const checkCount = (count: number, what: string = "count"): number => {
  if (!Number.isSafeInteger(count) || count < 0)
    throw new RangeError(`invalid ${what}: expected a non-negative integer, got ${describeArgument(count)}`)
  return count
}

/**
 * Normalizes a range, as `repeat`, `takeWhile`, ... do. Throws a
 * `RangeError` unless both bounds are non-negative integers (`max` may be
 * `Infinity`) with `min <= max` (see {@link checkCount}).
 */
export const bounds = (
  range: number | { readonly min?: number | undefined; readonly max?: number | undefined } | undefined
): Bounds => {
  if (range === undefined) return { min: 0, max: Infinity }
  if (!Predicate.isObject(range)) {
    const count = checkCount(range)
    return { min: count, max: count }
  }
  const min = checkCount(range.min ?? 0, "range: min")
  const max = range.max ?? Infinity
  if (max !== Infinity) checkCount(max, "range: max")
  if (min > max) throw new RangeError(`invalid range: min (${min}) > max (${max})`)
  return { min, max }
}

/**
 * The code of a control character given as a one-character string or a
 * code: a non-negative integer, else a `RangeError` (it is compared with
 * input units, and the JIT writes it into the source it compiles).
 */
export const controlCode = (control: string | number, read: (s: string) => number): number => {
  const code = Predicate.isString(control) ? read(control) : control
  if (!Number.isSafeInteger(code) || code < 0)
    throw new RangeError(
      `invalid control character: expected a character or its code, got ${describeArgument(control)}`
    )
  return code
}

/**
 * Whether the compilers' one-pass float scan applies to `parserLike`, the text
 * parser of `Ascii.float` / `Text.float`: a `taken` (under any `expected`
 * labels) in an encoding that `native` accepts, reading one ASCII-compatible
 * unit at a time, or in no encoding at all.
 */
export const scansFloat = (parserLike: ParserLike, native: (enc: Encoding<any>) => boolean): boolean => {
  let taken = nodeOf(parserLike)
  while (Predicate.isTagged(taken, "Expected")) taken = nodeOf(taken.self)
  if (!Predicate.isTagged(taken, "Taken")) return false
  const enc = taken.encoding
  // Decimal notation is ASCII, which these encodings read unit by unit
  return enc === undefined || (native(enc) && enc.unit === 1 && enc.asciiCompatible)
}

/** The child parsers of a node, in evaluation order. */
export const children = (node: Node): ReadonlyArray<Predicate> => {
  switch (node._tag) {
    case "Escaped":
      return [node.normal, node.escape]
    case "Map":
    case "As":
    case "Tap":
    case "TryMap":
    case "FilterMap":
    case "MapOrFail":
    case "Filter":
    case "FlatMap":
    case "Taken":
    case "WithTaken":
    case "Span":
    case "WithSpan":
    case "MapSpan":
    case "Mode":
    case "Context":
    case "Expected":
    case "Quiet":
    case "FastPath":
    case "MapError":
    case "OrFail":
    case "Opt":
    case "OrElseSucceed":
    case "Peek":
    case "Not":
    case "Repeat":
    case "Fold":
    case "Provide":
    case "Trace":
    case "Syntax":
      return [node.self]
    case "ResumeAfter":
    case "RetryAfter":
      return [node.self, node.recover]
    case "Seq":
    case "Struct":
    case "SeqWith":
    case "Alt":
    case "Combinator":
      return node.parsers
    case "ZipWith":
      return [node.self, node.that]
    case "Dispatch": {
      const out: Array<Predicate> = [node.selector]
      if (node.cases !== undefined) {
        for (const key of Reflect.ownKeys(node.cases)) out.push(recordAt(node.cases, key))
      }
      if (node.otherwise !== undefined) out.push(node.otherwise)
      return out
    }
    case "RepeatTill":
      return [node.self, node.end]
    case "Separated":
    case "SeparatedFold":
      return [node.self, node.separator]
    case "Suspend":
      return [node.resolve()]
    default:
      return []
  }
}

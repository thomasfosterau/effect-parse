/**
 * Descriptions of parsers, recorded next to their steps so that parsers can
 * be compiled (see `docs/ARCHITECTURE.md`, "Compiled parsers").
 *
 * Nodes refer to their child parsers rather than to child nodes, so a
 * child's own step is always at hand for fallback, and recursion through
 * `Suspend` is just a reference.
 */
import * as P from "effect/Predicate"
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
export const labelOf = (p: ParserLike): string | undefined => Option.getOrUndefined(p.name)

type P = ParserLike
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
      readonly resolve: () => P
      /**
       * Set for a `Parser.rule`, whose `resolve` gives its body, or a
       * `Combinator` growing it when it may be left-recursive.
       */
      readonly rule?: { readonly name: string; readonly body: () => P } | undefined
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
      readonly normal: P
      /** The control character, as a code point (or a byte / unit for `Ascii`). */
      readonly control: number
      readonly escape: P
      /** `takeEscaped`: return the raw slice instead of the unescaped text. */
      readonly raw: boolean
      readonly encoding: Enc
    }
  // Mapping
  | { readonly _tag: "Map"; readonly self: P; readonly f: Mapper }
  | { readonly _tag: "As"; readonly self: P; readonly value: unknown }
  | { readonly _tag: "Tap"; readonly self: P; readonly f: (a: any) => void }
  | { readonly _tag: "TryMap"; readonly self: P; readonly f: (a: any) => Result.Result<unknown, unknown> }
  | { readonly _tag: "FilterMap"; readonly self: P; readonly f: (a: any) => Option.Option<unknown> }
  /** `mapOrFail`: `f` returns `Fail` to reject the value. */
  | { readonly _tag: "MapOrFail"; readonly self: P; readonly f: Mapper }
  | { readonly _tag: "Filter"; readonly self: P; readonly predicate: (a: any) => boolean }
  | { readonly _tag: "FlatMap"; readonly self: P; readonly f: (a: any) => P }
  // Consumed input
  | { readonly _tag: "Taken"; readonly self: P; readonly encoding: Enc }
  | { readonly _tag: "WithTaken"; readonly self: P }
  | { readonly _tag: "Span"; readonly self: P }
  | { readonly _tag: "WithSpan"; readonly self: P }
  /** `mapSpan`: `f(output, start, end)`. */
  | { readonly _tag: "MapSpan"; readonly self: P; readonly f: Mapper }
  /** `withFastPath`: `fast` runs first in compiled code; `Defer` runs `self`. */
  | { readonly _tag: "FastPath"; readonly self: P; readonly fast: Step }
  // Errors
  | { readonly _tag: "Mode"; readonly self: P; readonly from: ErrMode; readonly to: ErrMode }
  | { readonly _tag: "Context"; readonly self: P; readonly label: string }
  | { readonly _tag: "Expected"; readonly self: P; readonly description: string }
  | { readonly _tag: "Quiet"; readonly self: P }
  | { readonly _tag: "MapError"; readonly self: P }
  | { readonly _tag: "OrFail"; readonly self: P }
  // Control
  | { readonly _tag: "Opt"; readonly self: P }
  | { readonly _tag: "OrElseSucceed"; readonly self: P; readonly value: () => unknown }
  | { readonly _tag: "Peek"; readonly self: P }
  | { readonly _tag: "Not"; readonly self: P }
  // Sequencing
  | {
      readonly _tag: "Seq"
      readonly parsers: ReadonlyArray<P>
      /** Which outputs are kept: all (a tuple), one index, or a pair of indices. */
      readonly output: "tuple" | number | readonly [number, number]
    }
  | { readonly _tag: "Struct"; readonly keys: ReadonlyArray<string>; readonly parsers: ReadonlyArray<P> }
  | { readonly _tag: "ZipWith"; readonly self: P; readonly that: P; readonly f: Mapper }
  /** `seqWith`: `f` receives one output per parser. */
  | { readonly _tag: "SeqWith"; readonly parsers: ReadonlyArray<P>; readonly f: Mapper }
  // Choice
  | { readonly _tag: "Alt"; readonly parsers: ReadonlyArray<P> }
  | {
      readonly _tag: "Dispatch"
      readonly selector: P
      /** A record of cases, when `dispatch` was given one. */
      readonly cases: Readonly<Record<PropertyKey, P>> | undefined
      readonly otherwise: P | undefined
      readonly choose: (key: any) => P | undefined
    }
  // Repetition
  | ({ readonly _tag: "Repeat"; readonly self: P } & Bounds)
  | ({
      readonly _tag: "Fold"
      readonly self: P
      readonly init: () => unknown
      readonly f: (acc: any, a: any) => unknown
      /** Stops the repetition once false of the accumulator (after `min` elements). */
      readonly while: ((acc: any) => boolean) | undefined
      readonly name: string
    } & Bounds)
  | ({ readonly _tag: "RepeatTill"; readonly self: P; readonly end: P } & Bounds)
  | ({ readonly _tag: "Separated"; readonly self: P; readonly separator: P } & Bounds)
  | {
      readonly _tag: "SeparatedFold"
      readonly self: P
      readonly separator: P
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
      readonly parsers: ReadonlyArray<P>
      readonly build: (steps: ReadonlyArray<Step>) => Step
      /** For `Expression.make`: how many of `parsers` after the operand are prefix, then postfix, operators; the rest are infix. */
      readonly operators?: { readonly prefix: number; readonly postfix: number }
      /** Whether each parser runs from where the one before it stopped, so that only the first is leftmost. */
      readonly sequential?: true
    }
  // Services, recovery, debugging
  | { readonly _tag: "Service" }
  | { readonly _tag: "Provide"; readonly self: P }
  | { readonly _tag: "ResumeAfter"; readonly self: P; readonly recover: P }
  | { readonly _tag: "RetryAfter"; readonly self: P; readonly recover: P }
  | { readonly _tag: "Trace"; readonly self: P; readonly name: string }
  /** `Syntax.node`, `Syntax.token` and `Syntax.field`: identities outside `Syntax` parses. */
  | {
      readonly _tag: "Syntax"
      readonly self: P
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
export const describedNode = (p: ParserLike): Node | undefined =>
  // SAFETY: `Parser.described` stores a parser's `Node` under `NodeId`;
  // reading it from any other parser (or one built by `Parser.make`, which
  // stores `undefined`) yields `undefined`
  (p as ParserLike & { readonly [NodeId]?: Node })[NodeId]

/** The description of a parser: `Opaque` when it has none. */
export const nodeOf = (p: ParserLike): Node => describedNode(p) ?? { _tag: "Opaque", step: p.step }

/** The parsers named with `Parser.named`, whose names are the user's: other parsers' are those of their combinators. */
const namedParsers = /*#__PURE__*/ new WeakSet<ParserLike>()

/** Records that `p` was given its name with `Parser.named`. */
export const markNamed = <T extends ParserLike>(p: T): T => {
  namedParsers.add(p)
  return p
}

/** Whether `p` was given its name with `Parser.named`. */
export const isNamed = (p: ParserLike): boolean => namedParsers.has(p)

/** How a rejected argument reads in an error: never the argument's own text. */
const describeArgument = (u: unknown): string =>
  P.isNumber(u) || P.isBigInt(u) || u === undefined || u === null
    ? String(u)
    : P.isString(u)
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
  if (!P.isObject(range)) {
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
  const code = P.isString(control) ? read(control) : control
  if (!Number.isSafeInteger(code) || code < 0)
    throw new RangeError(
      `invalid control character: expected a character or its code, got ${describeArgument(control)}`
    )
  return code
}

/**
 * Whether the compilers' one-pass float scan applies to `p`, the text
 * parser of `Ascii.float` / `Text.float`: a `taken` (under any `expected`
 * labels) in an encoding that `native` accepts, reading one ASCII-compatible
 * unit at a time, or in no encoding at all.
 */
export const scansFloat = (p: ParserLike, native: (enc: Encoding<any>) => boolean): boolean => {
  let taken = nodeOf(p)
  while (P.isTagged(taken, "Expected")) taken = nodeOf(taken.self)
  if (!P.isTagged(taken, "Taken")) return false
  const enc = taken.encoding
  // Decimal notation is ASCII, which these encodings read unit by unit
  return enc === undefined || (native(enc) && enc.unit === 1 && enc.asciiCompatible)
}

/** The child parsers of a node, in evaluation order. */
export const children = (node: Node): ReadonlyArray<P> => {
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
      const out: Array<P> = [node.selector]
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

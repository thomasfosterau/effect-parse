/**
 * First sets: which input units can start a match of a parser.
 *
 * A first set has a mode:
 *
 * - `Strict`: when the next unit is not in `units` (or the input has
 *   ended), the parser fails with `Backtrack`.
 * - `Optional`: in that case, the parser either fails with `Backtrack` or
 *   succeeds without consuming input.
 * - `Unknown`: no guarantee.
 *
 * Units are UTF-16 code units for strings and bytes for byte inputs; units
 * from `TableSize` up are summarized by `high`. Array inputs have no units.
 *
 * Skipping a parser that is certain to fail also skips the callbacks it
 * would have run before failing, which is why callbacks must be pure.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import type { Encoding } from "../../Encoding.js"
import type { Node, ParserLike } from "../node.js"
import { nodeOf } from "../node.js"
import { fastLimit, isEmptyUnits } from "../text.js"
import type { CharSet } from "./sets.js"
import { kindOfEncoding, reachesAbove, TableSize, textSet, tokenSet } from "./sets.js"

import { at as arrayAt, byteAt, numberAt } from "../array.js"
export const Strict = 0
const Optional = 1
const Unknown = 2

export interface First {
  readonly mode: 0 | 1 | 2
  readonly units: Uint8Array
  readonly high: boolean
}

const none = /*#__PURE__*/ new Uint8Array(TableSize)
const all = /*#__PURE__*/ new Uint8Array(TableSize).fill(1)

const unknown: First = { mode: Unknown, units: all, high: true }
const emptyOptional: First = { mode: Optional, units: none, high: false }
const failing: First = { mode: Strict, units: none, high: false }
const anyUnit: First = { mode: Strict, units: all, high: true }

const union = (first: First, second: First, mode: 0 | 1 | 2): First => {
  const units = new Uint8Array(TableSize)
  for (let index = 0; index < TableSize; index++)
    units[index] = byteAt(first.units, index) | byteAt(second.units, index)
  return { mode, units, high: first.high || second.high }
}

const withMode = (first: First, mode: 0 | 1 | 2): First => (first.mode === mode ? first : { ...first, mode })

const lowerAscii = (code: number): number => (code >= 65 && code <= 90 ? code + 32 : code)
const upperAscii = (code: number): number => (code >= 97 && code <= 122 ? code - 32 : code)

const ofUnits = (codes: ReadonlyArray<number>, mode: 0 | 1 | 2 = Strict): First => {
  const units = new Uint8Array(TableSize)
  let high = false
  for (const code of codes) {
    if (code < TableSize) units[code] = 1
    else high = true
  }
  return { mode, units, high }
}

export class FirstSets {
  private readonly memo = new Map<ParserLike, First | undefined>()
  constructor(readonly kind: 0 | 1 | 2) {}

  of(parserLike: ParserLike): First {
    if (this.kind === 2) return unknown
    if (this.memo.has(parserLike)) return this.memo.get(parserLike) ?? unknown // in progress: a cycle
    this.memo.set(parserLike, undefined)
    const first = this.compute(nodeOf(parserLike))
    this.memo.set(parserLike, first)
    return first
  }

  /** Units of the code points of a set, as an encoding (or `Token`) reads them. */
  private setUnits(set: CharSet, enc: Encoding<any> | undefined, mode: 0 | 1): First | undefined {
    if (enc === undefined || kindOfEncoding(enc) === 0) {
      if (this.kind === 1) return { mode, units: set.table, high: false }
      return { mode, units: set.table, high: reachesAbove(set, TableSize) }
    }
    if (enc.unit !== 1) return undefined
    const fast = fastLimit(enc)
    if (fast === 0) return undefined
    const units = set.table.slice()
    // Multi-unit sequences start with a unit at or above `fast`
    if (fast < TableSize) units.fill(reachesAbove(set, fast) ? 1 : 0, fast)
    return { mode, units, high: false }
  }

  private compute(node: Node): First {
    // SAFETY: `compute` is only called from `of`, which returns before it when `kind` is 2
    const kind = this.kind as 0 | 1
    switch (node._tag) {
      case "Succeed":
      case "Sync":
      case "Location":
      case "RestLen":
      case "Eof":
        return emptyOptional
      case "Fail":
        return node.mode === "Backtrack" ? failing : unknown
      case "Any":
        return node.encoding !== undefined && kindOfEncoding(node.encoding) !== kind ? unknown : anyUnit
      case "Take":
        return node.count === 0 ? emptyOptional : anyUnit
      case "Literal": {
        const lit = node.literal
        if (node.encoding !== undefined) {
          if (kindOfEncoding(node.encoding) !== kind) return unknown
          if (node.caseless) return isEmptyUnits(lit) ? unknown : anyUnit
          // SAFETY: a `Literal` with an encoding is a `Text` literal, which records the string it encodes
          const encoded = node.encoding.encode(lit as string)
          if (isEmptyUnits(encoded)) return emptyOptional
          return ofUnits([Predicate.isString(encoded) ? encoded.charCodeAt(0) : numberAt(encoded, 0)])
        }
        if (isEmptyUnits(lit)) return emptyOptional
        let first: number
        if (Predicate.isString(lit)) {
          first = kind === 0 ? lit.charCodeAt(0) : byteAt(new TextEncoder().encode(lit), 0)
        } else if (lit instanceof Uint8Array && kind === 1) {
          first = byteAt(lit, 0)
        } else {
          return unknown
        }
        return ofUnits(node.caseless ? [first, lowerAscii(first), upperAscii(first)] : [first])
      }
      case "OneOf":
      case "TakeWhile": {
        if (node.encoding !== undefined && kindOfEncoding(node.encoding) !== kind) return unknown
        const min = Predicate.isTagged(node, "OneOf") ? 1 : node.min
        if (Predicate.isTagged(node, "TakeWhile") && node.max === 0) return emptyOptional
        const mode = min > 0 ? Strict : Optional
        if (node.negate) return mode === Strict ? anyUnit : withMode(anyUnit, Optional)
        const set = node.encoding === undefined ? tokenSet(node.set, kind) : textSet(node.set)
        return this.setUnits(set, node.encoding, mode) ?? (mode === Strict ? anyUnit : unknown)
      }
      case "Map":
      case "As":
      case "Tap":
      case "TryMap":
      case "FilterMap":
      case "MapOrFail":
      case "Filter":
      case "Taken":
      case "WithTaken":
      case "Span":
      case "WithSpan":
      case "MapSpan":
      case "Context":
      case "Expected":
      case "Quiet":
      // A fast path accepts what its grammar accepts (`Parser.withFastPath`)
      case "FastPath":
      case "MapError":
      case "OrFail":
      case "Peek":
      case "Trace":
      case "Syntax":
      case "ResumeAfter":
      case "RetryAfter":
        return this.of(node.self)
      case "FlatMap":
      case "SeparatedFold":
      case "Dispatch": {
        const first = this.of(Predicate.isTagged(node, "Dispatch") ? node.selector : node.self)
        return first.mode === Strict ? first : unknown
      }
      case "Mode": {
        const first = this.of(node.self)
        return node.from === "Backtrack" ? (first.mode === Unknown ? first : unknown) : first
      }
      // `not(p)` consumes nothing. Where `p`'s first set rules a unit out, `p`
      // backtracks there, so `not(p)` succeeds without consuming: Optional
      // over `p`'s units. On a unit in that set it may also fail, Cut
      // included, which Optional leaves open. So `seq(not(p), q)` starts
      // with `p`'s units and `q`'s, and an `alt` can skip it on any other unit.
      case "Not":
      case "Opt":
      case "OrElseSucceed": {
        const first = this.of(node.self)
        return first.mode === Unknown ? first : withMode(first, Optional)
      }
      case "Seq":
      case "Struct":
      case "SeqWith":
        return this.sequence(node.parsers)
      case "ZipWith":
        return this.sequence([node.self, node.that])
      case "Alt": {
        if (Array.isReadonlyArrayEmpty(node.parsers)) return failing
        let acc: First | undefined
        let mode: 0 | 1 | 2 = Strict
        for (const parser of node.parsers) {
          const first = this.of(parser)
          if (first.mode === Unknown) return unknown
          if (first.mode === Optional) mode = Optional
          acc = acc === undefined ? first : union(acc, first, mode)
        }
        return acc === undefined ? failing : withMode(acc, mode)
      }
      case "Repeat":
      case "Fold":
      case "Separated": {
        if (node.max === 0) return emptyOptional
        const first = this.of(node.self)
        if (first.mode !== Strict) return unknown
        return node.min === 0 ? withMode(first, Optional) : first
      }
      case "Suspend":
        return this.of(node.resolve())
      case "Fixed":
        return kind !== 1 ? unknown : node.size === 0 ? emptyOptional : anyUnit
      default:
        return unknown
    }
  }

  private sequence(parsers: ReadonlyArray<ParserLike>): First {
    let acc: First | undefined
    for (const parser of parsers) {
      const first = this.of(parser)
      if (first.mode === Unknown) return unknown
      acc = acc === undefined ? first : union(acc, first, first.mode)
      if (first.mode === Strict) return acc
    }
    return acc ?? emptyOptional
  }
}

/**
 * For an `Alt`: the branches worth trying for each next unit, each next
 * high unit, and at the end of the input, or `undefined` when pruning
 * would never skip a branch.
 */
export interface AltPlan {
  /** Indexed by unit: indexes into `lists`. */
  readonly byUnit: Uint8Array
  readonly high: number
  readonly end: number
  readonly lists: ReadonlyArray<ReadonlyArray<number>>
}

export const planAlt = (firsts: ReadonlyArray<First>): AltPlan | undefined => {
  const count = firsts.length
  if (count < 2 || count > 64) return undefined
  const lists: Array<ReadonlyArray<number>> = []
  const index = new Map<string, number>()
  const listOf = (keep: (f: First) => boolean): number => {
    const list: Array<number> = []
    for (let itemIndex = 0; itemIndex < count; itemIndex++) if (keep(arrayAt(firsts, itemIndex))) list.push(itemIndex)
    const key = list.join(",")
    let position = index.get(key)
    if (position === undefined) {
      position = lists.length
      lists.push(list)
      index.set(key, position)
    }
    return position
  }
  const byUnit = new Uint8Array(TableSize)
  for (let unit = 0; unit < TableSize; unit++)
    byUnit[unit] = listOf((first) => first.mode !== Strict || first.units[unit] === 1)
  const high = listOf((first) => first.mode !== Strict || first.high)
  const end = listOf((first) => first.mode !== Strict)
  if (lists.length === 1 && arrayAt(lists, 0).length === count) return undefined
  if (lists.length > 255) return undefined
  return { byUnit, high, end, lists }
}

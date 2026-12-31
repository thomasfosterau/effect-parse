/**
 * Which alternatives of an `alt` can never match.
 *
 * Each alternative is reduced to the ways it can begin: the tokens it reads
 * first, one set for each. An alternative is shadowed when, whichever way it
 * begins, an earlier one that needs no more than those tokens has already
 * matched. The analysis errs on both sides towards reporting nothing: what
 * isn't known about the later alternative may begin with anything, and what
 * isn't known about the earlier one may fail.
 */
import * as Array from "effect/Array"
import type { Input } from "../../Input.js"
import type { Node, ParserLike } from "../node.js"
import { nodeOf } from "../node.js"
import { bodyOf } from "../leftmost.js"
import type { Ranges } from "./charset.js"
import { complement, includes, setRanges } from "./charset.js"
import { codesOf } from "./print.js"

import { at as arrayAt } from "../array.js"

/** What one token can be. */
type Unit =
  | { readonly _tag: "Any" }
  | { readonly _tag: "Ranges"; readonly ranges: Ranges }
  /** A token of an array input. */
  | { readonly _tag: "Token"; readonly token: unknown }
  /** A set known only by its identity. */
  | { readonly _tag: "Set"; readonly set: unknown; readonly negate: boolean }

/** A way a parser can begin. */
interface Start {
  readonly units: ReadonlyArray<Unit>
  /** Whether the parser stops right after `units`, so that what follows it continues them. */
  readonly ends: boolean
  /** Whether the parser matches whenever `units` do: it can't backtrack after them. */
  readonly sure: boolean
}

/** How many tokens, and ways to begin, are told apart. */
const maxUnits = 64
const maxStarts = 64

const anything: ReadonlyArray<Start> = [{ units: [], ends: false, sure: false }]
const nothing: ReadonlyArray<Start> = [{ units: [], ends: true, sure: true }]
const anyUnit: Unit = { _tag: "Any" }

const covers = (outer: Unit, inner: Unit): boolean => {
  if (outer._tag === "Any") return true
  if (outer._tag === "Ranges" && inner._tag === "Ranges") return includes(outer.ranges, inner.ranges)
  if (outer._tag === "Token" && inner._tag === "Token") return outer.token === inner.token
  return outer._tag === "Set" && inner._tag === "Set" && outer.set === inner.set && outer.negate === inner.negate
}

const setUnit = (set: unknown, negate: boolean, isText: boolean): Unit => {
  const ranges = setRanges(set, isText)
  return ranges === undefined
    ? { _tag: "Set", set, negate }
    : { _tag: "Ranges", ranges: negate ? complement(ranges) : ranges }
}

/** `unit`, `min` to `max` times, as many as there are. */
const run = (unit: Unit, min: number, max: number): ReadonlyArray<Start> => [
  {
    units: Array.makeBy(Math.min(min, maxUnits), () => unit).slice(0, min),
    ends: min === max && min <= maxUnits,
    sure: min <= maxUnits
  }
]

const literalStart = (value: Input, caseless: boolean): ReadonlyArray<Start> => {
  const codes = codesOf(value)
  const units =
    codes === undefined
      ? globalThis.Array.from<unknown, Unit>(value, (token) => ({ _tag: "Token", token }))
      : codes.map((code): Unit => {
          const other = caseless && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) ? code ^ 32 : code
          const ranges: Ranges =
            other === code ? [[code, code]] : [code & ~32, code | 32].map((amount) => [amount, amount] as const)
          return { _tag: "Ranges", ranges }
        })
  return [{ units: units.slice(0, maxUnits), ends: units.length <= maxUnits, sure: units.length <= maxUnits }]
}

const neverFails = (starts: ReadonlyArray<Start>): boolean =>
  starts.some((start) => start.sure && Array.isReadonlyArrayEmpty(start.units))

const unsure = (starts: ReadonlyArray<Start>): ReadonlyArray<Start> =>
  starts.map((start) => ({ ...start, sure: false }))

const open = (starts: ReadonlyArray<Start>): ReadonlyArray<Start> => starts.map((start) => ({ ...start, ends: false }))

/** `first`, then `second`. */
const then = (first: ReadonlyArray<Start>, second: ReadonlyArray<Start>): ReadonlyArray<Start> => {
  const always = neverFails(second)
  // With several ways to begin, `first` takes the first that matches, which
  // may not be the one that `second` can follow
  const decided = first.length === 1
  const out: Array<Start> = []
  for (const start of first) {
    if (!start.ends || always) out.push({ units: start.units, ends: false, sure: start.sure && always })
    if (!start.ends) continue
    for (const other of second) {
      out.push({
        units: [...start.units, ...other.units].slice(0, maxUnits),
        ends: other.ends && start.units.length + other.units.length <= maxUnits,
        sure: decided && start.sure && other.sure && start.units.length + other.units.length <= maxUnits
      })
    }
    if (out.length > maxStarts) return anything
  }
  return out
}

/** Finds how parsers begin. */
class Starts {
  private readonly known = new Map<Node, ReadonlyArray<Start>>()

  of(parserLike: ParserLike): ReadonlyArray<Start> {
    const node = nodeOf(parserLike)
    let starts = this.known.get(node)
    if (starts === undefined) {
      // What a recursive parser finds of itself on the way
      this.known.set(node, anything)
      starts = this.compute(node)
      if (starts.length > maxStarts) starts = anything
      this.known.set(node, starts)
    }
    return starts
  }

  private sequence(parsers: ReadonlyArray<ParserLike>): ReadonlyArray<Start> {
    // From the right, so that each is followed by all of what can still fail
    return parsers.reduceRight((rest, parser) => then(this.of(parser), rest), nothing)
  }

  // One case for each kind of node that says how it begins
  // fallow-ignore-next-line complexity
  private compute(node: Node): ReadonlyArray<Start> {
    switch (node._tag) {
      case "Succeed":
      case "Sync":
      case "Location":
      case "RestLen":
      case "Service":
        return nothing
      // Fails without backtracking when it isn't a `Backtrack`
      case "Fail":
        return node.mode === "Backtrack" ? [] : nothing
      case "Eof":
        return [{ units: [], ends: true, sure: false }]
      case "Any":
        return run(anyUnit, 1, 1)
      case "Take":
        return run(anyUnit, node.count, node.count)
      case "Fixed":
        return run(anyUnit, node.size, node.size)
      case "Rest":
        return run(anyUnit, 0, Infinity)
      case "Literal":
        return literalStart(node.literal, node.caseless)
      case "OneOf":
        return run(setUnit(node.set, node.negate, node.encoding !== undefined), 1, 1)
      case "TakeWhile":
        return run(setUnit(node.set, node.negate, node.encoding !== undefined), node.min, node.max)
      case "Bom":
        return open(nothing)
      case "Suspend":
        return this.of(bodyOf(node))
      case "Map":
      case "As":
      case "Tap":
      case "Taken":
      case "WithTaken":
      case "Span":
      case "WithSpan":
      case "MapSpan":
      case "FastPath":
      case "Context":
      case "Expected":
      case "Quiet":
      case "MapError":
      case "Provide":
      case "Trace":
      case "Syntax":
        return this.of(node.self)
      case "Mode":
        // Only what makes a failure recoverable adds a way to backtrack
        return node.to === "Backtrack" ? unsure(this.of(node.self)) : this.of(node.self)
      case "TryMap":
      case "FilterMap":
      case "MapOrFail":
      case "Filter":
      case "OrFail":
        return unsure(this.of(node.self))
      case "Peek":
        return [{ units: [], ends: true, sure: false }]
      case "Not":
        return [{ units: [], ends: true, sure: false }]
      case "Opt":
      case "OrElseSucceed":
        return [...this.of(node.self), ...nothing]
      case "Seq":
      case "Struct":
      case "SeqWith":
        return this.sequence(node.parsers)
      case "ZipWith":
        return this.sequence([node.self, node.that])
      case "Alt":
        return node.parsers.flatMap((parser) => this.of(parser))
      case "FlatMap":
        return unsure(open(this.of(node.self)))
      case "Dispatch":
        return unsure(open(this.of(node.selector)))
      case "Repeat":
      case "Fold":
      case "Separated":
      case "SeparatedFold": {
        const min = node._tag === "SeparatedFold" ? 1 : node.min
        if (min === 0) return open(nothing)
        const first = open(this.of(node.self))
        return min === 1 ? first : unsure(first)
      }
      // Recovery runs only where the parser has failed
      case "ResumeAfter":
      case "RetryAfter":
        return unsure(this.of(node.self))
      default:
        return anything
    }
  }
}

export interface Shadowed {
  readonly index: number
  readonly by: number
}

/** The alternatives that an earlier one keeps from ever matching. */
export const shadowed = (parsers: ReadonlyArray<ParserLike>): ReadonlyArray<Shadowed> => {
  const starts = new Starts()
  const all = parsers.map((parser) => starts.of(parser))
  const out: Array<Shadowed> = []
  all.forEach((later, index) => {
    // An alternative that always fails (`Parser.reject`) isn't kept from anything
    if (Array.isReadonlyArrayEmpty(later)) return
    const by = all
      .slice(0, index)
      .findIndex((earlier) =>
        later.every((start) =>
          earlier.some(
            (entry) =>
              entry.sure &&
              entry.units.length <= start.units.length &&
              entry.units.every((unit, position) => covers(unit, arrayAt(start.units, position)))
          )
        )
      )
    if (by >= 0) out.push({ index, by })
  })
  return out
}

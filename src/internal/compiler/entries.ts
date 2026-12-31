/**
 * The shapes of `map(p, Object.fromEntries)` that the compilers build
 * directly (see `internal/entries.ts`).
 */
import * as Predicate from "effect/Predicate"
import type { Node, NodeOf, ParserLike } from "../node.js"
import { nodeOf } from "../node.js"

import { at as arrayAt } from "../array.js"
/** A sequence that yields an entry: its parsers, and which of them produce the key and the value. */
export interface EntryPair {
  readonly parsers: ReadonlyArray<ParserLike>
  readonly key: number
  readonly value: number
}

/** A repeated pair for `Object.fromEntries`: the sequence and the indices of its key and value. */
export const pairOf = (parserLike: ParserLike): EntryPair | undefined => {
  let node = nodeOf(parserLike)
  while (isDiagnostic(node)) node = nodeOf(node.self)
  if (!Predicate.isTagged(node, "Seq")) return undefined
  const output = node.output
  if (output === "tuple") return node.parsers.length === 2 ? { parsers: node.parsers, key: 0, value: 1 } : undefined
  if (Predicate.isNumber(output) || output[0] === output[1]) return undefined
  return { parsers: node.parsers, key: output[0], value: output[1] }
}

/** Whether a node only changes diagnostics: its parser parses as its child does. */
export const isDiagnostic = (
  node: Node
): node is NodeOf<"Context" | "Expected" | "Quiet" | "MapError" | "OrFail" | "Trace" | "Syntax" | "RetryAfter"> =>
  Predicate.isTagged(node, "Context") ||
  Predicate.isTagged(node, "Expected") ||
  Predicate.isTagged(node, "Quiet") ||
  Predicate.isTagged(node, "MapError") ||
  Predicate.isTagged(node, "OrFail") ||
  Predicate.isTagged(node, "Trace") ||
  Predicate.isTagged(node, "Syntax") ||
  Predicate.isTagged(node, "RetryAfter")

/**
 * Whether `map(p, Object.fromEntries)` can build its object directly: `parserLike`
 * is a `repeat` or `separated` of a pair, possibly inside `cut`, the kept
 * element of a sequence (`preceded`, `terminated`, `delimited`) and
 * diagnostics.
 */
export const buildsEntries = (parserLike: ParserLike): boolean => {
  const node = nodeOf(parserLike)
  if (isDiagnostic(node) || Predicate.isTagged(node, "Mode")) return buildsEntries(node.self)
  if (Predicate.isTagged(node, "Seq"))
    return Predicate.isNumber(node.output) && buildsEntries(arrayAt(node.parsers, node.output))
  return (
    (Predicate.isTagged(node, "Repeat") || Predicate.isTagged(node, "Separated")) && pairOf(node.self) !== undefined
  )
}

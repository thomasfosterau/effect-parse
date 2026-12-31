/**
 * The shape of a grammar, as the code-generating compilers (the JIT and the
 * WebAssembly compiler) see it: which parsers are leaves, which are shared
 * and which are small enough to inline everywhere.
 */
import * as Predicate from "effect/Predicate"
import type { Node, ParserLike } from "../node.js"
import { children, nodeOf } from "../node.js"

/** Whether a node is a token or a constant, always generated inline. */
export const isLeaf = (node: Node): boolean =>
  Predicate.isTagged(node, "Succeed") ||
  Predicate.isTagged(node, "Fail") ||
  Predicate.isTagged(node, "Eof") ||
  Predicate.isTagged(node, "Location") ||
  Predicate.isTagged(node, "RestLen") ||
  Predicate.isTagged(node, "Any") ||
  Predicate.isTagged(node, "Literal") ||
  Predicate.isTagged(node, "OneOf") ||
  Predicate.isTagged(node, "TakeWhile")

/**
 * How many times each parser reachable from `root` is used: one for every
 * place a parent mentions it. A parser used twice is generated once, as a
 * rule the two places call (unless it is small, see {@link isSmall}).
 *
 * Uses are counted, not distinct parents: `seq(p, p)` uses `p` twice. When
 * only parents were counted, such a `p` was inlined at both places, and a
 * grammar that does it at every level (`p = seq(p, p)`, twenty times over)
 * compiled to 2^20 copies: 160 MB of source from twenty lines.
 */
export const countRefs = (root: ParserLike): WeakMap<ParserLike, number> => {
  const refs = new WeakMap<ParserLike, number>()
  const seen = new WeakSet<ParserLike>()
  const stack = [root]
  for (let parserLike = stack.pop(); parserLike !== undefined; parserLike = stack.pop()) {
    if (seen.has(parserLike)) continue
    seen.add(parserLike)
    for (const current of children(nodeOf(parserLike))) {
      refs.set(current, (refs.get(current) ?? 0) + 1)
      stack.push(current)
    }
  }
  return refs
}

/**
 * The most parsers a code-generating compiler inlines for one root. Sharing
 * is what keeps generated code proportional to the grammar; a grammar that
 * is itself enormous (a tree of distinct parsers built by a loop, a derived
 * schema) would still take minutes and gigabytes to generate, so past this
 * many the compiler gives up and the next one down takes over (the JIT for
 * WebAssembly, the closure compiler for the JIT), which costs a closure per
 * parser instead of source text. The largest grammars in this repository
 * and the libraries built on it inline a few thousand.
 */
export const MaxInlined = 100_000

/** Counts a parser a compiler is about to inline, failing the compilation past {@link MaxInlined}. */
export const countInlined = (inlined: number): number => {
  if (inlined >= MaxInlined) {
    throw new RangeError(
      `effect-parse: the grammar is too large to generate code for (over ${MaxInlined} parsers inlined)`
    )
  }
  return inlined + 1
}

/** Whether a parser is small enough to inline wherever it is used. */
export const isSmall = (parserLike: ParserLike): boolean => {
  let budget = 6
  const visit = (query: ParserLike): boolean => {
    const node = nodeOf(query)
    if (
      --budget < 0 ||
      Predicate.isTagged(node, "Suspend") ||
      Predicate.isTagged(node, "Escaped") ||
      Predicate.isTagged(node, "Dispatch")
    )
      return false
    return children(node).every(visit)
  }
  return visit(parserLike)
}

/** The node a `dispatch` selects on, and whether it is looked at with `peek`. */
export const selectorOf = (selector: ParserLike): { readonly node: Node; readonly peek: boolean } => {
  const node = nodeOf(selector)
  return Predicate.isTagged(node, "Peek") ? { node: nodeOf(node.self), peek: true } : { node, peek: false }
}

/** ASCII lower case. */
export const lowerAscii = (code: number): number => (code >= 65 && code <= 90 ? code + 32 : code)

/** Whether a code is an ASCII letter. */
export const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

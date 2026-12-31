/** The checks of `Grammar.lint`. */
import * as Array from "effect/Array"
import type { Lint } from "../../Grammar.js"
import * as Leftmost from "../leftmost.js"
import type { Node, ParserLike } from "../node.js"
import { labelOf } from "../node.js"
import { rulesOf, walk } from "./rules.js"
import { shadowed } from "./shadow.js"

/** Whether a repetition fails for want of progress: what each round must consume can match nothing. */
const stalls = (node: Node): boolean => {
  switch (node._tag) {
    case "Repeat":
    case "Fold":
    case "RepeatTill":
      return node.max > 0 && Leftmost.matchesEmpty(node.self)
    case "Separated":
      return node.max > 1 && Leftmost.matchesEmpty(node.separator)
    case "SeparatedFold":
      return Leftmost.matchesEmpty(node.separator)
    // `escaped` stops at a control character before it asks for progress
    case "Escaped":
      return node.raw && Leftmost.matchesEmpty(node.normal)
    default:
      return false
  }
}

export const lint = (root: ParserLike): ReadonlyArray<Lint> => {
  const rules = rulesOf(root)
  const nameOf = (parserLike: ParserLike): string => rules.refer(parserLike)?.title ?? labelOf(parserLike) ?? "suspend"
  const inRules = rules.all.flatMap((rule) => {
    const out: Array<Lint> = rule.unnamed ? [{ _tag: "UnnamedRule", path: rule.path }] : []
    walk(rule, rules.isReference, (_, node, isReference) => {
      if (isReference) return
      if (node._tag === "Alt") {
        for (const { by, index } of shadowed(node.parsers)) {
          out.push({ _tag: "ShadowedAlternative", rule: rule.title, index, by })
        }
      }
      if (stalls(node)) out.push({ _tag: "NullableRepeat", rule: rule.title })
    })
    return out
  })
  const loops = Leftmost.endlessLoops(root, nameOf)
  return Array.appendAll(
    inRules,
    loops.map(({ path, rule }): Lint => ({ _tag: "LeftRecursion", rule, path }))
  )
}

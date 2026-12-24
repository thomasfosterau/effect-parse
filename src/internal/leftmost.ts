/**
 * Which parsers a grammar can run before it has consumed any input, and so
 * which of its rules are left-recursive.
 *
 * The analysis reads the descriptions of `internal/node.ts`. An `Opaque`
 * parser (`Parser.make`, `gen`, `flatMap`'s continuation) hides what it runs
 * and whether it consumes: `cautious` assumes the worst of it, for deciding
 * whether a rule needs growing; otherwise it is taken to consume, for
 * reporting only what is certain. A `suspend` can produce a new parser each
 * time it is evaluated, so a search also stops after {@link maxVisited} parsers.
 */
import * as Arr from "effect/Array"
import * as P from "effect/Predicate"
import type { Node, NodeOf, ParserLike, Tag } from "./node.js"
import { children, labelOf, nodeOf } from "./node.js"
import { isEmptyUnits } from "./text.js"

import { at as arrayAt } from "./array.js"

/** How many parsers of a grammar are looked at. */
export const maxVisited = 5_000

/** A left-recursive rule, and the rules it goes through to reach itself. */
export interface Loop {
  readonly rule: string
  readonly path: ReadonlyArray<string>
}

/** The parser a `Suspend` stands for: a rule's body, not what the rule compiles to. */
export const bodyOf = (node: NodeOf<"Suspend">): ParserLike =>
  node.rule === undefined ? node.resolve() : node.rule.body()

/** The name of the parser a `suspend` stands for. */
export const nameOf = (p: ParserLike): string => labelOf(p) ?? "suspend"

/** The parsers that never succeed without consuming input. */
const consuming: ReadonlySet<Tag> = /*#__PURE__*/ new Set<Tag>(["Fail", "Any", "OneOf", "Identifier"])

/** The parsers that can, whatever they are made of. */
const emptiable: ReadonlySet<Tag> = /*#__PURE__*/ new Set<Tag>([
  "Succeed",
  "Sync",
  "Eof",
  "Location",
  "Rest",
  "RestLen",
  "TillLineEnding",
  "Bom",
  "Escaped",
  "Service",
  "Opt",
  "OrElseSucceed",
  "Peek",
  "Not"
])

/** Whether a parser can succeed without consuming input, if that depends on no other parser. */
const emptiness = (node: Node): boolean | undefined => {
  if (consuming.has(node._tag)) return false
  if (emptiable.has(node._tag)) return true
  switch (node._tag) {
    case "Literal":
      return isEmptyUnits(node.literal)
    case "Take":
      return node.count === 0
    case "Fixed":
      return node.size === 0
    case "TakeWhile":
    case "TakeUntil":
    case "TakeUntilAny":
      return node.min === 0
    default:
      return undefined
  }
}

/**
 * A search of the parsers reachable without consuming input. Parsers are
 * identified by their nodes, which a `Parser.named` copy shares.
 */
class Search {
  /** Nodes known to be able to succeed without consuming. */
  private readonly empties = new Set<Node>()
  private visiting = new Set<Node>()
  private visited = 0
  /** Whether an opaque parser was met, or the search gave up. */
  uncertain = false

  constructor(
    readonly cautious: boolean,
    /** Whether to take a parser whose output is checked (`filter`, `tryMap`) to reject what it reads from nothing. */
    private readonly checksReject: boolean = false
  ) {}

  /** Counts a parser; `false` once there are too many. */
  private visit(): boolean {
    if (++this.visited <= maxVisited) return true
    this.uncertain = true
    return false
  }

  /**
   * Whether `p` can succeed without consuming input: the least fixpoint,
   * reached by evaluating again until no more parsers turn out to be able to.
   */
  isNullable(p: ParserLike): boolean {
    let known: number
    do {
      known = this.empties.size
      this.visiting = new Set()
      if (this.nullable(p)) return true
    } while (this.empties.size > known)
    return false
  }

  private readonly nullable = (p: ParserLike): boolean => {
    const node = nodeOf(p)
    if (this.empties.has(node)) return true
    if (this.visiting.has(node)) return false
    this.visiting.add(node)
    if (!this.visit()) return this.cautious
    const empty = !this.rejects(node) && this.compute(node)
    if (empty) this.empties.add(node)
    return empty
  }

  /** Whether `node` checks what its parser gave, so might not accept what it gives for nothing. */
  private rejects(node: Node): boolean {
    return (
      this.checksReject &&
      (P.isTagged(node, "TryMap") ||
        P.isTagged(node, "FilterMap") ||
        P.isTagged(node, "MapOrFail") ||
        P.isTagged(node, "Filter"))
    )
  }

  private compute(node: Node): boolean {
    const known = emptiness(node)
    if (known !== undefined) return known
    switch (node._tag) {
      case "Opaque":
        return this.cautious
      case "Combinator":
        return this.cautious || node.parsers.every(this.nullable)
      // Whether its continuation consumes is as hidden as an `Opaque` parser
      case "FlatMap":
        return this.cautious && this.nullable(node.self)
      case "Suspend":
        return this.nullable(bodyOf(node))
      case "Alt":
      case "ResumeAfter":
      case "RetryAfter":
        return children(node).some(this.nullable)
      case "Dispatch":
        return this.nullable(node.selector) && this.selects(node)
      case "RepeatTill":
        return this.nullable(node.end) && this.repeats(node)
      case "Repeat":
      case "Fold":
      case "Separated":
        return this.repeats(node)
      case "SeparatedFold":
        return this.nullable(node.self)
      // Sequences, and the parsers that wrap one other
      default:
        return children(node).every(this.nullable)
    }
  }

  /** Whether a case of a `dispatch` can match nothing; those a function chooses are unknown, so might. */
  private selects(node: NodeOf<"Dispatch">): boolean {
    return node.cases === undefined || children(node).slice(1).some(this.nullable)
  }

  /** Whether a repetition's elements can match nothing, if only for want of any. */
  private repeats(node: { readonly self: ParserLike; readonly min: number }): boolean {
    return node.min === 0 || this.nullable(node.self)
  }

  /** `parsers` up to and including the first that must consume. */
  private prefix(parsers: ReadonlyArray<ParserLike>): ReadonlyArray<ParserLike> {
    const end = parsers.findIndex((p) => !this.isNullable(p))
    return end < 0 ? parsers : parsers.slice(0, end + 1)
  }

  /** The parsers `node` can run where it starts. */
  private leftmost(node: Node): ReadonlyArray<ParserLike> {
    switch (node._tag) {
      case "Opaque":
        this.uncertain = true
        return []
      case "Suspend":
        return [bodyOf(node)]
      case "FlatMap":
        if (this.isNullable(node.self)) this.uncertain = true
        return [node.self]
      case "Seq":
      case "Struct":
      case "SeqWith":
      case "ZipWith":
      case "Separated":
      case "SeparatedFold":
        return this.prefix(children(node))
      case "Combinator":
        return node.sequential === true ? this.prefix(node.parsers) : node.parsers
      case "Escaped":
        // The escape follows the control character
        return [node.normal]
      case "Dispatch":
        if (!this.isNullable(node.selector)) return [node.selector]
        if (node.cases === undefined) this.uncertain = true
        return children(node)
      default:
        return children(node)
    }
  }

  /**
   * The shortest way from `target` back to itself without consuming input,
   * as the names of the rules and `suspend`ed parsers on it.
   */
  loop(target: Node, name: string, options: LoopOptions = byLabel): ReadonlyArray<string> | undefined {
    const seen = new Set<Node>()
    // Breadth first: `queue` grows while it is read
    const queue: Array<Step> = [{ node: target, path: [name] }]
    for (const { node, path } of queue) {
      for (const p of this.leftmost(node)) {
        const child = nodeOf(p)
        if (child === target) return [...path, name]
        if (seen.has(child) || (options.outsideRules && isRule(child)) || !this.visit()) continue
        seen.add(child)
        const label = labelOn(node, child, p, options.nameOf)
        queue.push({ node: child, path: label === undefined ? path : [...path, label] })
      }
    }
    return undefined
  }
}

/** How to search for loops. */
interface LoopOptions {
  readonly nameOf: (p: ParserLike) => string
  /** Whether to leave out the loops through a `Parser.rule`, which stops them. */
  readonly outsideRules: boolean
}

const byLabel: LoopOptions = { nameOf, outsideRules: false }

const isRule = (node: Node): boolean => P.isTagged(node, "Suspend") && node.rule !== undefined

/** A parser on the way back to a rule, and the names on the way to it. */
interface Step {
  readonly node: Node
  readonly path: ReadonlyArray<string>
}

/**
 * What a path calls `child`, the node of `p`, reached from `node`: a rule
 * names itself, and so does what a `suspend` stands for, unless that is a rule.
 */
const labelOn = (node: Node, child: Node, p: ParserLike, name: LoopOptions["nameOf"]): string | undefined => {
  if (P.isTagged(child, "Suspend")) return child.rule?.name
  return P.isTagged(node, "Suspend") && node.rule === undefined ? name(p) : undefined
}

/** Whether a rule may re-enter itself where it starts. */
export const mayGrow = (rule: NodeOf<"Suspend">): boolean => {
  const search = new Search(true)
  return search.loop(rule, "") !== undefined || search.uncertain
}

/** The nodes reachable from `root`, in the order they are written, up to {@link maxVisited}. */
export const reachable = (root: ParserLike): ReadonlySet<Node> => {
  const seen = new Set<Node>()
  const stack = [root]
  for (let p = stack.pop(); p !== undefined && seen.size < maxVisited; p = stack.pop()) {
    const node = nodeOf(p)
    if (seen.has(node)) continue
    seen.add(node)
    const next = P.isTagged(node, "Suspend") ? [bodyOf(node)] : children(node)
    for (let i = next.length - 1; i >= 0; i--) stack.push(arrayAt(next, i))
  }
  return seen
}

/** The rule a `Suspend` stands for, and its name: a `Parser.rule` itself, or the parser a `suspend` gives. */
const targetOf = (node: NodeOf<"Suspend">, name: LoopOptions["nameOf"]): readonly [target: Node, name: string] => {
  if (node.rule !== undefined) return [node, node.rule.name]
  const body = node.resolve()
  return [nodeOf(body), name(body)]
}

/** The left-recursive rules and `suspend`ed parsers reachable from `root`. */
export const loops = (root: ParserLike): ReadonlyArray<Loop> => loopsAmong(reachable(root))

/**
 * The loops that recurse forever: those that no `Parser.rule` takes part in.
 * `name` names the parsers a `suspend` stands for.
 */
export const endlessLoops = (root: ParserLike, name: (p: ParserLike) => string): ReadonlyArray<Loop> =>
  loopsAmong(reachable(root), { nameOf: name, outsideRules: true })

/** Whether `p` is known to be able to succeed without consuming input. */
export const matchesEmpty = (p: ParserLike): boolean => new Search(false, true).isNullable(p)

const loopsAmong = (nodes: ReadonlySet<Node>, options: LoopOptions = byLabel): ReadonlyArray<Loop> => {
  const targets = new Map<Node, string>()
  for (const node of nodes) if (P.isTagged(node, "Suspend")) targets.set(...targetOf(node, options.nameOf))
  const out: Array<Loop> = []
  for (const [target, rule] of targets) {
    // A `suspend` of a rule, or of another `suspend`, is listed as what that stands for
    if (P.isTagged(target, "Suspend") && (target.rule === undefined || options.outsideRules)) continue
    const path = new Search(false).loop(target, rule, options)
    if (path !== undefined) out.push({ rule, path })
  }
  return out
}

/** Whether running `root` might loop: some parser is left-recursive, or one that could be hides what it runs. */
export const mayLoop = (root: ParserLike): boolean => {
  const nodes = reachable(root)
  for (const node of nodes) if (P.isTagged(node, "Opaque") || P.isTagged(node, "FlatMap")) return true
  return Arr.isReadonlyArrayNonEmpty(loopsAmong(nodes))
}

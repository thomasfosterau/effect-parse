/**
 * The rules of a grammar: which of its parsers stand on their own in a
 * description, and what they are called.
 *
 * A rule is a parser the user named (`Parser.named`, `Parser.rule`,
 * `Syntax.node`), or one that a `suspend` stands for, since recursion can be
 * written only as a reference. Rules are identified by their node and name,
 * as a `Parser.named` copy shares its node with the original.
 */
import * as Predicate from "effect/Predicate"
import type { Node, ParserLike } from "../node.js"
import { children, describedNode, isNamed, labelOf, nodeOf } from "../node.js"
import { bodyOf, maxVisited, reachable } from "../leftmost.js"

import { at as arrayAt } from "../array.js"

/** How many rules a grammar is described with. */
const maxRules = 1_000

/** What a parser shares with its `Parser.named` copies: its node, or its step when nothing describes it. */
type Identity = Node | ParserLike["step"]

const idOf = (parserLike: ParserLike): Identity => describedNode(parserLike) ?? parserLike.step

/** A parser that is a reference to a rule. */
interface Reference {
  readonly id: Identity
  /** The name the user gave the rule, if any. */
  readonly name: string | undefined
  /** What the rule matches. */
  readonly body: ParserLike
  /** Whether `body` is the rule itself, so must be described by its node rather than as a reference. */
  readonly own: boolean
}

export interface Rule extends Reference {
  /** The rule's name in the description, unique in the grammar. */
  readonly title: string
  /** Whether nothing names the rule, so that its title is made up. */
  readonly unnamed: boolean
  /** The rules from the start to this one, both included. */
  readonly path: ReadonlyArray<string>
}

export interface Rules {
  readonly start: Rule
  /** Every rule, the start first, in the order they are referred to. */
  readonly all: ReadonlyArray<Rule>
  /** The rule `p` refers to, or `undefined` when `p` is part of the rule it is in. */
  readonly refer: (p: ParserLike) => Rule | undefined
  /** Whether `p` is a reference, even to a rule past the size limit. */
  readonly isReference: (p: ParserLike) => boolean
}

/** The rule `parserLike` names by itself: `undefined` for a parser that is a rule only because a `suspend` stands for it. */
const namedReference = (parserLike: ParserLike): Reference | undefined => {
  const node = nodeOf(parserLike)
  if (node._tag === "Suspend" && node.rule !== undefined) {
    return { id: node, name: labelOf(parserLike), body: node.rule.body(), own: false }
  }
  if (isNamed(parserLike)) return { id: idOf(parserLike), name: labelOf(parserLike), body: parserLike, own: true }
  return node._tag === "Syntax" && node.named ? { id: node, name: node.kind, body: parserLike, own: true } : undefined
}

/** The parser that a `suspend`, or a `suspend` of one, stands for; `undefined` when they only stand for each other. */
const suspended = (parserLike: ParserLike): ParserLike | undefined => {
  const seen = new Set<Node>()
  let target = parserLike
  for (let node = nodeOf(parserLike); node._tag === "Suspend" && node.rule === undefined; node = nodeOf(target)) {
    if (seen.has(node) || (target !== parserLike && isNamed(target))) break
    seen.add(node)
    target = bodyOf(node)
  }
  return seen.has(nodeOf(target)) && !isNamed(target) ? undefined : target
}

const isSuspend = (parserLike: ParserLike): boolean => {
  const node = nodeOf(parserLike)
  return node._tag === "Suspend" && node.rule === undefined
}

/** The combinators whose errors keep the label of the parser they wrap. */
const keepsLabel: ReadonlySet<Node["_tag"]> = /*#__PURE__*/ new Set<Node["_tag"]>([
  "Map",
  "As",
  "Tap",
  "TryMap",
  "FilterMap",
  "MapOrFail",
  "Filter",
  "Taken",
  "WithTaken",
  "WithSpan",
  "MapSpan",
  "FastPath",
  "Mode",
  "Quiet",
  "MapError",
  "OrFail",
  "Provide",
  "ResumeAfter",
  "RetryAfter",
  "Syntax"
])

/** The parser inside `node` whose label its errors carry. */
const labelSource = (node: Node): ParserLike | undefined => {
  if (node._tag === "Seq") return Predicate.isNumber(node.output) ? arrayAt(node.parsers, node.output) : undefined
  return "self" in node && keepsLabel.has(node._tag) ? node.self : undefined
}

/** The label the errors of `parserLike` carry: that of its `expected` or `context`, through the combinators that keep it. */
const labelled = (parserLike: ParserLike, isReference: (p: ParserLike) => boolean): string | undefined => {
  for (let next: ParserLike | undefined = parserLike; next !== undefined;) {
    const node = nodeOf(next)
    if (node._tag === "Expected") return node.description
    if (node._tag === "Context") return node.label
    if (node._tag === "Trace") return node.name
    next = labelSource(node)
    if (next !== undefined && isReference(next)) return undefined
  }
  return undefined
}

/** The parsers directly inside the body of a rule, not entering the rules it refers to. */
export const walk = (
  rule: Reference,
  isReference: (p: ParserLike) => boolean,
  visit: (p: ParserLike, node: Node, isReference: boolean) => void
): void => {
  const seen = new Set<Node>()
  const stack: Array<readonly [p: ParserLike, own: boolean]> = [[rule.body, rule.own]]
  for (let item = stack.pop(); item !== undefined && seen.size < maxVisited; item = stack.pop()) {
    const [parserLike, own] = item
    const node = nodeOf(parserLike)
    if (!own && isReference(parserLike)) {
      visit(parserLike, node, true)
      continue
    }
    if (seen.has(node)) continue
    seen.add(node)
    // A `suspend` the user named refers to what it stands for
    const next = node._tag === "Suspend" ? [bodyOf(node)] : children(node)
    visit(parserLike, node, false)
    for (let index = next.length - 1; index >= 0; index--) stack.push([arrayAt(next, index), false])
  }
}

/** The parsers that a `suspend` stands for and nothing names. */
const suspendedIds = (root: ParserLike): ReadonlySet<Identity> => {
  const out = new Set<Identity>()
  for (const node of reachable(root)) {
    if (node._tag !== "Suspend" || node.rule !== undefined) continue
    const body = bodyOf(node)
    const target = isNamed(body) ? body : suspended(body)
    if (target !== undefined && namedReference(target) === undefined) out.add(idOf(target))
  }
  return out
}

/** A rule found, before its name is settled. */
interface Found extends Reference {
  readonly from: Found | undefined
}

/** Gives each name once: a second `a` is `a_2`, or what else `separator` makes it. */
export const uniquely = (separator: string = "_"): ((name: string) => string) => {
  const taken = new Map<string, number>()
  return (name) => {
    let unique = name
    let count = taken.get(name) ?? 1
    while (taken.has(unique)) unique = `${name}${separator}${++count}`
    taken.set(name, count)
    taken.set(unique, 1)
    return unique
  }
}

/** Finds the rules reachable from `root`, and names them. */
export const rulesOf = (root: ParserLike): Rules => {
  const targets = suspendedIds(root)
  const unnamed = (parserLike: ParserLike): Reference => ({
    id: idOf(parserLike),
    name: undefined,
    body: parserLike,
    own: true
  })
  const reference = (parserLike: ParserLike): Reference | undefined => {
    const named = namedReference(parserLike)
    if (named !== undefined) return named
    if (isSuspend(parserLike)) {
      const target = suspended(parserLike)
      // A `suspend` that stands for itself matches nothing, and is left as it is
      return target === undefined || target === parserLike ? undefined : (namedReference(target) ?? unnamed(target))
    }
    return targets.has(idOf(parserLike)) ? unnamed(parserLike) : undefined
  }
  const isReference = (parserLike: ParserLike): boolean => reference(parserLike) !== undefined

  const found = new Map<Identity, Map<string | undefined, Found>>()
  const order: Array<Found> = []
  const find = (ref: Reference, from: Found | undefined): void => {
    let byName = found.get(ref.id)
    if (byName === undefined) found.set(ref.id, (byName = new Map()))
    if (byName.has(ref.name) || order.length >= maxRules) return
    const rule: Found = { ...ref, from }
    byName.set(ref.name, rule)
    order.push(rule)
  }
  const start = reference(root)
  find(start ?? unnamed(root), undefined)
  // Breadth first, so that each path is the shortest: `order` grows while it is read
  for (const rule of order) {
    walk(rule, isReference, (parserLike) => {
      const ref = reference(parserLike)
      if (ref !== undefined) find(ref, rule)
    })
  }

  const unique = uniquely()
  const titles = new Map<Found, string>()
  const label = (rule: Found): string | undefined => labelled(rule.body, isReference)
  // The user's names come first, then the labels, so that only made-up names are changed
  for (const rule of order) if (rule.name !== undefined) titles.set(rule, unique(rule.name))
  for (const rule of order.slice(1)) {
    const name = rule.name === undefined ? label(rule) : undefined
    if (name !== undefined) titles.set(rule, unique(name))
  }
  const titleOf = (rule: Found): string => {
    let title = titles.get(rule)
    if (title === undefined) {
      title = unique(rule === order[0] ? (label(rule) ?? "start") : "rule")
      titles.set(rule, title)
    }
    return title
  }
  const pathOf = (rule: Found): ReadonlyArray<string> => {
    const path: Array<string> = []
    for (let at: Found | undefined = rule; at !== undefined; at = at.from) path.unshift(titleOf(at))
    return path
  }
  const rules = new Map<Found, Rule>()
  for (const rule of order) {
    const { body, id, name, own } = rule
    const unnamed = name === undefined && rule !== order[0] && label(rule) === undefined
    rules.set(rule, { body, id, name, own, title: titleOf(rule), unnamed, path: pathOf(rule) })
  }
  const all = Array.from(rules.values())
  return {
    start: arrayAt(all, 0),
    all,
    isReference,
    refer: (parserLike) => {
      const ref = reference(parserLike)
      const rule = ref === undefined ? undefined : found.get(ref.id)?.get(ref.name)
      return rule === undefined ? undefined : rules.get(rule)
    }
  }
}

/** Turns the nodes of `internal/node.ts` into the public model of `Grammar`. */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type { Description, Term, Token } from "../../Grammar.js"
import type { Input } from "../../Input.js"
import type { Node, NodeOf, ParserLike } from "../node.js"
import { isNamed, labelOf, nodeOf } from "../node.js"
import { isEmptyUnits } from "../text.js"
import { compile } from "../tokens.js"
import { complement, setRanges } from "./charset.js"
import type { Rules } from "./rules.js"
import { rulesOf } from "./rules.js"

import { at as arrayAt, recordAt } from "../array.js"

/** What an `expected` or `context` around a parser calls it. */
type Label = string | undefined

const empty: Term = { _tag: "Seq", terms: [] }
const never: Term = { _tag: "Alt", terms: [] }

const terminal = (token: Token): Term => ({ _tag: "Terminal", token })
const special = (description: string): Term => terminal({ _tag: "Special", description })
const any: Term = /*#__PURE__*/ terminal({ _tag: "Any" })

const isEmpty = (term: Term): boolean => Predicate.isTagged(term, "Seq") && Array.isReadonlyArrayEmpty(term.terms)
const isNever = (term: Term): boolean => Predicate.isTagged(term, "Alt") && Array.isReadonlyArrayEmpty(term.terms)

const literal = (value: Input, caseless: boolean = false): Term =>
  isEmptyUnits(value) ? empty : terminal({ _tag: "Literal", value, caseless })

const seq = (terms: ReadonlyArray<Term>): Term => {
  const flat = terms.flatMap((term) => (Predicate.isTagged(term, "Seq") ? term.terms : [term]))
  return flat.length === 1 ? arrayAt(flat, 0) : { _tag: "Seq", terms: flat }
}

const optional = (term: Term): Term => {
  if (isNever(term)) return empty
  if (Predicate.isTagged(term, "Repeat") && term.min <= 1) return { ...term, min: 0 }
  return isEmpty(term) || Predicate.isTagged(term, "Optional") ? term : { _tag: "Optional", term }
}

/** A choice: an alternative that matches nothing makes the rest optional, and one repeated is given once. */
const alt = (terms: ReadonlyArray<Term>): Term => {
  const flat = Array.dedupe(terms.flatMap((term) => (Predicate.isTagged(term, "Alt") ? term.terms : [term])))
  const rest = flat.filter((term) => !isEmpty(term))
  const choice: Term = rest.length === 1 ? arrayAt(rest, 0) : { _tag: "Alt", terms: rest }
  if (rest.length === flat.length) return choice
  return Array.isArrayEmpty(rest) ? empty : optional(choice)
}

const repeat = (term: Term, min: number, max: number, separator?: Term): Term => {
  if (max === 0 || isEmpty(term) || (min === 0 && isNever(term))) return empty
  if (min === 1 && max === 1) return term
  if (min === 0 && max === 1) return optional(term)
  const between = separator === undefined || isEmpty(separator) ? Option.none() : Option.some(separator)
  return { _tag: "Repeat", term, min, max, separator: between }
}

/** `term` zero or more times: a choice of repetitions, repeated, is a choice of what they repeat. */
const many = (terms: ReadonlyArray<Term>): Term =>
  repeat(
    alt(
      terms.map((term) =>
        Predicate.isTagged(term, "Repeat") && term.min <= 1 && term.max === Infinity && Option.isNone(term.separator)
          ? term.term
          : term
      )
    ),
    0,
    Infinity
  )

const opaque = (description: Label, terms: ReadonlyArray<Term> = []): Term => ({
  _tag: "Opaque",
  description: Option.fromUndefinedOr(description),
  terms
})

const lookahead = (term: Term, negated: boolean): Term => ({ _tag: "Lookahead", term, negated })

/** One token of a set. A set that isn't known is called what its label says, or else what errors call it. */
const set = (tokens: unknown, negate: boolean, isText: boolean, label: Label): Term => {
  const { description } = compile(tokens)
  const ranges = setRanges(tokens, isText)
  return terminal({
    _tag: "Set",
    ranges: Option.fromUndefinedOr(ranges === undefined || !negate ? ranges : complement(ranges)),
    description:
      ranges === undefined && label !== undefined ? label : negate ? `anything but ${description}` : description
  })
}

/** Whether a parser returns the very text it matched, so that a `dispatch` key is that text. */
const returnsText = (node: Node): boolean => {
  switch (node._tag) {
    case "Any":
    case "OneOf":
    case "Take":
    case "TakeWhile":
    case "TakeUntil":
    case "Taken":
    case "Identifier":
      return true
    case "Expected":
    case "Context":
    case "Quiet":
    case "Mode":
      return returnsText(nodeOf(node.self))
    default:
      return false
  }
}

/**
 * What the selector of a `dispatch` reads when it gives `key`, or `undefined`
 * when that can't be told from the key. A key is a string, even where the
 * selector gives a byte: `"34"`, from a parser of one token, can only be one,
 * while `"3"` may be either.
 */
const keyTerm = (selector: Node, keys: ReadonlyArray<string>): ((key: string) => Term) | undefined => {
  const byte = (key: string): Term => literal(new Uint8Array([Number(key)]))
  const areBytes = keys.every((key) => /^\d{1,3}$/.test(key) && Number(key) < 256)
  if (Predicate.isTagged(selector, "Fixed")) return selector.size === 1 && areBytes ? byte : undefined
  if (!returnsText(selector)) return undefined
  const single = Predicate.isTagged(selector, "Any") || Predicate.isTagged(selector, "OneOf")
  if (!single || keys.some((key) => !/^\d$/.test(key) && globalThis.Array.from(key).length === 1)) return literal
  return areBytes && keys.some((key) => key.length > 1) ? byte : undefined
}

class Describer {
  constructor(private readonly rules: Rules) {}

  /** What `parserLike` matches: a reference, when it is one to a rule. */
  term(parserLike: ParserLike, label?: Label): Term {
    const rule = this.rules.refer(parserLike)
    if (rule !== undefined) return { _tag: "NonTerminal", name: rule.title }
    return this.rules.isReference(parserLike) ? opaque("a rule beyond the size limit") : this.inside(parserLike, label)
  }

  private terms(parsers: ReadonlyArray<ParserLike>): ReadonlyArray<Term> {
    return parsers.map((parser) => this.term(parser))
  }

  /** What `parserLike` matches, by its own node. */
  // One case for each kind of node, so that the type checker finds one left out
  // fallow-ignore-next-line complexity
  inside(parserLike: ParserLike, label?: Label): Term {
    const node = nodeOf(parserLike)
    switch (node._tag) {
      case "Opaque":
        // The name of a rule says nothing more of what is in it
        return opaque(label ?? (isNamed(parserLike) ? undefined : labelOf(parserLike)))
      case "Succeed":
      case "Sync":
      case "Location":
      case "RestLen":
      case "Service":
        return empty
      case "Fail":
        return never
      case "Eof":
        return special("end of input")
      case "Suspend":
        // Unless it is named, only one that stands for itself isn't a reference
        return isNamed(parserLike) ? this.term(node.resolve()) : never
      case "Any":
        return any
      case "Literal":
        return literal(node.literal, node.caseless)
      case "OneOf":
        return set(node.set, node.negate, node.encoding !== undefined, label)
      case "Take":
        return repeat(any, node.count, node.count)
      case "Fixed":
        return repeat(any, node.size, node.size)
      case "TakeWhile":
        return repeat(set(node.set, node.negate, node.encoding !== undefined, label), node.min, node.max)
      case "TakeUntil":
        return terminal({ _tag: "Until", stops: [node.literal] })
      case "TakeUntilAny":
        return terminal({ _tag: "Until", stops: node.literals })
      case "Rest":
        return repeat(any, 0, Infinity)
      case "TillLineEnding":
        return repeat(set("\r\n", true, true, undefined), 0, Infinity)
      case "Identifier":
        return special("Unicode identifier")
      case "Bom":
        return optional(literal("\ufeff"))
      case "Escaped":
        return many([
          this.term(node.normal),
          seq([literal(String.fromCodePoint(node.control)), this.term(node.escape)])
        ])
      case "Filter":
      case "FilterMap": {
        const name = Predicate.isTagged(node, "Filter") ? node.predicate.name : node.f.name
        const description = label ?? (name === "" ? undefined : name)
        return {
          _tag: "Restricted",
          term: this.term(node.self),
          description: Option.fromUndefinedOr(description)
        }
      }
      case "Expected":
        return this.term(node.self, label ?? node.description)
      case "Context":
        return this.term(node.self, label ?? node.label)
      case "Map":
      case "As":
      case "Tap":
      case "TryMap":
      case "MapOrFail":
      case "Taken":
      case "WithTaken":
      case "Span":
      case "WithSpan":
      case "MapSpan":
      case "FastPath":
      case "Mode":
      case "Quiet":
      case "MapError":
      case "OrFail":
      case "Provide":
      case "Trace":
      case "Syntax":
      // Recovery accepts malformed input, which is no part of the grammar
      case "ResumeAfter":
      case "RetryAfter":
        return this.term(node.self, label)
      case "FlatMap":
        return seq([this.term(node.self), opaque(label)])
      case "Opt":
      case "OrElseSucceed":
        return optional(this.term(node.self))
      case "Peek":
        return lookahead(this.term(node.self), false)
      case "Not":
        return lookahead(this.term(node.self), true)
      case "Seq":
        // The label is that of the output kept: `expected` around `terminated(p, spaces)` is about `p`
        return seq(node.parsers.map((child, index) => this.term(child, node.output === index ? label : undefined)))
      case "Struct":
      case "SeqWith":
        return seq(this.terms(node.parsers))
      case "ZipWith":
        return seq(this.terms([node.self, node.that]))
      case "Alt":
        return alt(this.terms(node.parsers))
      case "Dispatch":
        return this.dispatch(node)
      case "Repeat":
      case "Fold":
        return repeat(this.term(node.self), node.min, node.max)
      case "RepeatTill":
        return seq([repeat(this.term(node.self), node.min, node.max), this.term(node.end)])
      case "Separated":
        return repeat(this.term(node.self), node.min, node.max, this.term(node.separator))
      case "SeparatedFold":
        return repeat(this.term(node.self), 1, Infinity, this.term(node.separator))
      case "Combinator":
        return node.operators === undefined
          ? opaque(label ?? labelOf(parserLike), this.terms(node.parsers))
          : this.expression(node.parsers, node.operators)
    }
  }

  private dispatch(node: NodeOf<"Dispatch">): Term {
    const { cases, otherwise } = node
    const selector = nodeOf(node.selector)
    const isPeek = Predicate.isTagged(selector, "Peek")
    const selected = isPeek ? empty : this.term(node.selector)
    if (cases === undefined) return seq([selected, opaque(undefined)])
    const keys = Reflect.ownKeys(cases)
    const names = keys.filter(Predicate.isString)
    const rest = otherwise === undefined ? [] : [otherwise]
    const read = isPeek || names.length < keys.length ? undefined : keyTerm(selector, names)
    if (read === undefined) {
      return seq([selected, alt(this.terms([...keys.map((key) => recordAt(cases, key)), ...rest]))])
    }
    return alt([
      ...names.map((key) => seq([read(key), this.term(recordAt(cases, key))])),
      ...rest.map((parserLike) => seq([selected, this.term(parserLike)]))
    ])
  }

  /** `Expression.make`: operands with prefix and postfix operators, separated by infix ones. */
  private expression(parsers: ReadonlyArray<ParserLike>, count: NonNullable<NodeOf<"Combinator">["operators"]>): Term {
    const [operand = never, ...operators] = this.terms(parsers)
    const infixAt = count.prefix + count.postfix
    const some = (from: number, to?: number): ReadonlyArray<Term> => operators.slice(from, to)
    const applied = seq([many(some(0, count.prefix)), operand, many(some(count.prefix, infixAt))])
    const infix = some(infixAt)
    return Array.isReadonlyArrayEmpty(infix) ? applied : repeat(applied, 1, Infinity, alt(infix))
  }
}

export const describe = (root: ParserLike): Description => {
  const rules = rulesOf(root)
  const describer = new Describer(rules)
  return {
    start: rules.start.title,
    rules: rules.all.map((rule) => ({
      name: rule.title,
      term: rule.own ? describer.inside(rule.body) : describer.term(rule.body)
    }))
  }
}

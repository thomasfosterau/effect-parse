/** Lays a description out as railroad diagrams. */
import * as Array from "effect/Array"
import * as Option from "effect/Option"
import type { Description, RailroadJson, RailroadNode, Repeat, Term } from "../../Grammar.js"
import type { Input } from "../../Input.js"
import { describeLiteral } from "../tokens.js"
import { codesOf, isPrintable, opaqueText, restrictionText, timesText, tokenText } from "./print.js"

const skip: RailroadNode = { type: "Skip" }
const comment = (text: string): RailroadNode => ({ type: "Comment", text })
const terminal = (text: string): RailroadNode => ({ type: "Terminal", text })

/** A literal as it is typed, or quoted when that can't be seen. */
const literalText = (value: Input): string => {
  const codes = codesOf(value)
  return codes?.every(isPrintable) === true ? String.fromCodePoint(...codes) : describeLiteral(value)
}

/** A term inside a comment: enough to recognise it by. */
const brief = (term: Term): string => {
  switch (term._tag) {
    case "Terminal":
      return term.token._tag === "Literal" ? describeLiteral(term.token.value) : tokenText(term.token)
    case "NonTerminal":
      return term.name
    case "Alt":
      return term.terms.map(brief).join(" or ")
    case "Seq":
      return term.terms.map(brief).join(" ")
    case "Opaque":
      return opaqueText(term, brief)
    case "Optional":
      return `optional ${brief(term.term)}`
    case "Repeat":
      return `${brief(term.term)} (${timesText(term.min, term.max)})`
    case "Restricted":
      return `${brief(term.term)} (${restrictionText(term)})`
    case "Lookahead":
      return `${term.negated ? "not " : ""}followed by ${brief(term.term)}`
  }
}

const repeat = ({ max, min, separator, term }: Repeat): RailroadNode => {
  const item = node(term)
  const between = Option.match(separator, { onNone: () => skip, onSome: node })
  if (max === Infinity && min === 0) return { type: "ZeroOrMore", item, separator: between }
  if (max === Infinity && min === 1) return { type: "OneOrMore", item, separator: between }
  const times = comment(timesText(Math.max(min, 1), max))
  const counted: RailroadNode = {
    type: "OneOrMore",
    item,
    separator: Option.isNone(separator) ? times : { type: "Sequence", items: [between, times] }
  }
  return min === 0 ? { type: "Optional", item: counted } : counted
}

const node = (term: Term): RailroadNode => {
  switch (term._tag) {
    case "Seq":
      return Array.isReadonlyArrayEmpty(term.terms) ? skip : { type: "Sequence", items: term.terms.map(node) }
    case "Alt":
      return Array.isReadonlyArrayEmpty(term.terms)
        ? comment("never matches")
        : { type: "Choice", items: term.terms.map(node) }
    case "Optional":
      return { type: "Optional", item: node(term.term) }
    case "Repeat":
      return repeat(term)
    case "Restricted":
      return { type: "Sequence", items: [node(term.term), comment(restrictionText(term))] }
    case "NonTerminal":
      return { type: "NonTerminal", text: term.name }
    case "Lookahead":
    case "Opaque":
      return comment(brief(term))
    case "Terminal": {
      const { token } = term
      switch (token._tag) {
        case "Literal":
          return terminal(token.caseless ? `${literalText(token.value)} (any case)` : literalText(token.value))
        case "Set":
          return terminal(tokenText(token))
        default:
          return comment(tokenText(token))
      }
    }
  }
}

export const render = ({ rules, start }: Description): RailroadJson => ({
  start,
  rules: rules.map(({ name, term }) => ({ name, diagram: node(term) }))
})

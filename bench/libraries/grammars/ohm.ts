/** Ohm: a grammar, and a semantics that evaluates a match, after the project's own JSON example. */
import * as ohm from "ohm-js"
import type { Json } from "../../../examples/json.ts"
import { type ParseJson, unquote } from "./shared.ts"

const grammar = ohm.grammar(String.raw`
JSON {
  Value = Object | Array | string | number | true | false | null

  Object = "{" ListOf<Member, ","> "}"
  Member = string ":" Value
  Array = "[" ListOf<Value, ","> "]"

  string (a string) = "\"" char* "\""
  char = escape | ~("\"" | "\\" | "\u{0000}".."\u{001F}") any
  escape = "\\" ("\"" | "\\" | "/" | "b" | "f" | "n" | "r" | "t" | codePoint)
  codePoint = "u" hexDigit hexDigit hexDigit hexDigit

  number (a number) = "-"? whole ("." digit+)? (("e" | "E") ("+" | "-")? digit+)?
  whole = "0" | natural
  natural = "1".."9" digit*

  true = "true"
  false = "false"
  null = "null"

  space := " " | "\t" | "\n" | "\r"
}
`)

const semantics = grammar.createSemantics().addOperation<Json>("toJson", {
  Object: (_open, members, _close) =>
    Object.fromEntries(
      members.asIteration().children.map((member) => [member.child(0)["toJson"](), member.child(2)["toJson"]()])
    ),
  Array: (_open, values, _close) => values.asIteration().children.map((value) => value["toJson"]()),
  string(_open, _chars, _close) {
    return unquote(this.sourceString)
  },
  number(_sign, _whole, _point, _fraction, _e, _expSign, _exponent) {
    return Number(this.sourceString)
  },
  true: (_) => true,
  false: (_) => false,
  null: (_) => null
})

export const parseOhm: ParseJson = (text) => {
  const match = grammar.match(text)
  if (match.failed()) throw new Error(match.message)
  return semantics(match)["toJson"]()
}

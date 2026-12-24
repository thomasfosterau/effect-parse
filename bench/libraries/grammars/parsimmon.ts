/** Parsimmon: a language of combinators over regular-expression tokens, after the project's own JSON example. */
import Parsimmon from "parsimmon"
import type { Json } from "../../../examples/json.ts"
import { numberToken, type ParseJson, stringToken, unquote } from "./shared.ts"

const whitespace = Parsimmon.regexp(/[ \t\n\r]*/)
const token = <A>(parser: Parsimmon.Parser<A>) => parser.skip(whitespace)
const word = (text: string) => token(Parsimmon.string(text))

const language = Parsimmon.createLanguage<{
  value: Json
  string: string
  number: number
  array: ReadonlyArray<Json>
  pair: [string, Json]
  object: { readonly [key: string]: Json }
}>({
  value: (r) =>
    Parsimmon.alt<Json>(
      r.object,
      r.array,
      r.string,
      r.number,
      word("null").result(null),
      word("true").result(true),
      word("false").result(false)
    ),
  string: () => token(Parsimmon.regexp(stringToken)).map(unquote).desc("string"),
  number: () => token(Parsimmon.regexp(numberToken)).map(Number).desc("number"),
  array: (r) =>
    word("[")
      .then(r.value.sepBy(word(",")))
      .skip(word("]")),
  pair: (r) => Parsimmon.seq(r.string.skip(word(":")), r.value),
  object: (r) =>
    word("{")
      .then(r.pair.sepBy(word(",")))
      .skip(word("}"))
      .map((pairs) => Object.fromEntries(pairs))
})

const json = whitespace.then(language.value)

export const parseParsimmon: ParseJson = (text) => json.tryParse(text)

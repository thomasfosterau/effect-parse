/** Parjs: character parsers and piped combinators, after the project's own JSON example. */
import { anyCharOf, type Parjser, float, noCharOf, string, stringLen, whitespace } from "parjs"
import { between, later, manySepBy, many, map, mapConst, or, qthen, stringify, then, thenq } from "parjs/combinators"
import type { Json } from "../../../examples/json.ts"
import { escapes, type ParseJson } from "./shared.ts"

const value = later<Json>()

const escape = string("\\").pipe(
  qthen(
    anyCharOf(Array.from(escapes.keys()).join("")).pipe(
      map((char) => escapes.get(char) ?? char),
      or(
        string("u").pipe(
          qthen(stringLen(4)),
          map((digits) => String.fromCharCode(parseInt(digits, 16)))
        )
      )
    )
  )
)
const text: Parjser<string> = noCharOf('"\\').pipe(or(escape), many(), stringify(), between('"'))

const token = <A>(parser: Parjser<A>): Parjser<A> => parser.pipe(thenq(whitespace()))
const word = (word: string) => token(string(word))

const array: Parjser<Json> = value.pipe(
  manySepBy(word(",")),
  // A plain array: the combinator's own carries its separators
  map((values) => values.slice()),
  between(word("["), word("]"))
)

const member = token(text).pipe(thenq(word(":")), then(value))

const object: Parjser<Json> = member.pipe(
  manySepBy(word(",")),
  map((members): Json => Object.fromEntries(members)),
  between(word("{"), word("}"))
)

value.init(
  object.pipe(
    or(
      array,
      token(text),
      token(float({ allowImplicitZero: false })),
      word("null").pipe(mapConst(null)),
      word("true").pipe(mapConst(true)),
      word("false").pipe(mapConst(false))
    )
  )
)

const json = whitespace().pipe(qthen(value))

export const parseParjs: ParseJson = (input) => json.parse(input).value

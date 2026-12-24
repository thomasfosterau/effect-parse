/** Arcsecond: combinators over regular-expression tokens. */
import {
  between,
  char,
  choice,
  endOfInput,
  optionalWhitespace,
  type Parser,
  recursiveParser,
  regex,
  sepBy,
  sequenceOf,
  str,
  toValue
} from "arcsecond"
import type { Json } from "../../../examples/json.ts"
import { numberToken, type ParseJson, stringToken, unquote } from "./shared.ts"

const token = <A>(parser: Parser<A>) => sequenceOf([parser, optionalWhitespace]).map(([value]) => value)
/** `regex` takes patterns anchored at the start. */
const anchored = (pattern: RegExp) => regex(new RegExp(`^(?:${pattern.source})`))

const string = token(anchored(stringToken).map(unquote))
const number = token(anchored(numberToken).map(Number))
const comma = token(char(","))

const value: Parser<Json> = recursiveParser(() =>
  choice([
    object,
    array,
    string,
    number,
    token(str("null")).map(() => null),
    token(str("true")).map(() => true),
    token(str("false")).map(() => false)
  ])
)

const array: Parser<Json> = between<string, Array<Json>, string>(token(char("[")))(token(char("]")))(
  sepBy<string, Json, string, any>(comma)(value)
)

const member = sequenceOf([string, token(char(":")), value]).map(([key, , value]): [string, Json] => [key, value])

const object: Parser<Json> = between<string, Array<[string, Json]>, string>(token(char("{")))(token(char("}")))(
  sepBy<string, [string, Json], string, any>(comma)(member)
).map((members) => Object.fromEntries(members))

const json = sequenceOf([optionalWhitespace, value, endOfInput]).map(([, value]) => value)

export const parseArcsecond: ParseJson = (text) => toValue(json.run(text))

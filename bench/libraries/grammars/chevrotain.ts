/**
 * Chevrotain: a lexer of token types, and a parser class whose rules build
 * the value as they match (`EmbeddedActionsParser`, faster than a syntax tree
 * and a visitor). One parser is reused, as its performance guide asks.
 */
import { createToken, EmbeddedActionsParser, Lexer } from "chevrotain"
import type { Json } from "../../../examples/json.ts"
import { numberToken, type ParseJson, stringToken, unquote } from "./shared.ts"

const WhiteSpace = createToken({ name: "WhiteSpace", pattern: /[ \t\n\r]+/, group: Lexer.SKIPPED })
const True = createToken({ name: "True", pattern: "true" })
const False = createToken({ name: "False", pattern: "false" })
const Null = createToken({ name: "Null", pattern: "null" })
const LCurly = createToken({ name: "LCurly", pattern: "{" })
const RCurly = createToken({ name: "RCurly", pattern: "}" })
const LSquare = createToken({ name: "LSquare", pattern: "[" })
const RSquare = createToken({ name: "RSquare", pattern: "]" })
const Comma = createToken({ name: "Comma", pattern: "," })
const Colon = createToken({ name: "Colon", pattern: ":" })
const StringLiteral = createToken({ name: "StringLiteral", pattern: stringToken })
const NumberLiteral = createToken({ name: "NumberLiteral", pattern: numberToken })

const tokens = [
  WhiteSpace,
  NumberLiteral,
  StringLiteral,
  LCurly,
  RCurly,
  LSquare,
  RSquare,
  Comma,
  Colon,
  True,
  False,
  Null
]
const lexer = new Lexer(tokens, { positionTracking: "onlyOffset" })

class JsonParser extends EmbeddedActionsParser {
  constructor() {
    super(tokens)
    this.performSelfAnalysis()
  }

  readonly value: () => Json = this.RULE("value", (): Json =>
    this.OR([
      { ALT: () => unquote(this.CONSUME(StringLiteral).image) },
      { ALT: () => Number(this.CONSUME(NumberLiteral).image) },
      { ALT: () => this.SUBRULE(this.object) },
      { ALT: () => this.SUBRULE(this.array) },
      {
        ALT: () => {
          this.CONSUME(True)
          return true
        }
      },
      {
        ALT: () => {
          this.CONSUME(False)
          return false
        }
      },
      {
        ALT: () => {
          this.CONSUME(Null)
          return null
        }
      }
    ])
  )

  private readonly object = this.RULE("object", () => {
    const object: Record<string, Json> = {}
    this.CONSUME(LCurly)
    this.MANY_SEP({
      SEP: Comma,
      DEF: () => {
        const key = unquote(this.CONSUME(StringLiteral).image)
        this.CONSUME(Colon)
        object[key] = this.SUBRULE(this.value)
      }
    })
    this.CONSUME(RCurly)
    return object
  })

  private readonly array = this.RULE("array", () => {
    const array: Array<Json> = []
    this.CONSUME(LSquare)
    this.MANY_SEP({
      SEP: Comma,
      DEF: () => {
        array.push(this.SUBRULE(this.value))
      }
    })
    this.CONSUME(RSquare)
    return array
  })
}

const parser = new JsonParser()

export const parseChevrotain: ParseJson = (text) => {
  const { errors, tokens } = lexer.tokenize(text)
  parser.input = tokens
  const value = parser.value()
  const error = errors[0] ?? parser.errors[0]
  if (error !== undefined) throw new Error(error.message)
  return value
}

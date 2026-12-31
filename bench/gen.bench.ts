/**
 * The cost of building parsers inside a `Parser.gen` body, which happens on
 * every run, against the same parsers hoisted out of it.
 *
 * Each case runs many times, interleaved with the others, and the best
 * time is reported.
 *
 * Run with `pnpm build && pnpm bench:gen`.
 */
import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"

import { at as arrayAt } from "../src/internal/array.ts"
const inline = Parser.gen(function* () {
  yield* Token.literal("(")
  const decInt = yield* Ascii.decInt
  yield* Token.literal(",")
  const asciiDecInt = yield* Ascii.decInt
  yield* Token.literal(")")

  return { x: decInt, y: asciiDecInt }
})

const open = Token.literal("(")
const comma = Token.literal(",")
const close = Token.literal(")")
const hoisted = Parser.gen(function* () {
  yield* open
  const decInt = yield* Ascii.decInt
  yield* comma
  const asciiDecInt = yield* Ascii.decInt
  yield* close

  return { x: decInt, y: asciiDecInt }
})

const inlineSets = Parser.gen(function* () {
  const sign = yield* Parser.opt(Token.oneOf("+-"))
  const digits = yield* Token.takeWhile("0123456789", { min: 1 })
  yield* Token.takeWhile(" \t")

  return sign === undefined ? digits : sign + digits
})

const sign = Parser.opt(Token.oneOf("+-"))
const digits = Token.takeWhile("0123456789", { min: 1 })
const space = Token.takeWhile(" \t")
const hoistedSets = Parser.gen(function* () {
  const currentSign = yield* sign
  const currentDigits = yield* digits
  yield* space

  return currentSign === undefined ? currentDigits : currentSign + currentDigits
})

const cases: Array<[string, Parser.Parser<any, any>, string]> = [
  ["literals, inline", inline, "(12,-34)"],
  ["literals, hoisted", hoisted, "(12,-34)"],
  ["sets, inline", inlineSets, "-1234 "],
  ["sets, hoisted", hoistedSets, "-1234 "]
]

const count = 200_000
const best = cases.map(() => Infinity)
for (let round = 0; round < 15; round++) {
  cases.forEach(([, parser, input], index) => {
    const nowValue = performance.now()
    for (let innerIndex = 0; innerIndex < count; innerIndex++) Parser.parse(parser, input)
    best[index] = Math.min(arrayAt(best, index), performance.now() - nowValue)
  })
}
cases.forEach(([name], index) =>
  console.log(`${name.padEnd(18)} ${((arrayAt(best, index) * 1e6) / count).toFixed(0).padStart(6)} ns/parse`)
)

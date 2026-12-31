/**
 * One process of the library comparison: times every parser on every
 * document, and prints one JSON object of times in milliseconds, by parser
 * and then by document. `table.bench.ts` runs it.
 */
import { Compiler, Parser } from "@thomasfosterau/effect-parse"
import { json as fastJson } from "../../examples/json-fast.ts"
import { json } from "../../examples/json.ts"
import { bestOf, records } from "../shared.ts"
import { parseArcsecond } from "./grammars/arcsecond.ts"
import { parseChevrotain } from "./grammars/chevrotain.ts"
import { parseOhm } from "./grammars/ohm.ts"
import { parseParjs } from "./grammars/parjs.ts"
import { parseParsimmon } from "./grammars/parsimmon.ts"
import { parsePeggy } from "./grammars/peggy.ts"
import type { ParseJson } from "./grammars/shared.ts"
import type { DocumentSize, ParserName } from "./table.bench.ts"

/** Compiles its own copy of a parser, since compilation is per parser. */
const jit = (parser: typeof json): ParseJson => {
  const compiled = Compiler.jit(Parser.named(parser, "json"))
  return (text) => Parser.parseSync(compiled, text)
}

const parsers: Record<ParserName, ParseJson> = {
  "JSON.parse": (text) => JSON.parse(text),
  "json-fast.ts, JIT": jit(fastJson),
  "json.ts, JIT": jit(json),
  "json.ts, interpreted": (text) => Parser.parseSync(json, text),
  chevrotain: parseChevrotain,
  peggy: parsePeggy,
  parsimmon: parseParsimmon,
  parjs: parseParjs,
  "ohm-js": parseOhm,
  arcsecond: parseArcsecond
}

// ---- checking ----------------------------------------------------------------

const valid = [
  JSON.stringify(records(3), null, 2),
  ' { "a" : [ ] , "b" : { } , "c" : [ [ 1 ] , "" ] } \n',
  String.raw`["\"\\\/\b\f\n\r\t", "\u00e9 \uD83D\uDE00 x", "é 項目 😀", "\\u0041"]`,
  "[0, -1.5, 12e3, 1.25E-2, 4e+1, true, false, null]",
  '"top"'
]
const invalid = ["", "[1,]", '{"a" 1}', '{"a": 1', String.raw`["a\x"]`, "nul", "[1] 2"]

const accepts = (parse: ParseJson, text: string): boolean => {
  try {
    parse(text)
    return true
  } catch {
    return false
  }
}

// The comparison means nothing unless every parser reads the same language
for (const [name, parse] of Object.entries(parsers)) {
  for (const text of valid) {
    if (JSON.stringify(parse(text)) !== JSON.stringify(JSON.parse(text))) {
      throw new Error(`${name}: wrong result for ${text}`)
    }
  }
  for (const text of invalid) {
    if (accepts(parse, text)) throw new Error(`${name}: accepts ${text}`)
  }
}

// ---- timing ------------------------------------------------------------------

interface Document {
  readonly size: DocumentSize
  readonly records: number
  /** Parses per timed run, so that a run is long enough for the clock. */
  readonly batch: number
  readonly rounds: number
}

const documents: ReadonlyArray<Document> = [
  { size: "1 KB", records: 5, batch: 50, rounds: 25 },
  { size: "60 KB", records: 200, batch: 2, rounds: 20 },
  { size: "600 KB", records: 2000, batch: 1, rounds: 15 }
]

const times: Record<string, Partial<Record<DocumentSize, number>>> = {}
for (const { batch, records: count, rounds, size } of documents) {
  const text = JSON.stringify(records(count), null, 2)
  const cases = Object.entries(parsers)
    // Quadratic in the input
    .filter(([name]) => name !== "arcsecond" || size === "1 KB")
    .map(([name, parse]) => ({
      name,
      run: () => {
        for (let index = 0; index < batch; index++) parse(text)
      }
    }))
  for (const [{ name }, ms] of bestOf(cases, rounds)) {
    times[name] = { ...times[name], [size]: ms / batch }
  }
}
console.log(JSON.stringify(times))

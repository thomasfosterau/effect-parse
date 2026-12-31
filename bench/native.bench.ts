/**
 * The compiled JSON parser against the native `JSON.parse`, on documents of
 * different shapes and sizes.
 *
 * Each document is parsed from a string, and from its UTF-8 bytes: natively
 * with `TextDecoder` then `JSON.parse` (what `Response.json()` does), and
 * with `Text.utf8`, which parses the bytes without decoding them first.
 * `json-fast.ts` is the same grammar written for compiled parsers (objects
 * built with `Parser.fromEntries`). Every case runs many times, interleaved
 * with the others, and the best time is reported.
 *
 * Run with `pnpm build && pnpm bench:native`.
 */
import * as Option from "effect/Option"
import { Compiler, Parser, Text } from "@thomasfosterau/effect-parse"
import { json, type Json } from "../examples/json.ts"
import { jsonGrammar as fastJsonGrammar } from "../examples/json-fast.ts"
import { jsonGrammar } from "../examples/json-text.ts"
import { records } from "./shared.ts"

import { at as arrayAt } from "../src/internal/array.ts"
/** A deterministic PRNG (mulberry32), so every run parses the same documents. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let product = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product
  return ((product ^ (product >>> 14)) >>> 0) / 4294967296
}
const random = rng(2026)
const word = () => ["alpha", "beta", "gamma", "delta", "epsilon"][Math.floor(random() * 5)]

/** The values of the deep-nesting document. */
type Nested = number | readonly [Nested, number] | { readonly k: Nested }

interface Doc {
  readonly name: string
  readonly text: string
  /** How many times one timed run parses the document (small documents are parsed in batches). */
  readonly batch: number
}

const docs: Array<Doc> = [
  { name: "records, 1 KB", text: JSON.stringify(records(5)), batch: 500 },
  { name: "records, 600 KB (pretty)", text: JSON.stringify(records(2000), null, 2), batch: 1 },
  { name: "records, 4 MB", text: JSON.stringify(records(25000)), batch: 1 },
  {
    name: "numbers, 1 MB",
    text: JSON.stringify(Array.from({ length: 60000 }, () => (random() - 0.5) * 10 ** Math.floor(random() * 12))),
    batch: 1
  },
  {
    name: "ASCII strings, 1 MB",
    text: JSON.stringify(Array.from({ length: 20000 }, () => Array.from({ length: 8 }, word).join(" "))),
    batch: 1
  },
  {
    name: "escaped strings, 1 MB",
    text: JSON.stringify(
      Array.from({ length: 15000 }, (_, index) => `line ${index}\n\t"quoted" \\ back\u0001 é 😀 ${word()}`)
    ),
    batch: 1
  },
  {
    name: "deep nesting, 100 KB",
    text: JSON.stringify(
      Array.from({ length: 200 }, () => {
        let nested: Nested = 1
        for (let delta = 0; delta < 100; delta++) nested = delta % 2 === 0 ? [nested, delta] : { k: nested }
        return nested
      })
    ),
    batch: 1
  }
]

const decoder = new TextDecoder()
// One compiled copy of each grammar per compiler, since compilation is per parser
const compiled = <P extends Parser.Parser.Any>(value: P, backend: "jit" | "wasm"): P =>
  // SAFETY: `named` and the compilers return the parser they are given, typed as it
  Compiler[backend](
    Parser.named(
      value,
      Option.getOrElse(value.name, () => "json")
    )
  ) as P
const grammars = (backend: "jit" | "wasm") => ({
  tokenAscii: compiled(json, backend),
  textString: compiled(jsonGrammar(Text.string), backend),
  textUtf8: compiled(jsonGrammar(Text.utf8), backend),
  fastString: compiled(fastJsonGrammar(Text.string), backend),
  fastUtf8: compiled(fastJsonGrammar(Text.utf8), backend)
})
const byBackend = { jit: grammars("jit"), wasm: grammars("wasm") }

interface Case {
  readonly name: string
  readonly run: () => Json
}

const casesFor = (doc: Doc): Array<Case> => {
  const bytes = new TextEncoder().encode(doc.text)
  const text = doc.text
  // Two copies of each input, parsed in turn: no parser can reuse the previous run's input (the
  // WebAssembly compiler keeps the latest string it copied into its memory)
  const texts = [text, JSON.parse(JSON.stringify(text))]
  const byteses = [bytes, bytes.slice()]
  let turn = 0
  const nextText = (): string => arrayAt(texts, turn++ & 1)
  const nextBytes = (): Uint8Array => arrayAt(byteses, turn++ & 1)
  const compiledCases = (["jit", "wasm"] as const).flatMap((backend) => {
    const byBackendEntry = byBackend[backend]
    return [
      { name: `Token/Ascii, string (${backend})`, run: () => Parser.parseSync(byBackendEntry.tokenAscii, nextText()) },
      { name: `Text.string, string (${backend})`, run: () => Parser.parseSync(byBackendEntry.textString, nextText()) },
      { name: `Text.utf8, bytes (${backend})`, run: () => Parser.parseSync(byBackendEntry.textUtf8, nextBytes()) },
      {
        name: `json-fast, Text.string, string (${backend})`,
        run: () => Parser.parseSync(byBackendEntry.fastString, nextText())
      },
      {
        name: `json-fast, Text.utf8, bytes (${backend})`,
        run: () => Parser.parseSync(byBackendEntry.fastUtf8, nextBytes())
      }
    ]
  })
  return [
    { name: "JSON.parse(string)", run: () => JSON.parse(text) },
    { name: "JSON.parse(TextDecoder(bytes))", run: () => JSON.parse(decoder.decode(bytes)) },
    ...compiledCases
  ]
}

const time = (doc: Doc, run: () => Json): number => {
  const start = performance.now()
  for (let index = 0; index < doc.batch; index++) run()
  return (performance.now() - start) / doc.batch
}

console.log("Compiled effect-parse JSON parsers vs the native JSON.parse; best of 30 interleaved runs\n")
for (const doc of docs) {
  const cases = casesFor(doc)
  // Check the results before timing them
  const expected = JSON.stringify(JSON.parse(doc.text))
  for (const current of cases) {
    if (JSON.stringify(current.run()) !== expected) throw new Error(`${doc.name} / ${current.name}: wrong result`)
  }
  const best = cases.map(() => Infinity)
  for (let round = 0; round < 30; round++) {
    cases.forEach((current, index) => {
      best[index] = Math.min(arrayAt(best, index), time(doc, current.run))
    })
  }
  const mb = new TextEncoder().encode(doc.text).length / 1e6
  console.log(`${doc.name} (${mb >= 0.01 ? `${mb.toFixed(2)} MB` : `${(mb * 1000).toFixed(1)} KB`})`)
  cases.forEach((current, index) => {
    const ms = arrayAt(best, index)
    // Compare each parser with the native parse of the same input kind
    const native = arrayAt(best, current.name.includes("bytes") ? 1 : 0)
    const ratio = index < 2 ? "" : `  ${(ms / native).toFixed(1)}x native`
    const timing = ms < 0.1 ? `${(ms * 1000).toFixed(1).padStart(7)} µs` : `${ms.toFixed(2).padStart(7)} ms`
    console.log(`  ${current.name.padEnd(39)} ${timing}  ${(mb / (ms / 1000)).toFixed(0).padStart(5)} MB/s${ratio}`)
  })
  console.log()
}

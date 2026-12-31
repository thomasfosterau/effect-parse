/**
 * The tracked benchmarks: the fixed subset `regressions.bench.ts` times on
 * two commits. Prints one JSON object, each case's best time in milliseconds.
 *
 * With `--skip-failing`, a case that doesn't run is left out. Each case is
 * built inside its `make`, examples included, for that: on the older commit,
 * this file and the examples are the newer one's, and may use an API that the
 * older `dist/` doesn't have.
 */
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { Ascii, Compiler, Input, Parser, ParserStream, Text, Token } from "@thomasfosterau/effect-parse"
import { bestOf, records } from "./shared.ts"

interface Tracked {
  readonly name: string
  readonly make: () => Promise<() => void>
}

const tracked: Array<Tracked> = []
const track = (name: string, make: () => Promise<() => void>): void => {
  tracked.push({ name, make })
}

/** Compiles its own copy of a parser, since compilation is per parser. */
const compile = <P extends Parser.Parser.Any>(value: P, backend: "interpreted" | "jit" | "wasm"): P => {
  // SAFETY: `named` returns a copy of `p`, so the same parser type
  const own = Parser.named(value, "tracked") as P
  if (backend !== "interpreted") Compiler[backend](own)
  return own
}

// ---- JSON: three document sizes ----------------------------------------------

const documents = [
  { size: "1 KB", count: 5, batch: 200 },
  { size: "60 KB", count: 200, batch: 4 },
  { size: "600 KB", count: 2000, batch: 1 }
]
for (const { batch, count, size } of documents) {
  const text = JSON.stringify(records(count), null, 2)
  // Two copies, parsed in turn: the WebAssembly compiler would reuse the string it copied last
  const texts = [text, JSON.parse(JSON.stringify(text))]
  const bytes = new TextEncoder().encode(text)
  for (const backend of ["interpreted", "jit", "wasm"] as const) {
    track(`JSON ${size}, string / ${backend}`, async () => {
      const { json } = await import("../examples/json.ts")
      const parser = compile(json, backend)
      return () => {
        for (let index = 0; index < batch; index++) Parser.parseSync(parser, texts[index & 1])
      }
    })
    track(`JSON ${size}, UTF-8 / ${backend}`, async () => {
      const { jsonGrammar } = await import("../examples/json-fast.ts")
      const parser = compile(jsonGrammar(Text.utf8), backend)
      return () => {
        for (let index = 0; index < batch; index++) Parser.parseSync(parser, bytes)
      }
    })
  }
}

// ---- drivers: many small runs ------------------------------------------------

/** Runs `parser` from the end of its last match until the input ends, or fails if it stops matching. */
const lex = (parser: Parser.Parser<any, any>, source: string) => {
  const state = new Input.State(source)
  return () => {
    for (let pos = 0; pos < state.end; pos = state.pos) {
      if (Parser.run(parser, state.reset(pos)) === Input.Fail) throw new Error(`no token at ${pos}`)
    }
  }
}
const token = () =>
  Parser.preceded(
    Ascii.multispace0,
    Parser.alt(Token.takeWhile(Ascii.isAlphanumeric, { min: 1 }), Token.oneOf("{}();,"))
  )
const program = `${"foo bar 12 ( baz ; qux ) { 7 } ".repeat(2000)}end`
const row = () =>
  Parser.terminated(
    Parser.separated(
      Parser.alt(Parser.delimited(Token.literal('"'), Token.takeTill('"'), Token.literal('"')), Token.takeTill(",\n")),
      Token.literal(","),
      { min: 1 }
    ),
    Token.literal("\n")
  )
const csv = Array.from({ length: 4000 }, (_, index) => `${index},"name ${index}",${index * 3.5},x${index % 7}\n`).join(
  ""
)
const link = () => Parser.delimited(Token.literal("[["), Token.takeTill("]|\n", { min: 1 }), Token.literal("]]"))
const wiki = "text with [[a link]] and [single] brackets, [[broken link\n more words ".repeat(2000)

const chunksOf = (text: string, size: number): ReadonlyArray<string> =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size))

for (const backend of ["interpreted", "jit"] as const) {
  track(`lexer, one token per run / ${backend}`, async () => lex(compile(token(), backend), program))
  track(`scanner, most runs failing / ${backend}`, async () => {
    const parser = compile(link(), backend)
    const state = new Input.State(wiki)
    return () => {
      for (let pos = wiki.indexOf("["); pos >= 0;) {
        const failed = Parser.run(parser, state.reset(pos)) === Input.Fail
        pos = wiki.indexOf("[", failed ? pos + 1 : state.pos)
      }
    }
  })

  // ---- streams ---------------------------------------------------------------

  track(`stream parseMany, 4 KB chunks / ${backend}`, async () => {
    const parser = compile(row(), backend)
    const chunks = chunksOf(csv, 4096)
    return () => Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseMany(parser), Stream.runDrain))
  })
  track(`stream parseAll, 4 KB chunks / ${backend}`, async () => {
    const { json } = await import("../examples/json.ts")
    const parser = compile(json, backend)
    const chunks = chunksOf(JSON.stringify(records(400), null, 2), 4096)
    return () => Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(parser)))
  })
}

// ---- measuring ---------------------------------------------------------------

const attempt = async ({ make, name }: Tracked) => {
  try {
    const run = await make()
    run()
    return [{ name, run }]
  } catch (error) {
    if (!process.argv.includes("--skip-failing")) throw error
    console.error(`${name}: ${String(error)}`)
    return []
  }
}

const results: Record<string, number> = {}
const cases: Array<{ readonly name: string; readonly run: () => void }> = []
for (const each of tracked) cases.push(...(await attempt(each)))
for (const [{ name }, ms] of bestOf(cases, 30)) results[name] = ms
console.log(JSON.stringify(results))

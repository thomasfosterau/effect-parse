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
/**
 * Cases that start once the others are timed. All cases share the package's
 * functions, and V8 optimises those for every case that has run: a new case
 * among the others slows them by up to 17%, on the newer commit only.
 */
const trackedLast: Array<Tracked> = []

/** Compiles its own copy of a parser, since compilation is per parser. */
const compile = <P extends Parser.Parser.Any>(p: P, backend: "interpreted" | "jit" | "wasm"): P => {
  // SAFETY: `named` returns a copy of `p`, so the same parser type
  const own = Parser.named(p, "tracked") as P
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
      const p = compile(json, backend)
      return () => {
        for (let i = 0; i < batch; i++) Parser.parseSync(p, texts[i & 1])
      }
    })
    track(`JSON ${size}, UTF-8 / ${backend}`, async () => {
      const { jsonGrammar } = await import("../examples/json-fast.ts")
      const p = compile(jsonGrammar(Text.utf8), backend)
      return () => {
        for (let i = 0; i < batch; i++) Parser.parseSync(p, bytes)
      }
    })
  }
}

// ---- drivers: many small runs ------------------------------------------------

/** Runs `p` from the end of its last match until the input ends, or fails if it stops matching. */
const lex = (p: Parser.Parser<any, any>, source: string) => {
  const state = new Input.State(source)
  return () => {
    for (let pos = 0; pos < state.end; pos = state.pos) {
      if (Parser.run(p, state.reset(pos)) === Input.Fail) throw new Error(`no token at ${pos}`)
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
const csv = Array.from({ length: 4000 }, (_, i) => `${i},"name ${i}",${i * 3.5},x${i % 7}\n`).join("")
const link = () => Parser.delimited(Token.literal("[["), Token.takeTill("]|\n", { min: 1 }), Token.literal("]]"))
const wiki = "text with [[a link]] and [single] brackets, [[broken link\n more words ".repeat(2000)

const chunksOf = (s: string, size: number): ReadonlyArray<string> =>
  Array.from({ length: Math.ceil(s.length / size) }, (_, i) => s.slice(i * size, (i + 1) * size))

for (const backend of ["interpreted", "jit"] as const) {
  track(`lexer, one token per run / ${backend}`, async () => lex(compile(token(), backend), program))
  track(`scanner, most runs failing / ${backend}`, async () => {
    const p = compile(link(), backend)
    const state = new Input.State(wiki)
    return () => {
      for (let pos = wiki.indexOf("["); pos >= 0;) {
        const failed = Parser.run(p, state.reset(pos)) === Input.Fail
        pos = wiki.indexOf("[", failed ? pos + 1 : state.pos)
      }
    }
  })

  // ---- streams ---------------------------------------------------------------

  track(`stream parseMany, 4 KB chunks / ${backend}`, async () => {
    const p = compile(row(), backend)
    const chunks = chunksOf(csv, 4096)
    return () => Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseMany(p), Stream.runDrain))
  })
  track(`stream parseAll, 4 KB chunks / ${backend}`, async () => {
    const { json } = await import("../examples/json.ts")
    const p = compile(json, backend)
    const chunks = chunksOf(JSON.stringify(records(400), null, 2), 4096)
    return () => Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(p)))
  })
}

// ---- Markdown ----------------------------------------------------------------

const article = `## A heading with \`code\`

A paragraph of *emphasis*, **strong text**, a [link](https://example.com/a "title") and a [reference][ref],
over two lines, with &amp; and \\* in it, and a bare https://example.com/path.

> - a list in a quote
>   1. and one in that
>
>     over two paragraphs

\`\`\`ts
const code = "a fence"
\`\`\`

| a | b |
| - | - |
| 1 | ~~2~~ |

[ref]: <https://example.com/ref> 'a definition'

`.repeat(100)
for (const extensions of ["CommonMark", "GFM"] as const) {
  const make = async () => {
    // Imported here, as the older commit may not have the module
    const { Markdown } = await import("@thomasfosterau/effect-parse")
    const p = Markdown.parser(extensions === "GFM" ? { extensions: Markdown.gfm } : {})
    return () => {
      for (let i = 0; i < 4; i++) Parser.parseSync(p, article)
    }
  }
  trackedLast.push({ name: `Markdown 50 KB / ${extensions}`, make })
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
for (const group of [tracked, trackedLast]) {
  const cases: Array<{ readonly name: string; readonly run: () => void }> = []
  for (const each of group) cases.push(...(await attempt(each)))
  for (const [{ name }, ms] of bestOf(cases, 30)) results[name] = ms
}
console.log(JSON.stringify(results))

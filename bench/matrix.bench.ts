/**
 * The matrix: the time and the garbage of every kind of parser, interpreted
 * and with each compiler, on inputs small enough that one part of the
 * library dominates each case.
 *
 * The other benchmarks time whole grammars. This one says which part of the
 * library a change moved: a row per token, combinator, number, text encoding,
 * binary reader, runner, driver and error path. Each case reports its best
 * time over many interleaved runs, and the bytes one run allocates (the
 * growth of the heap across a run no collection interrupted), both per item
 * of its input.
 *
 * Run with `vp run bench:matrix`. Arguments, all optional:
 *
 * - a substring of `group / name` picks the cases;
 * - `--rounds=60` sets the number of rounds;
 * - `--save=before.json` writes the figures, and `--compare=before.json`
 *   prints each case against the saved ones, for a before and after.
 */
import * as fs from "node:fs"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
  Ascii,
  Binary,
  Bits,
  Compiler,
  Encoding,
  Expression,
  Input,
  Lexer,
  Parser,
  ParserSchema,
  ParserStream,
  Syntax,
  Text,
  Token
} from "@thomasfosterau/effect-parse"
import { ast, evaluate } from "../examples/arithmetic.ts"
import { request } from "../examples/http.ts"
import { ini } from "../examples/ini.ts"
import { json } from "../examples/json.ts"
import { json as syntaxJson } from "../examples/json-syntax.ts"
import { records } from "./shared.ts"

interface Case {
  readonly name: string
  /** How many items one run parses. */
  readonly items: number
  readonly run: () => void
}

const cases: Array<Case> = []
const add = (name: string, items: number, run: () => void): void => {
  cases.push({ name, items, run })
}

const backends = ["interpreted", "closure", "jit", "wasm"] as const

/**
 * Adds `grammar` over `input` once per backend. Each backend compiles its own
 * copy, since compilation is per parser. The run must succeed.
 */
const grammar = <I extends Input.Input>(
  name: string,
  make: () => Parser.Parser<any, any, never, I>,
  input: I,
  items: number
): void => {
  for (const backend of backends) {
    const p = make()
    // `named` copies the parser, so that shared parsers are not compiled for the other backends
    const own = Parser.named(
      p,
      Option.getOrElse(p.name, () => name)
    )
    if (backend !== "interpreted") Compiler[backend](own)
    add(`${name} / ${backend}`, items, () => {
      const result = parseAny(own, input)
      if (Result.isFailure(result)) throw new Error(`${name}: ${result.failure.message}`)
    })
  }
}

// SAFETY: the parser and its input agree on `I`, which `Source` hides from inference
const parseAny = <I extends Input.Input>(p: Parser.Parser<any, any, never, I>, input: I) =>
  Parser.parse(p as Parser.Parser<any, any, never, any>, input)

/** `repeat` without its array of results, so that a token's own cost shows. */
const each = <I extends Input.Input>(p: Parser.Parser<any, any, never, I>): Parser.Parser<number, any, never, I> =>
  Parser.fold(p, { init: () => 0, f: (n) => n + 1 })

const n = 4000
const lines = (line: (i: number) => string, count = n): string =>
  Array.from({ length: count }, (_, i) => line(i)).join("")
const encode = (s: string) => new TextEncoder().encode(s)

// ---- tokens -----------------------------------------------------------------

const words = lines((i) => `word${i % 100} `)
const wordsUtf8 = encode(words)
const alnum = [Token.range("a", "z"), Token.range("0", "9")]
grammar("token literal", () => each(Token.literal("ab,")), "ab,".repeat(n), n)
grammar("token caseless", () => each(Ascii.caseless("ab,")), "aB,".repeat(n), n)
grammar("token any", () => each(Token.any), "abcd".repeat(n / 4), n)
grammar("token oneOf set", () => each(Token.oneOf("abcd")), "abcd".repeat(n / 4), n)
grammar("token oneOf ranges", () => each(Token.oneOf(alnum)), "ab1d".repeat(n / 4), n)
grammar("token take", () => each(Token.take(4)), "abcd".repeat(n), n)
grammar(
  "token takeWhile ranges",
  () => each(Parser.terminated(Token.takeWhile(alnum, { min: 1 }), Token.literal(" "))),
  words,
  n
)
grammar(
  "token takeWhile predicate",
  () =>
    each(
      Parser.terminated(
        Token.takeWhile((c: string) => c !== " "),
        Token.literal(" ")
      )
    ),
  words,
  n
)
grammar("token takeTill", () => each(Parser.terminated(Token.takeTill(" \n"), Token.literal(" "))), words, n)
grammar("token takeUntil", () => each(Parser.terminated(Token.takeUntil(" "), Token.literal(" "))), words, n)
grammar(
  "token takeWhile bytes",
  () =>
    each(
      Parser.terminated(
        Token.takeWhile<Uint8Array>([Token.range(97, 122), Token.range(48, 57)]),
        Token.literal(encode(" "))
      )
    ),
  wordsUtf8,
  n
)
const paragraph = "x".repeat(2000)
grammar(
  "token long run",
  () => each(Parser.terminated(Token.takeWhile(alnum), Token.literal("\n"))),
  `${paragraph}\n`.repeat(20),
  20
)

// ---- combinators ------------------------------------------------------------

const a = Token.literal("a")
const b = Token.literal("b")
const letters = ["a", "b", "c", "d", "e", "f", "g", "h"].map((c) => Token.literal(c))
grammar("combinator repeat", () => Parser.repeat(a), "a".repeat(n), n)
grammar("combinator separated", () => Parser.separated(a, b), `${"ab".repeat(n)}a`, n)
grammar("combinator repeatTill", () => Parser.repeatTill(a, b), `${"a".repeat(n)}b`, n)
grammar("combinator seq 2", () => each(Parser.seq(a, b)), "ab".repeat(n), n)
grammar("combinator seq 6", () => each(Parser.seq(a, b, a, b, a, b)), "ababab".repeat(n), n)
grammar("combinator struct 3", () => each(Parser.struct({ x: a, y: b, z: a })), "aba".repeat(n), n)
grammar("combinator alt first", () => each(Parser.alt(...letters)), "a".repeat(n), n)
grammar("combinator alt last of 8", () => each(Parser.alt(...letters)), "h".repeat(n), n)
grammar(
  "combinator dispatch",
  () => each(Parser.dispatch(Token.any, { a: Parser.succeed(1), b: Parser.succeed(2) })),
  "ab".repeat(n / 2),
  n
)
grammar("combinator opt, absent", () => each(Parser.seq(Parser.opt(b), a)), "a".repeat(n), n)
grammar("combinator optional, present", () => each(Parser.seq(Parser.optional(b), a)), "ba".repeat(n), n)
grammar("combinator peek and not", () => each(Parser.seq(Parser.peek(a), Parser.not(b), a)), "a".repeat(n), n)
grammar(
  "combinator labels",
  () => each(Parser.preceded(b, a.pipe(Parser.expected("an a"), Parser.context("letter"), Parser.cut))),
  "ba".repeat(n),
  n
)
grammar(
  "combinator map and filter",
  () =>
    each(
      a.pipe(
        Parser.map((s) => s.length),
        Parser.filter((x) => x > 0)
      )
    ),
  "a".repeat(n),
  n
)
grammar("combinator withSpan", () => each(Parser.withSpan(a)), "a".repeat(n), n)
grammar("combinator taken", () => each(Parser.taken(Parser.seq(a, b))), "ab".repeat(n), n)
grammar(
  "combinator flatMap",
  () => {
    const next = { a: b, b: a }
    return each(Parser.flatMap(Token.oneOf("ab"), (c) => (c === "a" ? next.a : next.b)))
  },
  "abba".repeat(n / 2),
  n
)
grammar(
  "combinator gen",
  () =>
    each(
      Parser.gen(function* () {
        const x = yield* a
        const y = yield* b
        return x + y
      })
    ),
  "ab".repeat(n),
  n
)
grammar("combinator permutation", () => each(Parser.permutation(a, b, Token.literal("c"))), "cab".repeat(n), n)

// ---- lexemes and layout -----------------------------------------------------

// The same tokens with `Lexer` and written by hand: `Lexer` must cost no more
const statements = lines((i) => `name${i % 10} = value ; // ${i}\n`)
const lexemes = (
  lexeme: <A>(p: Parser.Parser<A>) => Parser.Parser<A>,
  symbol: (s: string) => Parser.Parser<string>
): Parser.Parser<number, any> => {
  const name = lexeme(Token.takeWhile(alnum, { min: 1 }))
  return each(Parser.seq(name, symbol("="), name, symbol(";")))
}
grammar(
  "lexer lexeme and symbol",
  () => {
    const sc = Lexer.space({ whitespace: Ascii.multispace1, lineComment: Lexer.lineComment("//") })
    return lexemes(Lexer.lexeme(sc), Lexer.symbol(sc))
  },
  statements,
  n
)
grammar(
  "lexer lexeme and symbol, by hand",
  () => {
    const comment = Parser.preceded(Token.literal("//"), Token.takeTill("\n"))
    const sc = Parser.quiet(Parser.asVoid(Parser.repeat(Parser.alt(Ascii.multispace1, comment))))
    return lexemes(
      (p) => Parser.terminated(p, sc),
      (s) => Parser.terminated(Token.literal(s), sc)
    )
  },
  statements,
  n
)
const itemName = Token.takeWhile(alnum, { min: 1 })
grammar(
  "lexer indentBlock",
  () => each(Lexer.indentBlock(Ascii.multispace0, itemName, itemName)),
  "header\n  one\n  two\n  three\n".repeat(n / 4),
  n
)

// ---- numbers, escapes, expressions ------------------------------------------

grammar(
  "number decUint",
  () => each(Parser.terminated(Ascii.decUint, Token.literal(","))),
  lines((i) => `${i * 7},`),
  n
)
grammar(
  "number decInt",
  () => each(Parser.terminated(Ascii.decInt, Token.literal(","))),
  lines((i) => `-${i * 7},`),
  n
)
grammar(
  "number hexUint",
  () => each(Parser.terminated(Ascii.hexUint, Token.literal(","))),
  lines((i) => `${(i * 7).toString(16)},`),
  n
)
grammar(
  "number float",
  () => each(Parser.terminated(Ascii.float, Token.literal(","))),
  lines((i) => `${i * 1.25}e1,`),
  n
)
const quoted = () =>
  each(
    Parser.delimited(
      Token.literal('"'),
      Ascii.escaped(Token.takeTill('"\\', { min: 1 }), "\\", Token.oneOf('"\\n')),
      Token.literal('"')
    )
  )
grammar(
  "escaped, none",
  quoted,
  lines((i) => `"some text ${i % 100}"`),
  n
)
grammar(
  "escaped, some",
  quoted,
  lines((i) => `"some\\ntext \\"${i % 100}\\""`),
  n
)
grammar(
  "line tillLineEnding",
  () => each(Parser.terminated(Ascii.tillLineEnding, Ascii.lineEnding)),
  lines((i) => `a line ${i}\n`),
  n
)
grammar("expression separatedFoldl1", () => evaluate, `1${lines((i) => ` + ${i % 9} * (2 - ${i % 7})`, n / 4)}`, n / 4)
grammar("expression Pratt", () => ast, `1${lines((i) => ` + ${i % 9} * (2 - ${i % 7})`, n / 4)}`, n / 4)
grammar(
  "expression Pratt postfix",
  () =>
    Expression.make({
      operand: Ascii.decUint,
      operators: [
        Expression.postfix(Token.literal("!"), 4, (x: number) => x + 1),
        Expression.infixRight(Token.literal("^"), 3, (x: number, _, y: number) => (x + y) % 97)
      ]
    }),
  `1${lines((i) => `^${i % 9}!`, n / 4)}`,
  n / 4
)

// ---- text -------------------------------------------------------------------

const prose = lines((i) => (i % 3 === 0 ? "élan " : i % 3 === 1 ? "word " : "項目 "))
const textGrammar =
  <I extends string | Uint8Array>(T: Text.TextParsers<I>) =>
  () =>
    each(Parser.terminated(T.takeWhile(Text.isAlphabetic, { min: 1 }), T.literal(" ")))
grammar("text words, string", textGrammar(Text.string), prose, n)
grammar("text words, utf8", textGrammar(Text.utf8), encode(prose), n)
grammar("text words, utf16le", textGrammar(Text.utf16le), Encoding.utf16le.encode(prose), n)
grammar("text ASCII words, utf8", textGrammar(Text.utf8), encode(words.replaceAll(/\d+/g, "")), n)
grammar("text any, utf8", () => each(Text.utf8.any), encode("aé項b".repeat(n / 4)), n)
grammar(
  "text float, utf8",
  () => each(Parser.terminated(Text.utf8.float, Text.utf8.literal(","))),
  encode(lines((i) => `${i * 1.25},`)),
  n
)

// ---- binary and bits --------------------------------------------------------

const bytes = Uint8Array.from({ length: 16 * n }, (_, i) => (i * 31) & 0x7f)
grammar("binary u8", () => each(Binary.u8), bytes.subarray(0, n), n)
grammar("binary beU32", () => each(Binary.beU32), bytes.subarray(0, 4 * n), n)
grammar("binary leF64", () => each(Binary.leF64), bytes.subarray(0, 8 * n), n)
grammar("binary beU64", () => each(Binary.beU64), bytes.subarray(0, 8 * n), n)
grammar(
  "binary lengthTake",
  () => each(Binary.lengthTake(Binary.u8)),
  new Uint8Array(5 * n).map((_, i) => (i % 5 === 0 ? 4 : i & 0xff)),
  n
)
grammar(
  "binary record",
  () => each(Parser.struct({ id: Binary.beU16, flags: Binary.u8, size: Binary.leU32, at: Binary.beF64 })),
  bytes.subarray(0, 15 * n),
  n
)
grammar(
  "bits header",
  () => each(Bits.bits(Parser.seq(Bits.take(4), Bits.take(4), Bits.bool, Bits.take(15)))),
  bytes.subarray(0, 3 * n),
  n
)

// ---- token arrays -----------------------------------------------------------

interface Tok {
  readonly kind: string
}
const toks: ReadonlyArray<Tok> = Array.from({ length: 2 * n }, (_, i) => ({ kind: i % 2 === 0 ? "name" : "=" }))
const kind = (k: string) => Token.oneOf<ReadonlyArray<Tok>>((t) => t.kind === k)
grammar<ReadonlyArray<Tok>>("array tokens", () => each(Parser.seq(kind("name"), kind("="))), toks, n)

// ---- whole grammars ---------------------------------------------------------

const doc = JSON.stringify(records(100), null, 2)
grammar("grammar JSON", () => json, doc, doc.length)
const iniDoc = lines((i) => (i % 10 === 0 ? `[section${i}]\n` : `key${i} = value ${i} ; note\n`), 1000)
grammar("grammar INI", () => ini, iniDoc, iniDoc.length)
const http = encode(`GET /index.html HTTP/1.1\r\n${lines((i) => `X-Header-${i}: value ${i}\r\n`, 40)}\r\n`)
grammar("grammar HTTP", () => each(request), encode(new TextDecoder().decode(http).repeat(10)), 10 * http.length)

// ---- schemas ----------------------------------------------------------------

const Point = Schema.Tuple([Schema.Finite, Schema.Int]).pipe(ParserSchema.annotate({ separator: "," }))
const point = ParserSchema.toParser(Point)
grammar(
  "schema derived",
  () => each(Parser.terminated(point, Token.literal(";"))),
  lines((i) => `${i},${i * 2};`),
  n
)
const printPoint = ParserSchema.toPrinter(Point)
add("schema print", n, () => {
  for (let i = 0; i < n; i++) printPoint([i, i * 2])
})

// ---- runners: one small parse per run ---------------------------------------

const pair = () => Parser.separatedPair(Ascii.decUint, Token.literal(","), Ascii.decUint)
for (const backend of backends) {
  const p = Parser.named(pair(), "pair")
  if (backend !== "interpreted") Compiler[backend](p)
  const loop = (name: string, run: () => void) =>
    add(`runner ${name} / ${backend}`, n, () => {
      for (let i = 0; i < n; i++) run()
    })
  loop("parse", () => Parser.parse(p, "12,34"))
  loop("parsePartial", () => Parser.parsePartial(p, "12,34 "))
  loop("parse, failing", () => Parser.parse(p, "12;34"))
  loop("parse, failing, message", () => {
    const r = Parser.parse(p, "12;34")
    return Result.isFailure(r) ? r.failure.message : ""
  })
  const state = new Input.State("12,34")
  loop("run on one state", () => Parser.run(p, state.reset(0)))
}
add("runner parseEffect", n, () => {
  const p = pair()
  for (let i = 0; i < n; i++) Effect.runSync(Parser.parseEffect(p, "12,34"))
})

// ---- building and compiling a grammar ---------------------------------------

const build = () => {
  const word = Parser.terminated(Token.takeWhile(alnum, { min: 1 }), Ascii.space0)
  const value = Parser.alt(
    Ascii.decUint,
    word,
    Parser.delimited(Token.literal("("), Parser.repeat(word), Token.literal(")"))
  )
  return Parser.repeat(
    Parser.struct({ key: word, eq: Token.literal("= "), value: Parser.terminated(value, Token.literal("\n")) })
  )
}
for (const backend of backends) {
  add(`build and first parse / ${backend}`, 10, () => {
    for (let i = 0; i < 10; i++) {
      const p = build()
      if (backend !== "interpreted") Compiler[backend](p)
      Parser.parseSync(p, "a = 1\n")
    }
  })
}

// ---- streams ----------------------------------------------------------------

const rowText = lines((i) => `${i},name ${i},${i * 3}\n`, 1000)
const chunksOf = (s: string, size: number): Array<string> => {
  const out: Array<string> = []
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size))
  return out
}
const row = () => Parser.terminated(Parser.separated(Token.takeTill(",\n"), Token.literal(",")), Token.literal("\n"))
for (const backend of ["interpreted", "jit"] as const) {
  const rows = row()
  const all = Parser.named(json, "json")
  if (backend === "jit") {
    Compiler.jit(rows)
    Compiler.jit(all)
  }
  for (const size of [64, 4096]) {
    const rowChunks = chunksOf(rowText, size)
    add(`stream parseMany, ${size} / ${backend}`, 1000, () =>
      Effect.runSync(Stream.fromIterable(rowChunks).pipe(ParserStream.parseMany(rows), Stream.runCount))
    )
    const docChunks = chunksOf(doc, size)
    add(`stream parseAll, ${size} / ${backend}`, doc.length, () =>
      Effect.runSync(Stream.fromIterable(docChunks).pipe(ParserStream.parseAll(all)))
    )
  }
}

// ---- syntax trees -----------------------------------------------------------

const tree = Syntax.parse(syntaxJson, doc)
const middle = doc.indexOf('"item 50"') + 6
add("syntax parse", doc.length, () => Syntax.parse(syntaxJson, doc))
add("syntax replace", 1, () => Syntax.replace(tree, middle, middle + 1, "X"))
add("syntax descendants", 1, () => {
  let count = 0
  for (const _ of Syntax.replace(tree, middle, middle + 1, "X").root.descendants()) count++
  return count
})

// ---- measuring --------------------------------------------------------------

const args = process.argv.slice(2)
const option = (name: string): Option.Option<string> =>
  Option.map(
    Arr.findFirst(args, (arg) => arg.startsWith(`--${name}=`)),
    (arg) => arg.slice(name.length + 3)
  )
const filter = args.find((arg) => !arg.startsWith("--")) ?? ""
const rounds = Number(Option.getOrElse(option("rounds"), () => "60"))
const picked = cases.filter((c) => c.name.includes(filter))

interface Figures {
  /** The best time of one run, in nanoseconds per item. */
  readonly ns: number
  /** What one run allocates, in bytes per item. */
  readonly bytes: number
}

const best = new Map<Case, number>(picked.map((c) => [c, Infinity]))
const grown = new Map<Case, Array<number>>(picked.map((c) => [c, []]))
const heapUsed = (): number => process.memoryUsage().heapUsed
/** What reading the heap's size twice allocates. */
const overhead = Math.min(...Array.from({ length: 50 }, () => -(heapUsed() - heapUsed())))
for (let round = 0; round < rounds; round++) {
  for (const c of picked) {
    // The first run of a round warms the case's code and caches up again, after the other cases
    c.run()
    const start = performance.now()
    c.run()
    best.set(c, Math.min(best.get(c) ?? Infinity, performance.now() - start))
    // The later rounds, once optimized: earlier ones also allocate feedback and code
    if (round < rounds / 2) continue
    const before = heapUsed()
    c.run()
    grown.get(c)?.push(heapUsed() - before - overhead)
  }
}

/** A collection during a run makes the heap grow by less, or shrink: the median of the runs with none. */
const median = (deltas: ReadonlyArray<number>): number => {
  const sorted = Arr.sort(
    deltas.filter((d) => d >= 0),
    Order.Number
  )
  return sorted[Math.floor(sorted.length / 2)] ?? NaN
}

const figures: Record<string, Figures> = Object.fromEntries(
  picked.map((c) => [
    c.name,
    { ns: ((best.get(c) ?? NaN) * 1e6) / c.items, bytes: median(grown.get(c) ?? []) / c.items }
  ])
)
// Read before writing, so that one file can be both
const saved = Option.match(option("compare"), {
  onNone: (): Record<string, Figures> => ({}),
  // SAFETY: a file this program saved
  onSome: (path) => JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, Figures>
})
Option.map(option("save"), (path) => fs.writeFileSync(path, JSON.stringify(figures, null, 2)))

const column = (now: number, then: Option.Option<number>): string =>
  Option.match(then, {
    onNone: () => now.toFixed(1).padStart(10),
    onSome: (before) =>
      `${before.toFixed(1).padStart(10)} -> ${now.toFixed(1).padStart(8)} ${`${((now / before - 1) * 100).toFixed(0)}%`.padStart(5)}`
  })
const heading = Option.isNone(option("compare")) ? 10 : 28
console.log(`${"case".padEnd(50)} ${"ns/item".padStart(heading)} ${"bytes/item".padStart(heading)}`)
for (const [name, { bytes, ns }] of Object.entries(figures)) {
  const before = Option.fromUndefinedOr(saved[name])
  const time = column(
    ns,
    Option.map(before, (f) => f.ns)
  )
  const size = column(
    bytes,
    Option.map(before, (f) => f.bytes)
  )
  console.log(`${name.padEnd(50)} ${time} ${size}`)
}

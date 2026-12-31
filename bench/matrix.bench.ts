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
import * as Array from "effect/Array"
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
    const parser = make()
    // `named` copies the parser, so that shared parsers are not compiled for the other backends
    const own = Parser.named(
      parser,
      Option.getOrElse(parser.name, () => name)
    )
    if (backend !== "interpreted") Compiler[backend](own)
    add(`${name} / ${backend}`, items, () => {
      const result = parseAny(own, input)
      if (Result.isFailure(result)) throw new Error(`${name}: ${result.failure.message}`)
    })
  }
}

// SAFETY: the parser and its input agree on `I`, which `Source` hides from inference
const parseAny = <I extends Input.Input>(parser: Parser.Parser<any, any, never, I>, input: I) =>
  Parser.parse(parser as Parser.Parser<any, any, never, any>, input)

/** `repeat` without its array of results, so that a token's own cost shows. */
const each = <I extends Input.Input>(parser: Parser.Parser<any, any, never, I>): Parser.Parser<number, any, never, I> =>
  Parser.fold(parser, { init: () => 0, f: (count) => count + 1 })

const total = 4000
const lines = (line: (i: number) => string, count = total): string =>
  globalThis.Array.from({ length: count }, (_, index) => line(index)).join("")
const encode = (text: string) => new TextEncoder().encode(text)

// ---- tokens -----------------------------------------------------------------

const words = lines((index) => `word${index % 100} `)
const wordsUtf8 = encode(words)
const alnum = [Token.range("a", "z"), Token.range("0", "9")]
grammar("token literal", () => each(Token.literal("ab,")), "ab,".repeat(total), total)
grammar("token caseless", () => each(Ascii.caseless("ab,")), "aB,".repeat(total), total)
grammar("token any", () => each(Token.any), "abcd".repeat(total / 4), total)
grammar("token oneOf set", () => each(Token.oneOf("abcd")), "abcd".repeat(total / 4), total)
grammar("token oneOf ranges", () => each(Token.oneOf(alnum)), "ab1d".repeat(total / 4), total)
grammar("token take", () => each(Token.take(4)), "abcd".repeat(total), total)
grammar(
  "token takeWhile ranges",
  () => each(Parser.terminated(Token.takeWhile(alnum, { min: 1 }), Token.literal(" "))),
  words,
  total
)
grammar(
  "token takeWhile predicate",
  () =>
    each(
      Parser.terminated(
        Token.takeWhile((character: string) => character !== " "),
        Token.literal(" ")
      )
    ),
  words,
  total
)
grammar("token takeTill", () => each(Parser.terminated(Token.takeTill(" \n"), Token.literal(" "))), words, total)
grammar("token takeUntil", () => each(Parser.terminated(Token.takeUntil(" "), Token.literal(" "))), words, total)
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
  total
)
const paragraph = "x".repeat(2000)
grammar(
  "token long run",
  () => each(Parser.terminated(Token.takeWhile(alnum), Token.literal("\n"))),
  `${paragraph}\n`.repeat(20),
  20
)

// ---- combinators ------------------------------------------------------------

const firstParser = Token.literal("a")
const secondParser = Token.literal("b")
const letters = ["a", "b", "c", "d", "e", "f", "g", "h"].map((character) => Token.literal(character))
grammar("combinator repeat", () => Parser.repeat(firstParser), "a".repeat(total), total)
grammar("combinator separated", () => Parser.separated(firstParser, secondParser), `${"ab".repeat(total)}a`, total)
grammar("combinator repeatTill", () => Parser.repeatTill(firstParser, secondParser), `${"a".repeat(total)}b`, total)
grammar("combinator seq 2", () => each(Parser.seq(firstParser, secondParser)), "ab".repeat(total), total)
grammar(
  "combinator seq 6",
  () => each(Parser.seq(firstParser, secondParser, firstParser, secondParser, firstParser, secondParser)),
  "ababab".repeat(total),
  total
)
grammar(
  "combinator struct 3",
  () => each(Parser.struct({ x: firstParser, y: secondParser, z: firstParser })),
  "aba".repeat(total),
  total
)
grammar("combinator alt first", () => each(Parser.alt(...letters)), "a".repeat(total), total)
grammar("combinator alt last of 8", () => each(Parser.alt(...letters)), "h".repeat(total), total)
grammar(
  "combinator dispatch",
  () => each(Parser.dispatch(Token.any, { a: Parser.succeed(1), b: Parser.succeed(2) })),
  "ab".repeat(total / 2),
  total
)
grammar(
  "combinator opt, absent",
  () => each(Parser.seq(Parser.opt(secondParser), firstParser)),
  "a".repeat(total),
  total
)
grammar(
  "combinator optional, present",
  () => each(Parser.seq(Parser.optional(secondParser), firstParser)),
  "ba".repeat(total),
  total
)
grammar(
  "combinator peek and not",
  () => each(Parser.seq(Parser.peek(firstParser), Parser.not(secondParser), firstParser)),
  "a".repeat(total),
  total
)
grammar(
  "combinator labels",
  () =>
    each(
      Parser.preceded(secondParser, firstParser.pipe(Parser.expected("an a"), Parser.context("letter"), Parser.cut))
    ),
  "ba".repeat(total),
  total
)
grammar(
  "combinator map and filter",
  () =>
    each(
      firstParser.pipe(
        Parser.map((text) => text.length),
        Parser.filter((xValue) => xValue > 0)
      )
    ),
  "a".repeat(total),
  total
)
grammar("combinator withSpan", () => each(Parser.withSpan(firstParser)), "a".repeat(total), total)
grammar("combinator taken", () => each(Parser.taken(Parser.seq(firstParser, secondParser))), "ab".repeat(total), total)
grammar(
  "combinator flatMap",
  () => {
    const next = { a: secondParser, b: firstParser }
    return each(Parser.flatMap(Token.oneOf("ab"), (character) => (character === "a" ? next.a : next.b)))
  },
  "abba".repeat(total / 2),
  total
)
grammar(
  "combinator gen",
  () =>
    each(
      Parser.gen(function* () {
        const firstText = yield* firstParser
        const secondText = yield* secondParser

        return firstText + secondText
      })
    ),
  "ab".repeat(total),
  total
)
grammar(
  "combinator permutation",
  () => each(Parser.permutation(firstParser, secondParser, Token.literal("c"))),
  "cab".repeat(total),
  total
)

// ---- lexemes and layout -----------------------------------------------------

// The same tokens with `Lexer` and written by hand: `Lexer` must cost no more
const statements = lines((index) => `name${index % 10} = value ; // ${index}\n`)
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
  total
)
grammar(
  "lexer lexeme and symbol, by hand",
  () => {
    const comment = Parser.preceded(Token.literal("//"), Token.takeTill("\n"))
    const sc = Parser.quiet(Parser.asVoid(Parser.repeat(Parser.alt(Ascii.multispace1, comment))))
    return lexemes(
      (parser) => Parser.terminated(parser, sc),
      (text) => Parser.terminated(Token.literal(text), sc)
    )
  },
  statements,
  total
)
const itemName = Token.takeWhile(alnum, { min: 1 })
grammar(
  "lexer indentBlock",
  () => each(Lexer.indentBlock(Ascii.multispace0, itemName, itemName)),
  "header\n  one\n  two\n  three\n".repeat(total / 4),
  total
)

// ---- numbers, escapes, expressions ------------------------------------------

grammar(
  "number decUint",
  () => each(Parser.terminated(Ascii.decUint, Token.literal(","))),
  lines((index) => `${index * 7},`),
  total
)
grammar(
  "number decInt",
  () => each(Parser.terminated(Ascii.decInt, Token.literal(","))),
  lines((index) => `-${index * 7},`),
  total
)
grammar(
  "number hexUint",
  () => each(Parser.terminated(Ascii.hexUint, Token.literal(","))),
  lines((index) => `${(index * 7).toString(16)},`),
  total
)
grammar(
  "number float",
  () => each(Parser.terminated(Ascii.float, Token.literal(","))),
  lines((index) => `${index * 1.25}e1,`),
  total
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
  lines((index) => `"some text ${index % 100}"`),
  total
)
grammar(
  "escaped, some",
  quoted,
  lines((index) => `"some\\ntext \\"${index % 100}\\""`),
  total
)
grammar(
  "line tillLineEnding",
  () => each(Parser.terminated(Ascii.tillLineEnding, Ascii.lineEnding)),
  lines((index) => `a line ${index}\n`),
  total
)
grammar(
  "expression separatedFoldl1",
  () => evaluate,
  `1${lines((index) => ` + ${index % 9} * (2 - ${index % 7})`, total / 4)}`,
  total / 4
)
grammar(
  "expression Pratt",
  () => ast,
  `1${lines((index) => ` + ${index % 9} * (2 - ${index % 7})`, total / 4)}`,
  total / 4
)
grammar(
  "expression Pratt postfix",
  () =>
    Expression.make({
      operand: Ascii.decUint,
      operators: [
        Expression.postfix(Token.literal("!"), 4, (xValue: number) => xValue + 1),
        Expression.infixRight(Token.literal("^"), 3, (xValue: number, _, yValue: number) => (xValue + yValue) % 97)
      ]
    }),
  `1${lines((index) => `^${index % 9}!`, total / 4)}`,
  total / 4
)

// ---- text -------------------------------------------------------------------

const prose = lines((index) => (index % 3 === 0 ? "élan " : index % 3 === 1 ? "word " : "項目 "))
const textGrammar =
  <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
  () =>
    each(Parser.terminated(textParsers.takeWhile(Text.isAlphabetic, { min: 1 }), textParsers.literal(" ")))
grammar("text words, string", textGrammar(Text.string), prose, total)
grammar("text words, utf8", textGrammar(Text.utf8), encode(prose), total)
grammar("text words, utf16le", textGrammar(Text.utf16le), Encoding.utf16le.encode(prose), total)
grammar("text ASCII words, utf8", textGrammar(Text.utf8), encode(words.replaceAll(/\d+/g, "")), total)
grammar("text any, utf8", () => each(Text.utf8.any), encode("aé項b".repeat(total / 4)), total)
grammar(
  "text float, utf8",
  () => each(Parser.terminated(Text.utf8.float, Text.utf8.literal(","))),
  encode(lines((index) => `${index * 1.25},`)),
  total
)

// ---- binary and bits --------------------------------------------------------

const bytes = Uint8Array.from({ length: 16 * total }, (_, index) => (index * 31) & 0x7f)
grammar("binary u8", () => each(Binary.u8), bytes.subarray(0, total), total)
grammar("binary beU32", () => each(Binary.beU32), bytes.subarray(0, 4 * total), total)
grammar("binary leF64", () => each(Binary.leF64), bytes.subarray(0, 8 * total), total)
grammar("binary beU64", () => each(Binary.beU64), bytes.subarray(0, 8 * total), total)
grammar(
  "binary lengthTake",
  () => each(Binary.lengthTake(Binary.u8)),
  new Uint8Array(5 * total).map((_, index) => (index % 5 === 0 ? 4 : index & 0xff)),
  total
)
grammar(
  "binary record",
  () => each(Parser.struct({ id: Binary.beU16, flags: Binary.u8, size: Binary.leU32, at: Binary.beF64 })),
  bytes.subarray(0, 15 * total),
  total
)
grammar(
  "bits header",
  () => each(Bits.bits(Parser.seq(Bits.take(4), Bits.take(4), Bits.bool, Bits.take(15)))),
  bytes.subarray(0, 3 * total),
  total
)

// ---- token arrays -----------------------------------------------------------

interface Tok {
  readonly kind: string
}
const toks: ReadonlyArray<Tok> = globalThis.Array.from({ length: 2 * total }, (_, index) => ({
  kind: index % 2 === 0 ? "name" : "="
}))
const kind = (key: string) => Token.oneOf<ReadonlyArray<Tok>>((tok) => tok.kind === key)
grammar<ReadonlyArray<Tok>>("array tokens", () => each(Parser.seq(kind("name"), kind("="))), toks, total)

// ---- whole grammars ---------------------------------------------------------

const doc = JSON.stringify(records(100), null, 2)
grammar("grammar JSON", () => json, doc, doc.length)
const iniDoc = lines(
  (index) => (index % 10 === 0 ? `[section${index}]\n` : `key${index} = value ${index} ; note\n`),
  1000
)
grammar("grammar INI", () => ini, iniDoc, iniDoc.length)
const http = encode(`GET /index.html HTTP/1.1\r\n${lines((index) => `X-Header-${index}: value ${index}\r\n`, 40)}\r\n`)
grammar("grammar HTTP", () => each(request), encode(new TextDecoder().decode(http).repeat(10)), 10 * http.length)

// ---- schemas ----------------------------------------------------------------

const Point = Schema.Tuple([Schema.Finite, Schema.Int]).pipe(ParserSchema.annotate({ separator: "," }))
const point = ParserSchema.toParser(Point)
grammar(
  "schema derived",
  () => each(Parser.terminated(point, Token.literal(";"))),
  lines((index) => `${index},${index * 2};`),
  total
)
const printPoint = ParserSchema.toPrinter(Point)
add("schema print", total, () => {
  for (let index = 0; index < total; index++) printPoint([index, index * 2])
})

// ---- runners: one small parse per run ---------------------------------------

const pair = () => Parser.separatedPair(Ascii.decUint, Token.literal(","), Ascii.decUint)
for (const backend of backends) {
  const parser = Parser.named(pair(), "pair")
  if (backend !== "interpreted") Compiler[backend](parser)
  const loop = (name: string, run: () => void) =>
    add(`runner ${name} / ${backend}`, total, () => {
      for (let index = 0; index < total; index++) run()
    })
  loop("parse", () => Parser.parse(parser, "12,34"))
  loop("parsePartial", () => Parser.parsePartial(parser, "12,34 "))
  loop("parse, failing", () => Parser.parse(parser, "12;34"))
  loop("parse, failing, message", () => {
    const result = Parser.parse(parser, "12;34")
    return Result.isFailure(result) ? result.failure.message : ""
  })
  const state = new Input.State("12,34")
  loop("run on one state", () => Parser.run(parser, state.reset(0)))
}
add("runner parseEffect", total, () => {
  const parser = pair()
  for (let index = 0; index < total; index++) Effect.runSync(Parser.parseEffect(parser, "12,34"))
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
    for (let index = 0; index < 10; index++) {
      const parser = build()
      if (backend !== "interpreted") Compiler[backend](parser)
      Parser.parseSync(parser, "a = 1\n")
    }
  })
}

// ---- streams ----------------------------------------------------------------

const rowText = lines((index) => `${index},name ${index},${index * 3}\n`, 1000)
const chunksOf = (text: string, size: number): Array<string> => {
  const out: Array<string> = []
  for (let index = 0; index < text.length; index += size) out.push(text.slice(index, index + size))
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
    Array.findFirst(args, (arg) => arg.startsWith(`--${name}=`)),
    (arg) => arg.slice(name.length + 3)
  )
const filter = args.find((arg) => !arg.startsWith("--")) ?? ""
const rounds = Number(Option.getOrElse(option("rounds"), () => "60"))
const picked = cases.filter((current) => current.name.includes(filter))

interface Figures {
  /** The best time of one run, in nanoseconds per item. */
  readonly ns: number
  /** What one run allocates, in bytes per item. */
  readonly bytes: number
}

const best = new Map<Case, number>(picked.map((current) => [current, Infinity]))
const grown = new Map<Case, Array<number>>(picked.map((current) => [current, []]))
const heapUsed = (): number => process.memoryUsage().heapUsed
/** What reading the heap's size twice allocates. */
const overhead = Math.min(...globalThis.Array.from({ length: 50 }, () => -(heapUsed() - heapUsed())))
for (let round = 0; round < rounds; round++) {
  for (const current of picked) {
    // The first run of a round warms the case's code and caches up again, after the other cases
    current.run()
    const start = performance.now()
    current.run()
    best.set(current, Math.min(best.get(current) ?? Infinity, performance.now() - start))
    // The later rounds, once optimized: earlier ones also allocate feedback and code
    if (round < rounds / 2) continue
    const before = heapUsed()
    current.run()
    grown.get(current)?.push(heapUsed() - before - overhead)
  }
}

/** A collection during a run makes the heap grow by less, or shrink: the median of the runs with none. */
const median = (deltas: ReadonlyArray<number>): number => {
  const sorted = Array.sort(
    deltas.filter((delta) => delta >= 0),
    Order.Number
  )
  return sorted[Math.floor(sorted.length / 2)] ?? NaN
}

const figures: Record<string, Figures> = Object.fromEntries(
  picked.map((current) => [
    current.name,
    { ns: ((best.get(current) ?? NaN) * 1e6) / current.items, bytes: median(grown.get(current) ?? []) / current.items }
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
    Option.map(before, (field) => field.ns)
  )
  const size = column(
    bytes,
    Option.map(before, (field) => field.bytes)
  )
  console.log(`${name.padEnd(50)} ${time} ${size}`)
}

/**
 * Differential tests: compiled parsers must give exactly the interpreter's
 * results, values and errors alike, on valid, invalid and truncated input.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Context from "effect/Context"
import * as Formatter from "effect/Formatter"
import * as Record from "effect/Record"

import * as Option from "effect/Option"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { assert, describe, expect, it, onTestFinished, vi } from "@effect/vitest"

import * as Arithmetic from "../examples/arithmetic.js"
import * as Http from "../examples/http.js"
import * as Ini from "../examples/ini.js"
import * as Json from "../examples/json.js"
import * as JsonFast from "../examples/json-fast.js"
import { jsonGrammar } from "../examples/json-text.js"
import * as Sexpr from "../examples/sexpr.js"
import {
  Ascii,
  Binary,
  Bits,
  Compiler,
  Encoding,
  Expression,
  Input,
  Nom,
  ParseError,
  Parser,
  ParserSchema,
  ParserStream,
  Text,
  Token
} from "../src/index.js"
import { State } from "../src/Input.js"
import { Fail } from "../src/Input.js"
import { FirstSets } from "../src/internal/compiler/first.js"
import * as Registry from "../src/internal/compiler/registry.js"
import { Checkpoints } from "../src/internal/resume.js"
import * as Wasm from "../src/internal/compiler/wasm.js"
import { allStrings, JsonDocument, jsonText, mutations, randomJson, rng } from "./generators.js"
import { layouts } from "./layouts.js"
import { defined, expectFailure, runOfAs } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
const backends = ["closure", "jit", "wasm"] as const
type Backend = (typeof backends)[number]

/** A text backend under test: its name, its parsers, and how to encode a string for it. */
type TextBackend = [name: string, T: Text.TextParsers<any>, encode: (s: string) => Input.Input]

// -----------------------------------------------------------------------------
// Harness
// -----------------------------------------------------------------------------

const errorFields = (entry: any) => ({
  offset: entry.offset,
  kind: entry.kind,
  mode: entry.mode,
  expected: entry.expected,
  context: entry.context,
  contextFrames: ParseError.contextFrames(entry),
  cause: entry.cause,
  description: entry.description,
  message: entry.message
})

const outcome = (result: Result.Result<unknown, any>) =>
  Result.isSuccess(result) ? { ok: true, value: result.success } : { ok: false, error: errorFields(result.failure) }

const compiledCopy: Record<Backend, WeakMap<Parser.Parser.Any, Parser.Parser.Any>> = {
  closure: new WeakMap(),
  jit: new WeakMap(),
  wasm: new WeakMap()
}
const backendOf = new WeakMap<Parser.Parser.Any, Backend>()

/** A compiled twin of `p` (with the same description), leaving `p` interpreted. */
const twin = <P extends Parser.Parser.Any>(value: P, backend: Backend): P => {
  const byParser = compiledCopy[backend]
  let parser = byParser.get(value)
  if (parser === undefined) {
    parser = Compiler[backend](
      Parser.named(
        value,
        Option.getOrElse(value.name, () => "root")
      )
    )
    byParser.set(value, parser)
    backendOf.set(parser, backend)
  }
  // SAFETY: `c` is `Compiler[backend](Parser.named(p, …))`, which has `p`'s
  // type; only the cache erases it to `Parser.Any`.
  return parser as P
}

/** Whether `text` has a character outside Latin-1, which `Text.latin1` cannot encode. */
const beyondLatin1 = (text: string): boolean =>
  globalThis.Array.from(text).some((character) => (character.codePointAt(0) ?? 0) > 0xff)

/** Runs the compiled step alone, to catch compiled failures that the fallback would hide. */
const fast = (parser: Parser.Parser.Any, input: Input.Input, context?: Context.Context<any>) => {
  const state = new State(input, { context: context ?? Context.empty() })
  const step = defined(Registry.stepFor(parser, state))
  const kind = state.inputKind
  const compiled = defined(Registry.compiled(parser, kind))
  if (compiled.error !== undefined) throw compiled.error
  if (compiled.jitError !== undefined) throw compiled.jitError
  if (compiled.wasmError !== undefined) throw compiled.wasmError
  if (backendOf.get(parser) === "jit") assert.strictEqual(compiled.backend, "jit")
  if (backendOf.get(parser) === "wasm") assert.strictEqual(compiled.backend, kind === 2 ? "jit" : "wasm")
  const stepResult = step(state)
  return stepResult === Fail ? undefined : { value: stepResult, pos: state.pos, end: state.end }
}

/**
 * One step on a fresh state, interpreted (`step`) or with a resumable
 * compiled build: the value and position, or the failure mode.
 */
const stepOutcome = (
  step: Parser.Parser.Any["step"] | undefined,
  input: Input.Input,
  partial: boolean,
  context: Context.Context<any> | undefined
) => {
  const state = new State(input, { partial, context: context ?? Context.empty() })
  if (step === undefined) return "missing"
  const stepResult = step(state)
  return stepResult === Fail ? { mode: state.mode } : { value: stepResult, pos: state.pos }
}

/** The resumable build of a registered parser (as used by streaming parses). */
const resumableStep = (parser: Parser.Parser.Any, input: Input.Input) => {
  const kind = new State(input).inputKind
  const compiled = defined(Registry.compiled(parser, kind, true))
  if (compiled.error !== undefined) throw compiled.error
  if (compiled.jitError !== undefined) throw compiled.jitError
  const step = defined(compiled.step)
  return (state: State<any>) => {
    state.resume = new Checkpoints()
    return step(state)
  }
}

/** The options the harness runs a parser with: `ParseOptions`, plus a context when the parser needs one. */
type RunOptions = Parser.ParseOptions & { readonly context?: Context.Context<any> }

/**
 * The runners over erased parsers. The harness holds every parser as
 * `Parser.Any`, whose `R` is `any`, so neither overload of the typed runners
 * (no context for `R = never`, a required one otherwise) applies.
 */
const runners = {
  parse: (parser: Parser.Parser.Any, input: Input.Input, options?: RunOptions) =>
    // SAFETY: `options` carries the context exactly when the parser needs one.
    Parser.parse(parser, input, options as Parser.ParseOptionsWithContext<any>),
  peek: (parser: Parser.Parser.Any, input: Input.Input, options?: RunOptions) =>
    // SAFETY: `options` carries the context exactly when the parser needs one.
    Parser.parsePeek(parser, input, options as Parser.ParseOptionsWithContext<any>),
  partial: (parser: Parser.Parser.Any, input: Input.Input, options?: RunOptions) =>
    // SAFETY: `options` carries the context exactly when the parser needs one.
    Parser.parsePartial(parser, input, options as Parser.ParseOptionsWithContext<any>)
}

let checked = 0

/** Checks that `p` gives the same results compiled and interpreted on `input`. */
const same = (parser: Parser.Parser.Any, input: Input.Input, context?: Context.Context<any>): void => {
  const options = context === undefined ? undefined : { context }
  const expected = outcome(runners.parse(parser, input, options))
  const expectedPeek = outcome(runners.peek(parser, input, options))
  backends.forEach((backend) => {
    const twinResult = twin(parser, backend)
    const label = `${backend} on ${Formatter.formatJson(Predicate.isString(input) ? input : globalThis.Array.from(input))}`
    expect(outcome(runners.parse(twinResult, input, options)), label).toEqual(expected)
    expect(outcome(runners.peek(twinResult, input, options)), label).toEqual(expectedPeek)
    // The compiled step on its own succeeds exactly when the interpreter does
    const fastResult = fast(twinResult, input, context)
    expect(fastResult !== undefined, `${label}: compiled success`).toBe(expectedPeek.ok)
    if (fastResult !== undefined && expected.ok) assert.strictEqual(fastResult.pos, fastResult.end, label)
    // The resumable build agrees with the interpreter on partial and on complete input
    const resumable = resumableStep(twinResult, input)
    ;[true, false].forEach((partial) => {
      expect(stepOutcome(resumable, input, partial, context), `${label}, resumable, partial: ${partial}`).toEqual(
        stepOutcome(parser.step, input, partial, context)
      )
    })
    checked++
  })
}

const jsonAlphabet = '{}[],:"\\0123456789.eE+-tfnulrsa \n\tuéx😀'

const jsonDocs = (() => {
  const random = rng(42)
  const docs = globalThis.Array.from({ length: 40 }, () => ` ${randomJson(random)} `)
  docs.push("[1,,2]", '{"a": "unterminated}', '"\\x"', '"\\ud800"', '"\\ud800\\u0041"', "1e999", "-", "nan", "inf")
  docs.push('["a\\u00"]', '{"a" 1}', "[1 2]", "{,}", "", " ", "[", '"\u0000"', "0x10", "01", ".5", "5.", "-inf")
  return docs
})()

const jsonInputs = [
  ...jsonDocs,
  ...jsonDocs.slice(0, 20).flatMap((doc, index) => mutations(doc, jsonAlphabet, 12, index)),
  // Every prefix of a document exercises end-of-input handling
  ...(() => {
    const doc = '{"a": [1, -2.5e3, true, null, "x\\n\\u00e9😀"], "b": {}}'
    return globalThis.Array.from({ length: doc.length + 1 }, (_, index) => doc.slice(0, index))
  })()
]

// -----------------------------------------------------------------------------
// Example grammars
// -----------------------------------------------------------------------------

describe("compiled examples", () => {
  it("json (Token/Ascii)", () => {
    jsonInputs.forEach((input) => same(Json.json, input))
  })

  // Generated documents, edited, shrink to a small failing input
  const jsonTextString = jsonGrammar(Text.string)
  const jsonTextUtf8 = jsonGrammar(Text.utf8)
  it.prop(
    "json (Token/Ascii) and json-text on generated documents",
    { doc: JsonDocument },
    ({ doc }) => {
      const input = jsonText(doc, jsonAlphabet)
      same(Json.json, input)
      same(jsonTextString, input)
      same(jsonTextUtf8, Encoding.utf8.encode(input))
    },
    { arbitrary: { runs: 150 } }
  )

  it.each<TextBackend>([
    ["Text.string", Text.string, (text: string) => text],
    ["Text.utf8", Text.utf8, (text: string) => Encoding.utf8.encode(text)],
    ["Text.utf16le", Text.utf16le, (text: string) => Encoding.utf16le.encode(text)],
    ["Text.utf16be", Text.utf16be, (text: string) => Encoding.utf16be.encode(text)]
  ])("json-text with %s", (_, textParsers, encode) => {
    const parser = jsonGrammar(textParsers)
    jsonInputs.forEach((input) => same(parser, encode(input)))
  })

  it.each<TextBackend>([
    ["Text.string", Text.string, (text: string) => text],
    ["Text.utf8", Text.utf8, (text: string) => Encoding.utf8.encode(text)],
    ["Text.utf16le", Text.utf16le, (text: string) => Encoding.utf16le.encode(text)]
  ])("json-fast with %s, accepting what json-text accepts", (_, textParsers, encode) => {
    const fast = JsonFast.jsonGrammar(textParsers)
    const text = jsonGrammar(textParsers)
    const inputs = [
      ...jsonInputs,
      '{"__proto__": 1, "toString": [2], "constructor": {"__proto__": null}}',
      '{"a": 1, "a": 2, "b": {"a": 3, "a": 4}}',
      '"\\ud83d\\ude00\\udc00\\u0041"',
      '"\\ud83d\\u0041"',
      '"\\ud83d"',
      '"\\ud83d\\x"'
    ]
    inputs.forEach((input) => {
      const bytes = encode(input)
      same(fast, bytes)
      const firstResult = Parser.parse(fast, bytes)
      const secondResult = Parser.parse(text, bytes)
      expect(Result.isSuccess(firstResult), input).toBe(Result.isSuccess(secondResult))
      expect(Result.getSuccess(firstResult), input).toEqual(Result.getSuccess(secondResult))
    })
  })

  it("json-text on malformed bytes", () => {
    const parser = jsonGrammar(Text.utf8)
    const random = rng(7)
    const base = Encoding.utf8.encode('["aé😀", {"k": "v"}, 12]')
    globalThis.Array.from({ length: 300 }).forEach((_, index) => {
      const bytes = base.slice()
      const at = Math.floor(random() * bytes.length)
      bytes[at] = arrayAt([0x80, 0xc0, 0xe0, 0xed, 0xf0, 0xf5, 0xff, 0x22, 0x5c], index % 9)
      same(parser, bytes.subarray(0, index % 3 === 0 ? bytes.length : at + 1))
    })
    const latin = jsonGrammar(Text.latin1)
    globalThis.Array.from({ length: 256 }).forEach((_, index) => same(latin, new Uint8Array([0x22, index, 0x22])))
  })

  it.each([
    ["Text.utf16le", Text.utf16le, Encoding.utf16le],
    ["Text.utf16be", Text.utf16be, Encoding.utf16be]
  ] as const)("UTF-16 unit reader on malformed and truncated %s", (_, textParsers, enc) => {
    const parsers = [
      jsonGrammar(textParsers),
      textParsers.any,
      Parser.repeat(textParsers.oneOf("aé😀")),
      textParsers.take(3),
      textParsers.caseless("aÉ"),
      Parser.taken(Parser.repeat(textParsers.noneOf("x"))),
      Parser.repeat(textParsers.alpha1),
      // A control character read as a unit, and one only `decode` reads
      textParsers.escaped(textParsers.takeTill("é\\"), "é", textParsers.oneOf("é\\")),
      textParsers.escaped(textParsers.takeTill("😀\\"), "😀", textParsers.oneOf("😀\\"))
    ]
    const random = rng(13)
    const base = enc.encode('["aé😀", {"k": "v\\n"}, 12]')
    globalThis.Array.from({ length: 300 }).forEach((_, index) => {
      const bytes = base.slice()
      const at = Math.floor(random() * bytes.length)
      // Lone and misordered surrogates, and units that are not the JSON syntax
      bytes[at] = arrayAt([0xd8, 0xdb, 0xdc, 0xdf, 0x00, 0x22, 0x5c], index % 7)
      // Cutting after `at` leaves an odd length about half the time: a unit cut in two
      const input = bytes.subarray(0, index % 3 === 0 ? bytes.length : at + 1)
      parsers.forEach((parser) => same(parser, input))
    })
  })

  it("a parser derived from a schema", () => {
    const { annotate } = ParserSchema
    const Entry = Schema.Struct({
      name: Schema.String,
      tags: Schema.Array(Schema.Literals(["a", "ab"])).pipe(annotate({ prefix: "[", separator: ",", suffix: "]" })),
      size: Schema.optionalKey(Schema.Int.check(Schema.isLessThan(100)))
    }).pipe(annotate({ separator: ";", whitespace: true }))
    const Doc = Schema.Union([
      Schema.Array(Entry).pipe(annotate({ separator: "|" })),
      Schema.Record(Schema.String, Schema.Int).pipe(annotate({ prefix: "{", separator: ",", keySeparator: "=" }))
    ])
    const parser = ParserSchema.toParser(Doc)
    const docs = ["x;[a,ab];3| y ; [ ] ", "{a=1,b=2,a=3}"]
    docs.flatMap((doc) => [doc, ...mutations(doc, "xy;[],ab3 |{}=1", 200, 3)]).forEach((input) => same(parser, input))
  })

  it("arithmetic", () => {
    const docs = [
      "3",
      " 12",
      " 2* 3  *2 *2 / 3",
      "12 + 6 - 4+  3",
      " 2* (  3 + 4 ) ",
      "  2*2 / ( 5 - 1) + 3",
      "-1 + 2",
      "(1 + 2",
      "1 +",
      "1 ++ 2"
    ]
    const inputs = [...docs, ...docs.flatMap((doc, index) => mutations(doc, "0123456789+-*/() x", 15, 100 + index))]
    inputs.forEach((input) => {
      same(Arithmetic.evaluate, input)
      same(Arithmetic.ast, input)
      same(Arithmetic.lex, input)
      const lexed = Parser.parse(Arithmetic.lex, input)
      if (Result.isSuccess(lexed)) same(Arithmetic.tokens, lexed.success)
    })
  })

  it("ini", () => {
    const doc = "[owner]\nname=John Doe\norganization=Acme\n\n[database]\nserver=192.0.2.62\nport=143\n"
    const inputs = [
      doc,
      ...mutations(doc, "[]=\n abc", 120, 5),
      ...globalThis.Array.from({ length: doc.length + 1 }, (_, index) => doc.slice(0, index))
    ]
    inputs.forEach((input) => same(Ini.ini, input))
  })

  it.each(layouts(60))("layout: $name", ({ grammar, inputs }) => {
    inputs.forEach((input) => same(grammar, input))
  })

  it("sexpr", () => {
    const docs = ["(+ 1 2)", "(if (= 1 1) (* 2 3) 4)", "((lambda x) 1)", "(- 10 #t)", "(+ 1", "  (* (+ 1 2) (- 5 3) ) "]
    const inputs = [
      ...docs,
      ...docs.flatMap((doc, index) => mutations(doc, "()+-*/=# 0123456789iftx", 20, 200 + index))
    ]
    inputs.forEach((input) => {
      same(Sexpr.expr, input)
      same(Sexpr.program, input)
    })
  })

  it("http", () => {
    const doc = "GET /index.html HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\n continued\r\n\r\n"
    const inputs = [
      doc,
      ...mutations(doc, "\r\n :/GETHP1.x", 150, 9),
      ...globalThis.Array.from({ length: doc.length + 1 }, (_, index) => doc.slice(0, index))
    ]
    inputs.forEach((input) => same(Http.request, new TextEncoder().encode(input)))
  })
})

// -----------------------------------------------------------------------------
// Combinators, exhaustively on short inputs
// -----------------------------------------------------------------------------

const firstParser = Token.literal("a")
const secondParser = Token.literal("b")
const ab = Token.literal("ab")
const digit = Token.oneOf(Token.range("0", "9"))

// One predicate the compiler sees through (with ranges), one it must call
const aOrAstral = Token.codePoints("a or astral", (code) => code === 0x61 || code > 0xffff, [
  [0x61, 0x61],
  [0x10000, 0x10ffff]
])
const digitOrSurrogate = Token.codePoints(
  "digit or surrogate",
  (code) => (code >= 0x30 && code <= 0x39) || (code >= 0xd800 && code <= 0xdfff)
)

const grammars: ReadonlyArray<readonly [string, Parser.Parser<any, any, never, string>]> = [
  ["alt with pruning", Parser.alt(firstParser, secondParser, ab, Parser.succeed("none"))],
  ["alt of shared prefixes", Parser.alt(ab, firstParser, Parser.seq(secondParser, firstParser))],
  [
    "alt with cut",
    Parser.alt(Parser.preceded(firstParser, Parser.cut(secondParser)), Parser.seq(firstParser, firstParser), Token.any)
  ],
  [
    "alt with backtrack",
    Parser.alt(
      Parser.backtrack(Parser.preceded(firstParser, Parser.cut(secondParser))),
      Parser.seq(firstParser, firstParser)
    )
  ],
  ["alt of optional", Parser.alt(Parser.opt(firstParser), secondParser)],
  // Nested alts whose branches tie: the ties are merged lazily
  [
    "alt of tied alts",
    Parser.alt(
      Parser.alt(firstParser, Parser.context(secondParser, "b"), ab),
      Parser.alt(digit, Parser.seq(secondParser, firstParser)),
      Parser.alt(Parser.alt(Token.literal("+"), firstParser), Token.literal(".")),
      Parser.preceded(Token.literal("e"), Parser.failMessage("no e"))
    )
  ],
  [
    "repeat of tied alts",
    Parser.seq(
      Parser.repeat(Parser.alt(Parser.alt(ab, firstParser, secondParser), digit, Parser.opt(firstParser))),
      Token.literal(".")
    )
  ],
  [
    "opt and optional",
    Parser.seq(
      Parser.opt(firstParser),
      Parser.optional(secondParser),
      Parser.orElseSucceed(ab, () => 0)
    )
  ],
  [
    "peek and not",
    Parser.seq(Parser.peek(firstParser), Parser.not(ab), Token.any, Parser.opt(Parser.not(secondParser)))
  ],
  // Branches that start with a lookahead: dispatched on what follows it
  [
    "alt of branches led by not",
    Parser.alt(
      Parser.preceded(Parser.seq(Parser.not(ab), Token.literal("a.")), secondParser),
      Parser.preceded(Parser.not(Parser.preceded(secondParser, Parser.cut(firstParser))), Token.literal("bb")),
      Parser.seq(Parser.not(digit), Parser.not(Parser.opt(firstParser)), Token.literal(".")),
      Parser.preceded(Parser.peek(secondParser), Token.any),
      Parser.seq(Parser.not(Parser.eof), Token.any)
    )
  ],
  ["repeat", Parser.repeat(Parser.alt(firstParser, secondParser))],
  [
    "repeat ranges",
    Parser.seq(
      Parser.repeat(firstParser, { min: 1, max: 2 }),
      Parser.repeat(secondParser, 2),
      Parser.repeat(Parser.alt(firstParser, secondParser), { max: 1 })
    )
  ],
  ["repeat of nothing", Parser.repeat(Parser.opt(firstParser))],
  ["fold of nothing", Parser.fold(Parser.opt(firstParser), { init: () => 0, f: (count) => count + 1 })],
  ["repeat until", Parser.repeatTill(Parser.alt(firstParser, secondParser), Token.literal("bb"), { min: 1, max: 3 })],
  [
    "fold",
    Parser.fold(Parser.alt(firstParser, secondParser), {
      init: () => "",
      f: (acc, text) => acc + text.toUpperCase(),
      range: { min: 1 }
    })
  ],
  [
    "fold while",
    Parser.seq(
      Parser.fold(Parser.alt(firstParser, secondParser), {
        init: () => "",
        f: (acc, text) => acc + text,
        while: (acc) => !acc.endsWith("b")
      }),
      Parser.fold(Parser.alt(firstParser, secondParser), {
        init: () => 0,
        f: (count) => count + 1,
        range: { min: 1, max: 3 },
        while: (count) => count < 2
      })
    )
  ],
  [
    "fold while, unused",
    Parser.taken(
      Parser.seq(
        Parser.fold(Parser.alt(firstParser, secondParser), {
          init: () => 0,
          f: (count, text) => (text === "a" ? count + 1 : count),
          while: (count) => count < 2
        }),
        Parser.opt(secondParser)
      )
    )
  ],
  ["separated", Parser.separated(Parser.alt(ab, firstParser), secondParser)],
  [
    "separated ranges",
    Parser.terminated(Parser.separated(firstParser, secondParser, { min: 2, max: 3 }), Parser.opt(secondParser))
  ],
  ["separated of nothing", Parser.separated(Parser.opt(firstParser), Parser.opt(secondParser))],
  [
    "separatedFoldl1",
    Parser.separatedFoldl1<string, never, never, string, string, never, never, string>(
      Parser.alt(firstParser, secondParser),
      Token.oneOf("+-"),
      (line, op, raw) => `(${line}${op}${raw})`
    )
  ],
  [
    "separatedFoldr1",
    Parser.separatedFoldr1<string, never, never, string, string, never, never, string>(
      Parser.alt(firstParser, secondParser),
      Token.oneOf("+-"),
      (line, op, raw) => `(${line}${op}${raw})`
    )
  ],
  [
    "taken and spans",
    Parser.seq(
      Parser.taken(Parser.repeat(firstParser)),
      Parser.span(Parser.opt(secondParser)),
      Parser.withTaken(Parser.opt(ab)),
      Parser.withSpan(Token.any)
    )
  ],
  [
    "map, filter and friends",
    Parser.alt(
      digit.pipe(
        Parser.map(Number),
        Parser.filter((count) => count % 2 === 0)
      ),
      digit.pipe(Parser.tryMap((digits) => (digits === "5" ? Result.fail("five") : Result.succeed(digits + digits)))),
      digit.pipe(Parser.filterMap((digits) => (digits === "3" ? Option.none() : Option.some(-Number(digits))))),
      digit.pipe(
        Parser.mapOrFail(
          (digits) => (digits === "1" ? Input.Fail : `${digits}!`),
          (digits) => `no ${digits}`
        )
      ),
      Parser.mapOrFail(Token.oneOf("ab+"), (character) => (character === "+" ? Input.Fail : character.toUpperCase())),
      Token.any.pipe(
        Parser.filterOrFail(
          (character) => character !== "x",
          () => "x!"
        )
      )
    )
  ],
  [
    "as, asVoid, zipWith",
    Parser.seq(
      Parser.as(firstParser, 1),
      Parser.asVoid(Parser.opt(secondParser)),
      Parser.zipWith(Parser.opt(firstParser), Parser.opt(secondParser), (firstOption, secondOption) => [
        secondOption,
        firstOption
      ])
    )
  ],
  // The allocation-free spellings of map(withSpan(p)) and map(seq(...))
  [
    "mapSpan and seqWith",
    Parser.alt(
      Parser.seqWith(
        [digit, Parser.mapSpan(Parser.repeat(firstParser), (xs, start, end) => [xs.length, start, end]), secondParser],
        (firstText, yValue, secondText) => [secondText, yValue, firstText]
      ),
      Parser.seqWith([Parser.opt(secondParser), Parser.opt(firstParser)], (firstOption, secondOption) => [
        secondOption,
        firstOption
      ]),
      Parser.seqWith([secondParser], (text) => text + text),
      Parser.seqWith([digit, digit, digit, firstParser], (...xs) => xs.join("")),
      Parser.mapSpan(Token.oneOf("+e"), (text, start, end) => `${text}${start}${end}`)
    )
  ],
  ["struct", Parser.struct({ x: Parser.opt(firstParser), y: Parser.repeat(secondParser, { max: 2 }), z: Token.rest })],
  [
    "delimited and pairs",
    Parser.alt(
      Parser.delimited(firstParser, Parser.repeat(digit), secondParser),
      Parser.separatedPair(digit, Token.oneOf(":="), digit)
    )
  ],
  [
    "dispatch",
    Parser.dispatch(
      Token.any,
      { a: Parser.succeed(1), b: Parser.repeat(digit, { min: 1 }), "😀": Parser.succeed("smile") },
      Parser.preceded(Parser.not(Parser.eof), Token.any)
    )
  ],
  [
    "dispatch on peek",
    Parser.dispatch(Parser.peek(Token.any), { a: ab, b: Parser.taken(Parser.repeat(secondParser)) })
  ],
  [
    "dispatch with a function",
    Parser.dispatch(digit, (digits) => (digits === "0" ? undefined : Token.take(Number(digits))))
  ],
  [
    // The selector is not a single token, so the cases are chosen by key, then run inline
    "dispatch on a slice",
    Parser.dispatch(
      Parser.taken(Parser.repeat(Token.oneOf("ab"), { min: 1, max: 2 })),
      { a: Parser.repeat(digit, { min: 1 }), ab: Parser.succeed("ab"), ba: Parser.cut(Token.literal(":")) },
      Parser.preceded(Parser.not(Parser.eof), Token.any)
    )
  ],
  [
    "dispatch on peek, nested",
    Parser.dispatch(
      Parser.peek(Token.any),
      {
        a: Parser.dispatch(
          Parser.peek(Parser.preceded(firstParser, Token.any)),
          { b: ab, "1": Parser.seq(firstParser, digit) },
          firstParser
        )
      },
      Parser.taken(Parser.repeat(secondParser))
    )
  ],
  ["flatMap", digit.pipe(Parser.flatMap((digits) => Token.take(Number(digits))))],
  [
    "eof, location, rest",
    Parser.seq(
      Parser.location,
      Parser.opt(firstParser),
      Parser.location,
      Token.restLen,
      Parser.alt(Parser.eof, Parser.asVoid(Token.rest))
    )
  ],
  [
    "cut and context",
    Parser.preceded(firstParser, Parser.cut(Parser.context(Parser.expected(digit, "a digit"), "number")))
  ],
  [
    "context around a swallowed failure",
    (() => {
      const inner = Parser.preceded(
        firstParser,
        Parser.seq(Parser.opt(Parser.preceded(secondParser, digit)), Token.literal("e"))
      )
      const outer = Parser.seq(firstParser, inner.pipe(Parser.context("inner")), secondParser).pipe(
        Parser.context("outer")
      )
      return Parser.preceded(Parser.opt(outer), Parser.alt(Parser.context(ab, "ab"), Token.literal("+")))
    })()
  ],
  // Repetitions of a character set whose values are unused scan as runs
  [
    "repeat(oneOf) as a run",
    (() => {
      const chars = Parser.alt(Token.oneOf("ab😀"), Parser.seq(Token.literal("\\"), Token.any))
      const tail = Parser.repeat(
        Parser.alt(Parser.repeat(chars, { min: 1 }), Parser.seq(Token.takeWhile(".", { min: 1 }), Parser.peek(chars)))
      )
      return Parser.seq(
        Parser.taken(tail),
        Parser.asVoid(Parser.repeat(Token.oneOf("0+"), { min: 1, max: 2 })),
        Parser.taken(Parser.repeat(Token.noneOf("e"), { min: 2 })),
        Parser.peek(Parser.asVoid(Parser.repeat(chars)))
      )
    })()
  ],
  // A hand-written fast path in front of a grammar: runs of "a" before a "b"
  [
    "withFastPath",
    Parser.separated(
      Parser.withFastPath(Parser.terminated(Token.takeWhile("a", { min: 1 }), secondParser), runOfAs),
      Token.literal("+")
    )
  ],
  // A check that fails at an offset it chooses
  [
    "failAt",
    Parser.alt(
      Parser.seq(Parser.taken(Parser.repeat(digit)), Parser.location, Parser.alt(firstParser, secondParser)).pipe(
        Parser.flatMap(([name, at, text]) =>
          name.length % 2 === 0 ? Parser.succeed(text) : Parser.failAt(at - 1, name)
        )
      ),
      Parser.seq(digit, secondParser)
    )
  ],
  // Skippers whose hints and furthest failures are dropped
  [
    "quiet",
    Parser.separated(
      Parser.preceded(
        Parser.quiet(Parser.repeat(Parser.alt(firstParser, Parser.seq(secondParser, Parser.cut(firstParser))))),
        Parser.alt(digit, ab)
      ),
      Parser.quiet(Parser.opt(Token.literal("+")))
    )
  ],
  [
    "errors only",
    Parser.alt(
      Parser.mapError(Parser.fail("e"), (entry) => entry + "!"),
      Parser.orFail(ab, () => "no ab"),
      Parser.failMessage("m")
    )
  ],
  ["todo and reject", Parser.alt(Parser.preceded(secondParser, Parser.todo), Parser.reject, firstParser)],
  ["complete", Parser.complete(Parser.repeat(firstParser))],
  [
    "recovery outside parseRecoverable",
    Parser.seq(Parser.resumeAfter(firstParser, secondParser), Parser.retryAfter(Parser.opt(secondParser), firstParser))
  ],
  ["trace", Parser.trace(Parser.repeat(Parser.alt(firstParser, secondParser)), "t")],
  [
    "suspend",
    (() => {
      const nested: Parser.Parser<unknown> = Parser.alt(
        Parser.delimited(firstParser, Parser.repeat(Parser.suspend(() => nested)), secondParser),
        digit
      )
      return nested
    })()
  ],
  ["orElse", Parser.orElse(ab, () => Parser.repeat(firstParser, { min: 1 }))],
  [
    "make and gen",
    Parser.seq(
      Parser.make((state) => (state.pos < state.end ? state.input[state.pos++] : state.backtrack("Token"))),
      Parser.gen(function* () {
        const option = yield* Parser.opt(firstParser)

        return Option.isSome(option) ? yield* secondParser : "-"
      })
    )
  ],
  ["permutation", Parser.permutation(firstParser, secondParser, digit)],
  [
    "a combinator counting separated items",
    Parser.combinator([Parser.alt(ab, digit), Token.literal("+")], ([item, sep]) => {
      const more = (state: State<string>, count: number): number | Fail => {
        const start = state.pos
        if (sep(state) === Fail || item(state) === Fail) {
          if (state.mode !== "Backtrack") return Fail
          state.rewind(start)
          return count
        }
        return more(state, count + 1)
      }
      return (state) => (item(state) === Fail ? Fail : more(state, 1))
    })
  ],
  // Permutation and expression rounds whose attempts tie: merged lazily
  [
    "permutation of tied alts",
    Parser.seq(
      Parser.permutation(
        Parser.alt(ab, Parser.context(secondParser, "b")),
        Parser.alt(firstParser, digit),
        Token.literal(".")
      ),
      Parser.opt(Parser.permutation(Parser.alt(Parser.alt(firstParser, secondParser), digit), Token.literal("+")))
    )
  ],
  [
    "expression with tied operators",
    Expression.make({
      operand: Parser.alt(digit, Parser.context(Parser.seq(firstParser, secondParser), "ab")),
      operators: [
        Expression.prefix(Parser.alt(Token.literal("-"), Token.literal("~")), 3, (_, item) => `-${item}`),
        Expression.postfix(Token.literal("!"), 4, (item) => `${item}!`),
        Expression.postfix(Parser.alt(Token.literal("?"), Token.literal(".")), 4, (item) => `${item}?`),
        Expression.infixLeft(
          Parser.alt(Token.literal("+"), Token.literal("-")),
          1,
          (left, _, result) => `(${left}+${result})`
        ),
        Expression.infixRight(Token.literal("^"), 2, (left, _, result) => `(${left}^${result})`)
      ]
    })
  ],
  ["mapParser", Token.take(2).pipe(Parser.mapParser(Parser.repeat(firstParser)))],
  [
    "expression",
    Expression.make({
      operand: digit,
      operators: [
        Expression.prefix(Token.literal("-"), 3, (_, item) => `-${item}`),
        Expression.infixLeft(Token.literal("+"), 1, (left, _, result) => `(${left}+${result})`)
      ]
    })
  ],
  [
    "Token tokens",
    Parser.seq(
      Token.oneOf(["a", Token.range("0", "2"), (character: string) => character === "😀"]),
      Token.noneOf("ab"),
      Parser.opt(Token.take(2))
    )
  ],
  [
    "Token slices",
    Parser.seq(
      Token.takeWhile("ab", { min: 1, max: 2 }),
      Token.takeTill("0", { max: 3 }),
      Parser.opt(Token.takeUntil("0", { min: 1 }))
    )
  ],
  ["takeTill with surrogates", Parser.seq(Token.takeTill("0", { min: 2, max: 3 }), Token.rest)],
  ["takeWhile with a string predicate", Token.takeWhile((character: string) => character !== "b" && character < "😀")],
  [
    "Token.codePoints with ranges",
    Parser.seq(
      Token.takeWhile([aOrAstral, "+"], { max: 3 }),
      Parser.opt(Token.oneOf(digitOrSurrogate)),
      Parser.opt(Token.noneOf([aOrAstral, "b"]))
    )
  ],
  [
    "Token.codePoints without ranges",
    Parser.seq(Token.takeTill(digitOrSurrogate, { max: 2 }), Parser.opt(Token.oneOf([digitOrSurrogate, aOrAstral])))
  ],
  ["takeUntil", Parser.seq(Token.takeUntil("ab"), Token.rest)],
  [
    "literal edge cases",
    Parser.seq(Token.literal(""), Parser.opt(Token.literal("a😀")), Parser.opt(Ascii.caseless("Ab")))
  ],
  [
    "fromEntries of separated pairs",
    Parser.fromEntries(
      Parser.separated(
        Parser.separatedPair(Token.oneOf("ab"), Token.literal("+"), Parser.opt(digit)),
        Token.literal("\\")
      )
    )
  ],
  [
    "fromEntries of a ranged repeat",
    Parser.fromEntries(
      Parser.repeat(Parser.seq(Token.oneOf("ab01"), Parser.opt(Token.literal("e"))), { min: 1, max: 3 })
    )
  ],
  [
    "fromEntries through preceded and cut",
    Parser.preceded(
      firstParser,
      Parser.cut(
        Parser.terminated(
          Parser.separated(Parser.seq(digit, Token.oneOf("ab")), Token.literal("+"), { max: 2 }),
          secondParser
        )
      )
    ).pipe(Parser.fromEntries, Parser.context("entries"))
  ],
  // Keys need not be property keys: they are converted, as Object.fromEntries does
  [
    "fromEntries of nothing",
    Parser.fromEntries(
      // SAFETY: a deliberate type lie: the keys are `Option`s, not property
      // keys; `fromEntries` converts them as `Object.fromEntries` does.
      Parser.repeat(Parser.seq(Parser.opt(firstParser), Parser.opt(secondParser))) as Parser.Parser<
        Array<[any, unknown]>
      >
    )
  ],
  [
    "fromEntries of separated nothing",
    Parser.fromEntries(
      // SAFETY: a deliberate type lie: the keys are `Option`s, not property
      // keys; `fromEntries` converts them as `Object.fromEntries` does.
      Parser.separated(
        Parser.seq(Parser.opt(firstParser), Parser.opt(digit)),
        Parser.opt(secondParser)
      ) as Parser.Parser<Array<[any, unknown]>>
    )
  ],
  [
    "map(Object.fromEntries)",
    Parser.map(
      Parser.separated(
        Parser.separatedPair(digit, Parser.opt(Token.literal(".")), Token.oneOf("ab")),
        Token.literal("+")
      ),
      Object.fromEntries
    )
  ],
  ["Ascii numbers", Parser.separated(Parser.alt(Ascii.float, Ascii.hexUint), Token.literal(","))],
  ["Ascii integers", Parser.seq(Ascii.decInt, Parser.opt(Parser.preceded(Token.literal(":"), Ascii.decUint)))],
  [
    "Ascii classes",
    Parser.seq(Ascii.alpha0, Ascii.digit0, Ascii.space0, Parser.opt(Ascii.alphanumeric1), Parser.opt(Ascii.lineEnding))
  ],
  [
    "Ascii escapes",
    Parser.seq(
      Ascii.escaped(
        Token.takeTill('\\"'),
        "\\",
        Parser.alt(Token.literal("n").pipe(Parser.as("\n")), Token.literal("\\"))
      ),
      Parser.opt(Ascii.takeEscaped(Ascii.alpha1, "\\", Token.oneOf("an")))
    )
  ],
  ["tillLineEnding", Parser.terminated(Ascii.tillLineEnding, Parser.opt(Ascii.lineEnding))],
  ["take", Parser.seq(Token.take(2), Parser.opt(Token.take(0)), Parser.opt(Token.take(1)))],
  ["repeat until, unbounded", Parser.repeatTill(Parser.alt(firstParser, digit), Token.literal("b"))],
  ["repeat until, of nothing", Parser.repeatTill(Parser.opt(firstParser), Token.literal("b"), { max: 3 })],
  [
    "repeat until a cut",
    Parser.repeatTill(Parser.alt(firstParser, digit), Parser.seq(Token.literal("b"), Parser.cut(digit)))
  ],
  [
    "separatedFoldl1 with a cut and a separator that matches nothing",
    Parser.alt(
      Parser.separatedFoldl1(
        digit,
        Parser.seq(Token.literal("+"), Parser.cut(Parser.peek(digit))),
        (firstText, _, secondText) => firstText + secondText
      ),
      Parser.separatedFoldl1(Parser.opt(firstParser), Parser.opt(secondParser), (firstOption, _, secondOption) =>
        Option.orElse(firstOption, () => secondOption)
      )
    )
  ],
  // The steps run with the input's end moved, which compiled rules don't see
  [
    "a combinator that narrows the input",
    Parser.combinator([Parser.repeat(Parser.alt(firstParser, secondParser)), Token.any], ([items, last]) => (state) => {
      const end = state.end
      state.end = Math.min(end, state.pos + 2)
      const taken = items(state)
      state.end = end
      if (taken === Fail) return Fail
      const rest = last(state)
      return rest === Fail ? Fail : [taken, rest]
    })
  ]
]

const alphabet = ["a", "b", "0", "1", "+", "\\", '"', "😀", "\ud800", "\n", "e", "."]

describe("compiled combinators", () => {
  // Every input up to 3 characters, and a sample of longer ones
  const inputs = (() => {
    const random = rng(1)
    const longer = globalThis.Array.from({ length: 1500 }, () =>
      globalThis.Array.from(
        { length: 4 + Math.floor(random() * 3) },
        () => alphabet[Math.floor(random() * alphabet.length)]
      ).join("")
    )
    return [...allStrings(alphabet, 3), ...longer]
  })()

  it.each(grammars)("%s", (_, parser) => {
    inputs.forEach((input) => same(parser, input))
  })

  it("tillLineEnding, with carriage returns", () => {
    const line = Parser.seq(Ascii.tillLineEnding, Parser.opt(Ascii.lineEnding), Token.rest)
    const bytes = Parser.seq(Ascii.bytes.tillLineEnding, Parser.repeat(Binary.u8))
    allStrings(["a", "\r", "\n", "é"], 4).forEach((input) => {
      same(line, input)
      same(bytes, new TextEncoder().encode(input))
    })
  })

  // In void position (output unused) parsers compile differently
  it.each(grammars)("%s, output unused", (_, parser) => {
    const unused = Parser.seq(Parser.taken(parser), Parser.asVoid(Parser.opt(parser)))
    allStrings(alphabet, 3).forEach((input) => same(unused, input))
  })

  const textGrammars = (textParsers: Text.TextParsers<any>, text = "😀") => [
    Parser.seq(
      textParsers.any,
      Parser.opt(textParsers.oneOf(`a${text}`)),
      Parser.opt(textParsers.noneOf(["b", Token.range("0", "9")]))
    ),
    Parser.seq(
      textParsers.alpha0,
      textParsers.digit0,
      Parser.opt(textParsers.takeWhile("ab+", { min: 1, max: 2 })),
      Parser.opt(textParsers.take(2))
    ),
    Parser.seq(textParsers.caseless("aé"), Parser.opt(textParsers.literal(`${text}b`)), textParsers.rest),
    Parser.seq(textParsers.takeTill('\\"', { max: 3 }), Parser.opt(textParsers.takeUntil("0"))),
    Parser.seq(
      textParsers.taken(Parser.repeat(Parser.alt(textParsers.literal("a"), textParsers.any))),
      Parser.opt(textParsers.identifier)
    ),
    Parser.seq(
      Parser.opt(textParsers.decInt),
      Parser.opt(textParsers.float),
      Parser.opt(textParsers.hexUint),
      textParsers.multispace0
    ),
    Parser.seq(
      textParsers.escaped(
        textParsers.takeTill('\\"'),
        "\\",
        Parser.alt(textParsers.literal("n").pipe(Parser.as("\n")), textParsers.literal("\\"))
      ),
      Parser.opt(textParsers.takeEscaped(textParsers.alpha1, "\\", textParsers.oneOf("an")))
    ),
    Parser.dispatch(
      textParsers.any,
      { a: Parser.succeed(1), é: textParsers.alpha1, [text]: Parser.succeed(3) },
      textParsers.any
    ),
    Parser.seq(textParsers.bom, Parser.alt(textParsers.tillLineEnding, textParsers.lineEnding)),
    Parser.seq(
      textParsers.takeWhile([aOrAstral, "+"], { max: 2 }),
      Parser.opt(textParsers.oneOf(digitOrSurrogate)),
      Parser.opt(textParsers.noneOf([digitOrSurrogate, "b"]))
    )
  ]
  const textAlphabet = ["a", "b", "0", "é", "😀", "\\", '"', "+", "\n", "\r", "\ufeff", "Ä"]

  it.each<[name: string, T: Text.TextParsers<any>]>([
    ["Text.string", Text.string],
    ["Text.utf8", Text.utf8],
    ["Text.utf16le", Text.utf16le],
    ["Text.latin1", Text.latin1]
  ])(
    "%s parsers",
    (name, textParsers) => {
      const inputs = allStrings(textAlphabet, 3)
      textGrammars(textParsers, name === "Text.latin1" ? "þ" : "😀").forEach((textGrammar) => {
        inputs.forEach((input) => {
          if (name === "Text.latin1" && beyondLatin1(input)) return
          same(textGrammar, textParsers.encoding.encode(input))
        })
        if (name !== "Text.string") {
          const random = rng(3)
          globalThis.Array.from({ length: 200 }).forEach(() => {
            same(
              textGrammar,
              Uint8Array.from({ length: Math.floor(random() * 6) }, () =>
                arrayAt([0x61, 0x30, 0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80, 0xff, 0x00, 0x5c], Math.floor(random() * 11))
              )
            )
          })
        }
      })
    },
    // Every grammar on every short input, with three backends: about 5 s
    30_000
  )

  it("byte inputs", () => {
    const bytes = Token.literal(new Uint8Array([1, 2]))
    const parser = Parser.seq(
      Parser.opt(bytes),
      // SAFETY: a string literal also matches byte input, as its UTF-8 bytes
      // (`Token.literalImpl`); the overloads type it for string input only.
      Parser.opt(Token.literal("ab") as Parser.Parser<"ab", never, never, any>),
      Token.takeWhile<Uint8Array>([Token.range(0x30, 0x39), 1], { max: 3 }),
      Parser.opt(Ascii.caseless(new Uint8Array([0x41]))),
      Parser.opt(Ascii.bytes.decUint),
      Parser.alt(Binary.u8, Parser.eof)
    )
    const random = rng(11)
    globalThis.Array.from({ length: 2000 }).forEach(() => {
      same(
        parser,
        Uint8Array.from({ length: Math.floor(random() * 7) }, () =>
          arrayAt([1, 2, 0x30, 0x39, 0x41, 0x61, 0x62, 0xff], Math.floor(random() * 8))
        )
      )
    })
  })

  it("takeUntil and takeUntilAny on bytes (SIMD in WebAssembly)", () => {
    const bytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0))
    const sets: ReadonlyArray<ReadonlyArray<Uint8Array>> = [
      [bytes("ab")],
      [bytes("a")],
      [bytes("abcab")],
      [bytes("ba"), bytes("ccc"), bytes("a\xff")],
      // More literals than buckets, sharing them; one of one byte
      globalThis.Array.from({ length: 11 }, (_, index) =>
        bytes(arrayAt(["ab", "bc", "ca", "abc", "cab"], index % 5) + arrayAt("abc", index % 3))
      ).concat([bytes("\xff")])
    ]
    const grammars: ReadonlyArray<Parser.Parser<any, never, never, Uint8Array>> = [
      ...sets.map((lits) => Parser.seq(Token.takeUntilAny(lits), Token.restOf<Uint8Array>())),
      // Every occurrence, overlapping ones included: a prefilter's candidates
      ...sets.map((lits) =>
        Parser.repeat(
          Parser.zipLeft(Parser.preceded(Token.takeUntilAny(lits), Parser.location), Token.take<Uint8Array>(1))
        )
      ),
      Parser.seq(Token.takeUntil(bytes("abc")), Token.restOf<Uint8Array>()),
      Parser.repeat(Parser.terminated(Token.takeUntil(bytes("cb")), Token.take<Uint8Array>(2)))
    ]
    const random = rng(21)
    grammars.forEach((grammar) => {
      globalThis.Array.from({ length: 300 }).forEach(() => {
        same(
          grammar,
          Uint8Array.from({ length: Math.floor(random() * 90) }, () =>
            arrayAt([0x61, 0x62, 0x63, 0xff], Math.floor(random() * 4))
          )
        )
      })
      // Searched natively, not called back into JavaScript
      const compiled = Registry.compiled(Compiler.wasm(grammar), 1)
      expect(compiled?.backend).toBe("wasm")
      expect(compiled?.fallbacks.filter((fallback) => fallback.tag.startsWith("TakeUntil"))).toEqual([])
    })
  })

  it("takeWhile and takeTill over long runs (SIMD in WebAssembly)", () => {
    const random = rng(23)
    const alphabet = ["a", "b", " ", "0", "\\", '"', "é", "😀", "\ud800", "\u0100", "\u00ff", "\u7fff", "\u8000"]
    const text = () =>
      globalThis.Array.from({ length: Math.floor(random() * 120) }, () =>
        // Mostly runs of one class, so the vector steps are taken
        random() < 0.9 ? "ab "[Math.floor(random() * 3)] : alphabet[Math.floor(random() * alphabet.length)]
      ).join("")
    const grammar = (textParsers: typeof Text.string | typeof Text.utf8) =>
      Parser.repeat(
        Parser.alt(
          textParsers.takeWhile("ab", { min: 1 }),
          textParsers.takeTill('\\"0', { min: 1 }),
          textParsers.takeWhile(" ", { min: 1 }),
          textParsers.any
        )
      )
    ;[Text.string, Text.utf8, Text.latin1].forEach((textParsers) => {
      const parser = grammar(textParsers)
      globalThis.Array.from({ length: 300 }).forEach(() => {
        const input = text()
        if (textParsers === Text.latin1 && beyondLatin1(input)) return
        same(parser, textParsers.encoding.encode(input))
      })
    })
    const tokens = Parser.repeat(
      Parser.alt(Token.takeWhile("ab", { min: 1 }), Token.takeTill("\\0", { min: 1 }), Token.anyToken())
    )
    globalThis.Array.from({ length: 300 }).forEach(() => same(tokens, text()))
    const bytes = Parser.repeat(
      Parser.alt(
        Token.takeWhile<Uint8Array>([0x61, 0x62], { min: 1 }),
        Token.takeTill<Uint8Array>([0x30, 0x80], { min: 1 }),
        Token.anyToken<Uint8Array>()
      )
    )
    globalThis.Array.from({ length: 300 }).forEach(() => same(bytes, new TextEncoder().encode(text())))
  })

  it("long literals, compared many bytes at a time", () => {
    const words = ["Sherlock Holmes, consulting detective", "null", "ab", "Baker Street, 221B"]
    const grammar = Parser.repeat(
      Parser.alt(
        ...words.map((word) => Token.literal(word)),
        ...words.map((word) => Ascii.caseless(word)),
        Token.literal("é😀éé😀é"),
        Token.anyToken<string>()
      )
    )
    const bytes = Parser.repeat(
      Parser.alt(
        ...words.map((word) => Token.literal(new TextEncoder().encode(word))),
        ...words.map((word) => Ascii.caseless(new TextEncoder().encode(word))),
        Token.anyToken<Uint8Array>()
      )
    )
    const random = rng(29)
    // Each literal, or one with a byte changed or its case flipped, at every position
    const variants = words.flatMap((word) =>
      globalThis.Array.from({ length: word.length + 1 }, (_, index) =>
        index === word.length
          ? word
          : word.slice(0, index) + (random() < 0.5 ? "x" : (word[index]?.toUpperCase() ?? "")) + word.slice(index + 1)
      )
    )
    globalThis.Array.from({ length: 400 }).forEach(() => {
      const input = globalThis.Array.from({ length: 4 }, () => variants[Math.floor(random() * variants.length)]).join(
        random() < 0.5 ? "" : "é"
      )
      same(grammar, input)
      same(bytes, new TextEncoder().encode(input))
    })
  })

  it("Binary numbers", () => {
    const grammars: ReadonlyArray<Parser.Parser<any, any, never, Uint8Array>> = [
      Parser.repeat(Binary.beU32),
      Parser.seq(Binary.u8, Binary.beU16, Binary.leU32, Binary.i8, Parser.opt(Binary.beI24)),
      Parser.repeat(
        Parser.alt(
          Parser.preceded(Token.literal(new Uint8Array([1])), Binary.leF32),
          Parser.preceded(Token.literal(new Uint8Array([2])), Binary.beF64),
          Parser.preceded(Token.literal(new Uint8Array([3])), Binary.leU64),
          Parser.preceded(Binary.u8, Binary.beI16)
        )
      ),
      // Values discarded, and a fold over them
      Parser.preceded(Binary.beU16, Parser.terminated(Binary.leI32, Binary.u8)),
      Parser.fold(Binary.leU16, { init: () => 0, f: (amount: number, xValue: number) => amount + xValue }),
      Parser.alt(Parser.seq(Binary.beU32, Parser.eof), Parser.seq(Binary.leU24, Binary.u8)),
      Parser.seq(Binary.u128("big"), Binary.i64("little"))
    ]
    const random = rng(12)
    grammars.forEach((grammar) => {
      globalThis.Array.from({ length: 400 }).forEach(() => {
        same(
          grammar,
          Uint8Array.from({ length: Math.floor(random() * 26) }, () =>
            arrayAt([0, 1, 2, 3, 0x7f, 0x80, 0xff], Math.floor(random() * 7))
          )
        )
      })
    })
  })

  it("Text.taken validates what lenient parsers consumed", () => {
    const str = Parser.seq(Text.string.taken(Token.take(2)), Token.rest)
    allStrings(["a", "\ud800", "\udc00", "😀"], 3).forEach((input) => same(str, input))
    const bytes = Parser.seq(Text.utf8.taken(Token.take<Uint8Array>(2)), Token.restOf<Uint8Array>())
    allStrings(["a", "\xff", "\xc3", "\xa9"], 3).forEach((input) => {
      same(
        bytes,
        Uint8Array.from(input, (character) => character.charCodeAt(0))
      )
    })
  })

  it("escapes whose normal part can match nothing", () => {
    const parser = Parser.seq(
      Parser.opt(Ascii.takeEscaped(Ascii.alpha0, "\\", Token.oneOf("an"))),
      Ascii.escaped(Ascii.alpha0, "\\", Token.literal("n").pipe(Parser.as("\n"))),
      Token.rest
    )
    allStrings(["a", "\\", "n", "0"], 4).forEach((input) => same(parser, input))
  })

  it("caseless literals with other characters", () => {
    const parser = Parser.seq(Parser.opt(Ascii.caseless("+0a")), Parser.opt(Ascii.caseless("@")), Token.rest)
    allStrings(["+", "\u000b", "0", "\u0010", "a", "A", "@", "`"], 3).forEach((input) => same(parser, input))
  })

  // Sets compile to comparisons on their accepted or rejected ranges, or to a
  // table: every code unit up to 0x103 crosses each boundary
  it("token sets at their boundaries", () => {
    const sets: ReadonlyArray<Token.TokenSet<string>> = [
      ['"\\', Token.range("\u0000", "\u001f")],
      Token.range("a", "z"),
      Token.range(" ", "~"),
      [Token.range("0", "9"), Token.range("A", "F"), Token.range("a", "f")],
      Token.range("\u0080", "ÿ"),
      Token.range("\u0000", "\u007f"),
      [Token.range("a", "ÿ"), "_"],
      [Token.range("\u0001", "~"), "ÿ"],
      "acegikmoq",
      // Cheaper to test by the rejected units, up to the end of the table
      [Token.range("\u0000", "\t"), Token.range("\u000b", "\u00c7")],
      [Token.range("\u0000", "\t"), Token.range("\u000b", "c")],
      [
        Token.range("\u0000", "\t"),
        Token.range("\u000b", "\u0013"),
        Token.range("\u001e", "'"),
        Token.range(")", "\u00ff")
      ],
      (character: string) => character > "m" && character !== "x"
    ]
    const units = globalThis.Array.from({ length: 0x104 }, (_, index) => String.fromCharCode(index))
    const inputs = [...units.map((unit) => `${unit}${unit}a`), "é😀", "😀\u0000", "\ud800a", "Āÿ"]
    sets.forEach((set) => {
      const token = Parser.seq(
        Parser.opt(Token.oneOf(set)),
        Parser.opt(Token.noneOf(set)),
        Token.takeWhile(set),
        Token.takeTill(set, { max: 2 })
      )
      inputs.forEach((input) => same(token, input))
      // SAFETY: a deliberate type lie: the string sets (character ranges, a
      // predicate on characters) run on byte input, which `ByteTokenSet` does
      // not admit, to check that compiled and interpreted parsers agree there too.
      const bytes = Parser.seq(Token.takeWhile<Uint8Array>(set as never), Token.takeTill<Uint8Array>(set as never))
      globalThis.Array.from({ length: 256 }).forEach((_, index) => same(bytes, new Uint8Array([index, index, 0x61])))
      const texts: ReadonlyArray<Text.TextParsers<any>> = [Text.string, Text.utf8, Text.latin1]
      texts.forEach((textParsers) => {
        const text = Parser.seq(
          Parser.opt(textParsers.oneOf(set)),
          Parser.opt(textParsers.noneOf(set)),
          textParsers.takeWhile(set),
          textParsers.takeTill(set, { max: 2 })
        )
        inputs.forEach((input) => {
          if (textParsers === Text.latin1 && beyondLatin1(input)) return
          if (textParsers === Text.utf8 && /[\ud800-\udfff]/.test(input.replace("😀", ""))) return
          same(text, textParsers.encoding.encode(input))
        })
      })
    })
    // Every case with three backends: about 5 s
  }, 30_000)

  // Compiled floats are read from the input without slicing it, when they
  // are in decimal notation
  it("float conversions", () => {
    const random = rng(5)
    const digits = (count: number) => globalThis.Array.from({ length: count }, () => Math.floor(random() * 10)).join("")
    const generated = globalThis.Array.from({ length: 3000 }, (_, index) => {
      const sign = ["", "-", "+"][index % 3]
      const int = digits(Math.floor(random() * 12))
      const frac = random() < 0.6 ? `.${digits(Math.floor(random() * 12))}` : ""
      const exp =
        random() < 0.4 ? `${random() < 0.5 ? "e" : "E"}${["", "-", "+"][index % 3]}${Math.floor(random() * 30)}` : ""
      return `${sign}${int}${frac}${exp}`
    })
    const inputs = [
      "0",
      "-0",
      "+0",
      "0.0",
      "-0.0e5",
      "-0e-999",
      "1",
      "123456789012345",
      "1234567890123456",
      "999999999999999",
      "9999999999999999",
      "12345678901234567890",
      "0.1",
      "0.30000000000000004",
      "1e22",
      "1e23",
      "-1e-22",
      "1e-23",
      "9007199254740993",
      "1.7976931348623157e308",
      "1e309",
      "-1e309",
      "5e-324",
      "4.9e-324",
      "1e-400",
      ".5",
      "5.",
      "+.5e-3",
      "1e",
      "1e+",
      "1.e5",
      "0000.0001",
      "00012",
      "1E5",
      "1.5e-22",
      "123.456e-20",
      "123.456e+20",
      "0.000000000000000000000000000001",
      "100000000000000000000000",
      "1e0000000000000000000001",
      "nan",
      "-inf",
      "infinity",
      "INF",
      "+Infinity",
      "1_0",
      "1.2.3",
      "-",
      "+",
      ".",
      "e5",
      "1e5x",
      "12,5",
      // 16 to 19 significant digits, including ties between doubles
      "18014398509481985",
      "18014398509481987",
      "1.000000000000000111",
      "0.1000000000000000055511151231257827",
      "123456789012345678e-22",
      "9999999999999999999e22",
      "-0.0000000000000000001234567890123456789",
      "4.35679845407817e15",
      "3.0517578125000000001e-5",
      "2.2250738585072011e-308",
      ...globalThis.Array.from({ length: 300 }, () =>
        ((random() - 0.5) * 10 ** Math.floor(random() * 30 - 12)).toPrecision(16 + Math.floor(random() * 4))
      ),
      ...generated
    ]
    const encodings: ReadonlyArray<
      readonly [name: string, float: Parser.Parser<number, never, never, any>, encode: (s: string) => Input.Input]
    > = [
      ["string", Ascii.float, (text: string) => text],
      ["bytes", Ascii.bytes.float, (text: string) => Encoding.utf8.encode(text)],
      ["Text.string", Text.string.float, (text: string) => text],
      ["Text.utf8", Text.utf8.float, (text: string) => Encoding.utf8.encode(text)],
      ["Text.latin1", Text.latin1.float, (text: string) => Encoding.latin1.encode(text)],
      ["Text.utf16le", Text.utf16le.float, (text: string) => Encoding.utf16le.encode(text)]
    ]
    encodings.forEach(([, float, encode]) => {
      const parser = Parser.seq(float, Token.restLen)
      inputs.forEach((input) => {
        const bytes = encode(input)
        same(parser, bytes)
        const expected = Parser.parse(parser, bytes)
        backends.forEach((backend) => {
          const actual = Parser.parse(twin(parser, backend), bytes)
          // `toEqual` does not tell 0 from -0
          const first = (result: typeof actual) => Result.map(result, (values) => Object.is(values[0], -0))
          expect(first(actual), `${backend} on ${input}`).toEqual(first(expected))
        })
      })
    })
    // Every case with three backends: about 5 s
  }, 30_000)

  // Compiled parsers assign plain keys and define the others, as
  // Object.fromEntries does
  describe("withFastPath", () => {
    const grammar = Parser.terminated(Token.takeWhile("a", { min: 1 }), Token.literal("b"))
    const fast =
      (calls: { n: number }, wrong = false) =>
      (state: State<string>) => {
        calls.n++
        const value = runOfAs(state)
        return wrong && value !== Parser.Defer ? value.toUpperCase() : value
      }

    it("runs the fast path in compiled code only", () => {
      const calls = { n: 0 }
      // A wrong fast path shows which runs used it
      const fastPath = Parser.withFastPath(grammar, fast(calls, true))
      expect(Parser.parse(fastPath, "aab")).toEqual(Result.succeed("aa"))
      expect(calls.n).toBe(0)
      backends.forEach((backend) => {
        expect(Parser.parse(Compiler[backend](Parser.named(fastPath, backend)), "aab"), backend).toEqual(
          Result.succeed("AA")
        )
      })
      // Once per backend
      expect(calls.n).toBe(backends.length)
    })

    it.each(backends)("defers to the grammar, whose errors are reported (%s)", (backend) => {
      const calls = { n: 0 }
      const parser = Compiler[backend](Parser.separated(Parser.withFastPath(grammar, fast(calls)), Token.literal(",")))
      const reference = Parser.separated(grammar, Token.literal(","))
      ;["ab,aab", "ab,b", "ab,a", "", "ab,", "aab,ab,x"].forEach((input) => {
        expect(Parser.parse(parser, input), input).toEqual(Parser.parse(reference, input))
      })
      expect(calls.n).toBeGreaterThan(0)
      // Partial input: the fast path defers at the end, and the grammar reports `Incomplete`
      expect(Parser.parsePartial(parser, "ab,aa")).toEqual(Parser.parsePartial(reference, "ab,aa"))
    })

    it("verifyFastPath finds where a fast path disagrees", () => {
      const inputs = ["ab", "aab", "b", "abab", "aa", ""]
      expect(Parser.verifyFastPath(grammar, fast({ n: 0 }), inputs)).toEqual([])
      const wrong = Parser.verifyFastPath(grammar, fast({ n: 0 }, true), inputs)
      expect(
        wrong.map((fastPathMismatch) => [fastPathMismatch.input, fastPathMismatch.offset, fastPathMismatch.partial])
      ).toEqual([
        ["ab", 0, false],
        ["ab", 0, true],
        ["aab", 0, false],
        ["aab", 0, true],
        ["aab", 1, false],
        ["aab", 1, true],
        ["abab", 0, false],
        ["abab", 0, true],
        ["abab", 2, false],
        ["abab", 2, true]
      ])
      expect(wrong[0]).toMatchObject({ fast: { value: "A", end: 2 }, grammar: { value: "a", end: 2 } })
      // A fast path that accepts what the grammar rejects
      const greedy = (state: State<string>) => {
        state.pos = state.end
        return state.input
      }
      expect(Parser.verifyFastPath(grammar, greedy, ["b"])[0]).toMatchObject({ grammar: { failed: "Backtrack" } })
    })
  })

  it("takeTill searches for its stop characters", () => {
    const random = rng(75)
    // Astral characters and lone surrogates: a `Token` set accepts both
    const fill = ["a", "😀", "\ud800", "é", "b"]
    const run = (count: number) =>
      globalThis.Array.from({ length: count }, () => fill[Math.floor(random() * fill.length)]).join("")
    const lengths = [0, 1, 7, 8, 9, 15, 16, 17, 33, 1000]
    const quoted = Parser.repeat(
      Parser.terminated(
        Parser.delimited(Token.literal('"'), Token.takeTill('"'), Token.literal('"')),
        Token.takeWhile(",\r\n", { min: 1 })
      )
    )
    const plain = Parser.repeat(
      Parser.terminated(Token.takeTill(",\r\n", { min: 1 }), Token.takeWhile(",\r\n", { min: 1 }))
    )
    // The second branch searches again from before the first one's stop
    const backtracking = Parser.repeat(
      Parser.alt(
        Parser.seq(Token.takeTill(",;"), Token.literal(",x")),
        Parser.seq(Token.takeTill(",;"), Token.oneOf(",;"))
      )
    )
    const inputs = lengths.flatMap((length) => [
      `"${run(length)}",\n"${run(length)}"\r\n`,
      `"${run(length)}",${'"'}${run(length)}`,
      `${run(length)},${run(length)}\n${run(length)}`,
      `${run(length)}\r${run(length)},`,
      `${run(length)},x${run(length)};${run(length)},`,
      `${run(length)};${run(length)}`
    ])
    inputs.forEach((input) => [quoted, plain, backtracking].forEach((parser) => same(parser, input)))
  })

  it("takeTill keeps its searches per state, across runs", () => {
    const field = Token.takeTill(",;")
    const separator = Token.oneOf(",;")
    /** The fields of `text`, one run of `step` each, on one state reset before every run. */
    const lex = (step: (state: State<string>) => string | Fail, text: string): ReadonlyArray<string> => {
      const state = new State(text)
      const next = (): ReadonlyArray<string> => {
        if (state.pos >= state.end) return []
        const stepResult = step(state.reset(state.pos))
        if (stepResult === Fail) return []
        return Parser.run(separator, state.reset(state.pos)) === Fail ? [stepResult] : [stepResult, ...next()]
      }
      return next()
    }
    const text = globalThis.Array.from({ length: 50 }, (_, index) => "x".repeat(index * 7)).join(",")
    const expected = lex(field.step, text)
    backends.forEach((backend) => {
      const run = Compiler.runner(Compiler[backend](Parser.named(field, "field")))
      expect(lex(run, text), backend).toEqual(expected)
      // Another state over another input: nothing is carried over
      expect(lex(run, text.replaceAll(",", ";")), backend).toEqual(lex(field.step, text.replaceAll(",", ";")))
      expect(lex(run, text), backend).toEqual(expected)
    })
  })

  it("seq tuples of every arity, by literal up to 8 and past it", () => {
    globalThis.Array.from({ length: 11 }, (_, index) => index).forEach((count) => {
      const parser = Parser.seq(
        ...globalThis.Array.from({ length: count }, () => Parser.alt(firstParser, secondParser))
      )
      const input = "ab".repeat(count).slice(0, count)
      expect(Parser.parse(parser, input)).toEqual(Result.succeed(input.split("")))
      // Each position can fail, and the output can be unused
      allStrings(["a", "b", "0"], Math.min(count + 1, 4)).forEach((text) => same(parser, text))
      allStrings(["a", "b"], Math.min(count, 3)).forEach((text) => same(Parser.taken(parser), text))
    })
  })

  it("fromEntries keys", () => {
    const sym = Symbol("s")
    const key = Parser.alt(
      Token.literal("p").pipe(Parser.as("__proto__")),
      Token.literal("t").pipe(Parser.as("toString")),
      Token.literal("x").pipe(Parser.as("x")),
      // An object key that converts to "x", and one whose conversion counts
      Token.literal("o").pipe(Parser.map(() => ({ toString: () => "x" }))),
      Token.literal("s").pipe(Parser.as(sym)),
      Token.literal("1").pipe(Parser.as(1)),
      Token.literal("n").pipe(Parser.as(null))
    )
    const entries = Parser.fromEntries(
      // SAFETY: a deliberate type lie: the keys include an object, `null` and
      // a number, which `fromEntries` converts as `Object.fromEntries` does.
      Parser.repeat(Parser.seq(key, Token.oneOf("abc"))) as Parser.Parser<Array<[string, string]>>
    )
    const describe = (options: any) => ({
      proto: Object.getPrototypeOf(options) === Object.prototype,
      keys: Reflect.ownKeys(options).map(String),
      values: Reflect.ownKeys(options).map((ownKey) => options[ownKey]),
      descriptors: Reflect.ownKeys(options).map((ownKey) => Object.getOwnPropertyDescriptor(options, ownKey))
    })
    allStrings(["pa", "tb", "xa", "oc", "sb", "1a", "nb"], 3)
      .map((text) => text)
      .forEach((input) => {
        const expected = describe(Parser.parseSync(entries, input))
        backends.forEach((backend) => {
          expect(describe(Parser.parseSync(twin(entries, backend), input)), `${backend} on ${input}`).toEqual(expected)
        })
      })
  })

  it("cut and lookahead errors", () => {
    const ident = Parser.taken(
      Parser.seq(
        Token.takeWhile("abcx", { min: 1 }),
        Parser.optional(Parser.seq(Token.literal(":"), Token.takeWhile("abc", { min: 1 })))
      )
    )
    const notReserved = Parser.flatMap(Parser.peek(ident), (name) =>
      name === "x" ? Parser.cut(Parser.reject) : ident
    ).pipe(Parser.expected("identifier"))
    const parser = Parser.alt(
      Parser.terminated(notReserved, Token.literal(";")),
      Parser.preceded(Parser.not(Parser.seq(Token.literal("a"), Token.literal(":"))), Parser.cut(Token.literal("c;")))
    )
    allStrings(["x", "a", "b", "c", ":", ";"], 4).forEach((input) => same(parser, input))
  })

  it("a branch led by not(p) starts with p's first units and what follows", () => {
    const iri = Parser.seq(Token.literal("<"), Token.takeTill(">"), Token.literal(">"))
    const arrow = Parser.preceded(Parser.seq(Parser.not(iri), Token.literal("<-")), Ascii.alpha1)
    const first = new FirstSets(0).of(arrow)
    expect(first.mode).toBe(0)
    expect([...first.units.keys()].filter((unit) => first.units[unit] === 1)).toEqual(["<".charCodeAt(0)])
    // A lookahead over an unknown parser leaves the branch unknown
    expect(new FirstSets(0).of(Parser.preceded(Parser.not(Parser.make(() => undefined)), firstParser)).mode).toBe(2)
    const parser = Parser.alt(
      arrow,
      Parser.preceded(Parser.not(Parser.preceded(iri, Parser.cut(firstParser))), Ascii.alpha1),
      iri
    )
    allStrings(["<", ">", "-", "a", "x"], 4).forEach((input) => same(parser, input))
  })

  it("array inputs", () => {
    const parser = Parser.separated(Token.oneOf<ReadonlyArray<string>>(["x", "y"]), Token.literal(["+"]))
    allStrings(["x", "y", "+", "z"], 5).forEach((input) => same(parser, globalThis.Array.from(input)))
  })

  it("token parsers on array inputs", () => {
    type Tok = { readonly kind: string }
    const isX = (tok: Tok) => tok.kind === "x"
    const kindOf = Parser.map(Parser.peek(Token.anyToken<ReadonlyArray<Tok>>()), (tok) => tok.kind)
    const parser = Parser.alt(
      Parser.seq(Token.oneOf<ReadonlyArray<Tok>>(isX), Token.takeWhile<ReadonlyArray<Tok>>(isX, { min: 1, max: 2 })),
      Parser.dispatch(kindOf, {
        y: Parser.preceded(Token.anyToken<ReadonlyArray<Tok>>(), Token.takeTill<ReadonlyArray<Tok>>(isX)),
        z: Parser.seq(Token.noneOf<ReadonlyArray<Tok>>(isX), Token.takeWhile<ReadonlyArray<Tok>>(isX, 2))
      }),
      Parser.taken(Parser.repeat(Token.noneOf<ReadonlyArray<Tok>>(isX), { min: 1 }))
    )
    allStrings(["x", "y", "z"], 5).forEach((input) =>
      same(
        parser,
        globalThis.Array.from(input, (kind) => ({ kind }))
      )
    )
  })

  it("services", () => {
    class Limit extends Context.Service<Limit, number>()("Limit") {}
    const parser = Parser.service(Limit).pipe(Parser.flatMap((count) => Parser.repeat(firstParser, { max: count })))
    const seqResult = Parser.seq(parser, Parser.provideService(parser, Limit, 1))
    allStrings(["a", "b"], 5).forEach((input) => same(seqResult, input, Context.make(Limit, 2)))
  })

  it("checked many inputs", () => {
    expect(checked).toBeGreaterThan(200_000)
  })
})

// -----------------------------------------------------------------------------
// Behaviour of Compiler.jit and Compiler.closure
// -----------------------------------------------------------------------------

describe.each(backends)("Compiler.%s", (backend) => {
  const compile: typeof Compiler.jit = Compiler[backend]
  it("returns the same parser, and is pipeable", () => {
    const parser = Parser.repeat(firstParser)
    expect(Compiler[backend](parser)).toBe(parser)
    const repeatResult = Parser.repeat(secondParser)
    expect(repeatResult.pipe(compile)).toBe(repeatResult)
    expect(Parser.parse(repeatResult, "bb")).toEqual(Result.succeed(["b", "b"]))
    expect(Registry.compiled(repeatResult, 0)?.backend).toBe(backend)
  })

  it("re-runs the interpreter for errors, so callbacks may run twice", () => {
    let calls = 0
    const parser = Compiler[backend](Parser.terminated(digit.pipe(Parser.tap(() => calls++)), secondParser))
    expect(Result.isSuccess(Parser.parse(parser, "1b"))).toBe(true)
    expect(calls).toBe(1)
    calls = 0
    const err = Parser.parse(parser, "1c")
    expect(Result.isFailure(err)).toBe(true)
    expect(calls).toBe(2)
  })

  it("stays interpreted with tracing and recovery", () => {
    const events: Array<string> = []
    const parser = Compiler[backend](Parser.trace(Parser.resumeAfter(firstParser, Token.any), "t"))
    Parser.parse(parser, "a", { trace: (traceEvent) => events.push(traceEvent._tag) })
    expect(events).toEqual(["Enter", "Exit"])
    const recoverable = Parser.parseRecoverable(parser, "x")
    expect(recoverable.errors.length).toBe(1)
  })

  it("is safe to re-enter from a callback", () => {
    const inner = Compiler[backend](Parser.repeat(digit))
    const outer = Compiler[backend](
      Parser.separated(
        Token.takeWhile("0123456789", { min: 1 }).pipe(Parser.map((text) => Parser.parseSync(inner, text).length)),
        secondParser
      )
    )
    expect(Parser.parseSync(outer, "12b345")).toEqual([2, 3])
  })

  it("reports what runs interpreted in the JSON grammar", () => {
    const parser = twin(Json.json, backend)
    Parser.parse(parser, "1")
    const fallbacks = defined(Registry.compiled(parser, 0)).fallbacks
    expect(fallbacks.map((fallback) => fallback.tag)).toEqual(["FlatMap"])
  })

  it("compiles the parsers inside a combinator", () => {
    // The parsers inside are a `make` (which stays interpreted) and compiled tokens
    const opaque = Parser.make<string>((state) => {
      if (state.pos < state.end && state.input[state.pos] === "x") return arrayAt(state.input, state.pos++)
      return state.backtrack("Token", ["x"])
    }, "x")
    const parser = twin(
      Parser.combinator([Parser.alt(firstParser, opaque), Token.literal(",")], ([item, sep]) => (state) => {
        const first = item(state)
        return first === Fail ? Fail : sep(state) === Fail ? Fail : first
      }),
      backend
    )
    Parser.parse(parser, "a,")
    const fallbacks = defined(Registry.compiled(parser, 0)).fallbacks
    // The WebAssembly scan runs the combinator as an island: its JIT-compiled step, whose parsers compile
    expect(fallbacks.map((fallback) => (backend === "wasm" ? fallback.tag : fallback.name))).toEqual([
      backend === "wasm" ? "Combinator" : "x"
    ])
  })

  it("an interpreted guard builds no failure inside compiled code", () => {
    const built: Array<boolean> = []
    const guard = Parser.make<undefined>((state) => {
      const before = state.failureHead
      const arrayAtText = state.pos < state.end ? arrayAt(state.input, state.pos) : ""
      const currentUndefined =
        arrayAtText >= "0" && arrayAtText <= "9" ? undefined : state.backtrack("Token", ["a digit"])
      built.push(state.failureHead !== before)
      return currentUndefined
    }, "digit guard")
    const parser = Parser.separated(Parser.alt(Parser.preceded(guard, Ascii.digit1), Ascii.alpha1), Token.literal(" "))
    const compiled = Compiler[backend](parser)
    expect(Parser.parse(compiled, "ab 12 cd")).toEqual(Result.succeed(["ab", "12", "cd"]))
    expect(built).toEqual([false, false, false])
    // The interpreted re-run builds the error, which is the interpreter's
    ;["ab 12 cd!", "ab 1x", "", "ab  cd"].forEach((input) => same(parser, input))
    // A step that throws leaves a caller-owned state as it found it
    const throwing = Compiler[backend](
      Parser.alt(
        Parser.make(() => {
          throw new RangeError("boom")
        }),
        firstParser
      )
    )
    const state = new State("a")
    expect(() => Parser.run(throwing, state)).toThrow("boom")
    expect(state.compiledRun).toBe(false)
  })

  it("runs a state whose end is not the input's length", () => {
    const parser = Compiler[backend](Parser.repeat(firstParser))
    Parser.parse(parser, "")
    const state = new State("aaa")
    state.end = 2
    expect(defined(Registry.stepFor(parser, state))(state)).toEqual(["a", "a"])
  })

  it("takeUntil does not match past a state's end", () => {
    const parser = Compiler[backend](Token.takeUntil("-->"))
    Parser.parse(parser, "-->")
    const state = new State("abcdefg-->h")
    state.end = 3
    expect(Predicate.isSymbol(defined(Registry.stepFor(parser, state))(state))).toBe(true)
    const fits = new State("abc-->h")
    fits.end = 6
    expect(defined(Registry.stepFor(parser, fits))(fits)).toBe("abc")
  })
})

// -----------------------------------------------------------------------------
// Running from an offset
// -----------------------------------------------------------------------------

/**
 * A compiled twin of `p` whose root `step` (the interpreter) counts its
 * calls, so tests can tell whether a runner took the compiled path.
 */
const watched = <P extends Parser.Parser.Any>(value: P, backend: Backend) => {
  const parser = Compiler[backend](Parser.named(value, "watched"))
  const step = parser.step
  // SAFETY: `c` is `p` renamed (`Parser.named`) and registered for a
  // compiler; it runs on the same input and produces the same values as `p`.
  const counter = { parser: parser as P, interpreted: 0 }
  Object.defineProperty(parser, "step", {
    value: (state: State<any>) => {
      counter.interpreted++
      return step(state)
    }
  })
  return counter
}

/**
 * Shifts the offsets in an outcome of `parse`, `parsePeek` or
 * `parsePartial` by `by`, leaving out the message, whose line and column
 * are counted in the whole input.
 */
const shifted = (options: any, by: number) => {
  if (!options.ok) {
    const contextFrames = options.error.contextFrames.map((contextFrame: ParseError.ContextFrame) => ({
      ...contextFrame,
      start: contextFrame.start + by
    }))
    return {
      ...options,
      error: { ...options.error, offset: options.error.offset + by, contextFrames, message: undefined }
    }
  }
  if (options.value?._tag === "Done")
    return { ...options, value: { ...options.value, offset: options.value.offset + by } }
  return options
}

const concatInput = (left: Input.Input, right: Input.Input): Input.Input => {
  if (Predicate.isString(left) && Predicate.isString(right)) return left + right
  if (!(left instanceof Uint8Array && right instanceof Uint8Array)) return assert.fail("concatInput: mixed inputs")
  const out = new Uint8Array(left.length + right.length)
  out.set(left)
  out.set(right, left.length)
  return out
}

/**
 * Checks that running `parser` from just after `prefix` gives the results of
 * running it on `input`, with offsets moved by the length of the prefix
 * (unless it returns `positions`); that it gives the same results compiled;
 * and that compiled runs call the interpreter only to report a failure or
 * `Incomplete`. With `leafRoot`, `parser` may be a token parser, which the
 * resumable build runs interpreted near the end of partial input, so
 * partial runs are not counted.
 */
const sameAtOffset = (
  parser: Parser.Parser.Any,
  prefix: Input.Input,
  input: Input.Input,
  options?: { readonly positions?: boolean; readonly leafRoot?: boolean }
): void => {
  const whole = concatInput(prefix, input)
  const offset = prefix.length
  const label = Formatter.formatJson(Predicate.isString(input) ? input : globalThis.Array.from(input))
  Record.toEntries(runners).forEach(([runner, run]) => {
    const expected: any = outcome(run(parser, whole, { offset }))
    // Values that are positions (spans, `location`) are positions in the whole input
    if (!options?.positions) {
      assert.deepEqual(
        shifted(expected, 0),
        shifted(outcome(run(parser, input)), offset),
        `${runner}, interpreted on ${label}`
      )
    }
    backends.forEach((backend) => {
      const watchedResult = watched(parser, backend)
      expect(outcome(run(watchedResult.parser, whole, { offset })), `${runner}, ${backend} on ${label}`).toEqual(
        expected
      )
      // Unless the root itself runs interpreted (`permutation`, say)
      const kind = new State(whole).inputKind
      const rootFallback = defined(Registry.compiled(watchedResult.parser, kind, runner === "partial")).fallbacks.some(
        (fallback) => fallback.name === "watched"
      )
      if (rootFallback || (runner === "partial" && options?.leafRoot)) return
      // An error is built interpreted; `Incomplete` comes from the compiled run itself
      const rerun = !expected.ok
      expect(watchedResult.interpreted, `${runner}, ${backend} on ${label}: interpreted runs`).toBe(rerun ? 1 : 0)
    })
  })
}

/** Runs a parser on a fresh state with `run`: its value and position, or its failure. */
const stateOutcome = (run: Parser.Parser.Any["step"], input: Input.Input, partial: boolean) => {
  const state = new State(input, { partial })
  const value = run(state)
  return value === Fail ? { mode: state.mode, failure: state.reportedFailure() } : { value, pos: state.pos }
}

describe("Parser.run", () => {
  it("agrees with the step, compiled or not, in complete and partial mode", () => {
    const check = (name: string, parser: Parser.Parser.Any, input: string, partial: boolean) => {
      const expected = stateOutcome(parser.step, input, partial)
      const label = `${name} on "${input}", partial: ${partial}`
      expect(
        stateOutcome((state) => Parser.run(parser, state), input, partial),
        `${label}, interpreted`
      ).toEqual(expected)
      backends.forEach((backend) => {
        const twinResult = twin(parser, backend)
        expect(
          stateOutcome((state) => Parser.run(twinResult, state), input, partial),
          `${label}, ${backend}`
        ).toEqual(expected)
      })
    }
    const inputs = allStrings(alphabet, 2)
    grammars.forEach(([name, parser]) =>
      inputs.forEach((input) => [false, true].forEach((partial) => check(name, parser, input, partial)))
    )
  }, 30_000)

  it("reports Incomplete compiled as the interpreter does, needed included", () => {
    const inputs = allStrings(alphabet, 3)
    grammars.forEach(([name, parser]) =>
      backends.forEach((backend) => {
        const twinResult = twin(parser, backend)
        inputs.forEach((input) => {
          const label = `${name} on "${input}", ${backend}`
          expect(Parser.parsePartial(twinResult, input), label).toEqual(Parser.parsePartial(parser, input))
          const state = new State(input, { partial: true })
          if (Parser.run(twinResult, state, { diagnostics: false }) !== Fail || state.mode !== "Incomplete") return
          const reference = new State(input, { partial: true })
          expect(parser.step(reference), label).toBe(Fail)
          expect([reference.mode, reference.failure.needed], label).toEqual(["Incomplete", state.failure.needed])
        })
      })
    )
  }, 60_000)

  it.each([
    ["json.ts", Json.json, (text: string): Input.Input => text],
    ["json-text, Text.utf8", jsonGrammar(Text.utf8), (text: string): Input.Input => new TextEncoder().encode(text)],
    [
      "json-fast, Text.utf16le",
      JsonFast.jsonGrammar(Text.utf16le),
      (text: string): Input.Input => Encoding.utf16le.encode(text)
    ]
  ] as const)(
    "parsePartial agrees compiled on every prefix of JSON (%s)",
    (_, parser, encode) => {
      const docs = [
        '{"a": [1, -2.5e3, true, null, "x\\n\\u00e9😀\\"q"], "b": {}} ',
        arrayAt(jsonDocs, 3),
        arrayAt(jsonDocs, 7)
      ]
      const part: Parser.Parser<unknown, never, never, any> = parser
      backends.forEach((backend) => {
        const twinResult = twin(part, backend)
        docs.forEach((doc) =>
          globalThis.Array.from({ length: doc.length + 1 }, (_, index) => index).forEach((index) => {
            const input = encode(doc.slice(0, index))
            expect(Parser.parsePartial(twinResult, input), `${backend}, prefix of ${index} characters`).toEqual(
              Parser.parsePartial(part, input)
            )
          })
        )
      })
    },
    60_000
  )

  it.each(backends)("runs compiled with the %s backend, interpreting only failures", (backend) => {
    const token = Parser.preceded(Ascii.multispace0, Parser.alt(Ascii.alpha1, Ascii.digit1, Token.literal("=")))
    const watchedResult = watched(token, backend)
    const state = new State("let x = 10;")
    const next = (): ReadonlyArray<string> => {
      const target = Parser.run(watchedResult.parser, state.reset(state.pos, { partial: true }))
      return target === Fail ? [] : [target, ...next()]
    }
    expect(next()).toEqual(["let", "x", "=", "10"])
    // Only the failure at ";" ran interpreted, and left the interpreter's failure
    expect(watchedResult.interpreted).toBe(1)
    expect(state.pos).toBe(10)
    expect(state.mode).toBe("Backtrack")
    expect(state.reportedFailure().offset).toBe(10)
    // At the end of a partial input, the step reports `Incomplete`
    watchedResult.interpreted = 0
    expect(Parser.run(watchedResult.parser, new State("let x", { partial: true, offset: 3 }))).toBe(Fail)
    expect(watchedResult.interpreted).toBe(1)
    expect(Parser.run(watchedResult.parser, new State("let x", { offset: 3 }))).toBe("x")
    expect(watchedResult.interpreted).toBe(1)
  })

  it.each(backends)("skips the interpreted re-run with diagnostics off (%s)", (backend) => {
    const watchedResult = watched(Parser.delimited(Token.literal("("), Ascii.digit1, Token.literal(")")), backend)
    const state = new State("(12) (x)")
    expect(Parser.run(watchedResult.parser, state, { diagnostics: false })).toBe("12")
    const before = state.failure
    // Fails after reading "(": the mode is set, the cursor is back where the run started
    expect(Parser.run(watchedResult.parser, state.reset(5), { diagnostics: false })).toBe(Fail)
    expect(state.mode).toBe("Backtrack")
    expect(state.pos).toBe(5)
    expect(state.failure).toBe(before)
    expect(watchedResult.interpreted).toBe(0)
    // `Incomplete` on a partial input, and `Cut` from a committed failure
    expect(Parser.run(watchedResult.parser, new State("(1", { partial: true }), { diagnostics: false })).toBe(Fail)
    const partial = new State("(1", { partial: true })
    Parser.run(watchedResult.parser, partial, { diagnostics: false })
    expect(partial.mode).toBe("Incomplete")
    const committed = Compiler[backend](Parser.preceded(Token.literal("("), Parser.cut(Ascii.digit1)))
    const cut = new State("(x")
    expect(Parser.run(committed, cut, { diagnostics: false })).toBe(Fail)
    expect(cut.mode).toBe("Cut")
    expect(watchedResult.interpreted).toBe(0)
    // With diagnostics (the default), the failure is the interpreter's
    expect(Parser.run(watchedResult.parser, state.reset(5))).toBe(Fail)
    expect(watchedResult.interpreted).toBe(1)
    expect(state.failure.offset).toBe(6)
  })

  it("runs interpreted under a tracer or with recovery on", () => {
    const watchedResult = watched(Ascii.alpha1, "jit")
    const traced = new State("abc")
    traced.tracer = () => {}
    expect(Parser.run(watchedResult.parser, traced)).toBe("abc")
    const recovering = new State("abc")
    recovering.recovered = []
    expect(Parser.run(watchedResult.parser, recovering)).toBe("abc")
    expect(watchedResult.interpreted).toBe(2)
  })

  it("reports deep nesting as a TooDeep failure", () => {
    const nested: Parser.Parser<unknown> = Parser.alt(
      Parser.delimited(
        Token.literal("["),
        Parser.suspend(() => nested),
        Token.literal("]")
      ),
      Token.literal("x")
    )
    const parser = Compiler.jit(nested)
    const state = new State("[".repeat(200_000))
    expect(Parser.run(parser, state)).toBe(Fail)
    expect(state.mode).toBe("Cut")
    expect(state.failure.kind).toBe("TooDeep")
  })
})

describe("Compiler.runner", () => {
  it("agrees with Parser.run, compiled or not, in complete and partial mode", () => {
    const inputs = allStrings(alphabet, 2)
    grammars.forEach(([name, parser]) => {
      const runners = [
        ["interpreted", parser, Compiler.runner(parser)] as const,
        ...backends.map((backend) => {
          const twinResult = twin(parser, backend)
          return [backend, twinResult, Compiler.runner(twinResult)] as const
        })
      ]
      inputs.forEach((input) =>
        [false, true].forEach((partial) =>
          runners.forEach(([label, part, run]) => {
            expect(stateOutcome(run, input, partial), `${name} on "${input}", partial: ${partial}, ${label}`).toEqual(
              stateOutcome((state) => Parser.run(part, state), input, partial)
            )
          })
        )
      )
    })
  }, 30_000)

  it.each(backends)("follows the state's input kind, mode and end (%s)", (backend) => {
    const watchedResult = watched(Parser.terminated(Ascii.digit1, Token.literal(";")), backend)
    const run: (state: State<any>) => string | Uint8Array | typeof Fail = Compiler.runner(watchedResult.parser)
    expect(run(new State("12;"))).toBe("12")
    expect(run(new State(new TextEncoder().encode("34;")))).toEqual(new TextEncoder().encode("34"))
    // Partial states run the resumable build, and report `Incomplete`
    const partial = new State("56", { partial: true })
    expect(run(partial)).toBe(Fail)
    expect(partial.mode).toBe("Incomplete")
    expect(run(new State("78;"))).toBe("78")
    // A state that ends before its input's end
    const short = new State("9;0;")
    short.end = 2
    expect(run(short)).toBe("9")
    short.reset(0).end = 1
    expect(run(short)).toBe(Fail)
    expect(short.failure.offset).toBe(1)
    // Every failure above ran interpreted once (two), and nothing else did
    expect(watchedResult.interpreted).toBe(2)
  })

  it.each(backends)("skips the interpreted re-run with diagnostics off (%s)", (backend) => {
    const watchedResult = watched(Parser.delimited(Token.literal("("), Ascii.digit1, Token.literal(")")), backend)
    const run = Compiler.runner(watchedResult.parser, { diagnostics: false })
    const state = new State("(12) (x)")
    expect(run(state)).toBe("12")
    const before = state.failure
    expect(run(state.reset(5))).toBe(Fail)
    expect(state.mode).toBe("Backtrack")
    expect(state.pos).toBe(5)
    expect(state.failure).toBe(before)
    expect(watchedResult.interpreted).toBe(0)
  })

  it("runs interpreted under a tracer or with recovery on", () => {
    const watchedResult = watched(Ascii.alpha1, "jit")
    const run = Compiler.runner(watchedResult.parser)
    const traced = new State("abc")
    traced.tracer = () => {}
    expect(run(traced)).toBe("abc")
    expect(run(new State("abc"))).toBe("abc")
    expect(watchedResult.interpreted).toBe(1)
  })

  it.each(backends)("reports deep nesting as a TooDeep failure (%s)", (backend) => {
    const nested: Parser.Parser<unknown> = Parser.alt(
      Parser.delimited(
        Token.literal("["),
        Parser.suspend(() => nested),
        Token.literal("]")
      ),
      Token.literal("x")
    )
    const run = Compiler.runner(Compiler[backend](nested))
    const state = new State("[".repeat(200_000))
    expect(run(state)).toBe(Fail)
    expect(state.mode).toBe("Cut")
    expect(state.failure.kind).toBe("TooDeep")
    // With diagnostics off, the compiled run's own TooDeep failure
    const quick = new State("[".repeat(200_000))
    expect(Compiler.runner(Compiler[backend](nested), { diagnostics: false })(quick)).toBe(Fail)
    expect(quick.mode).toBe("Cut")
  })
})

describe("ParserStream.parseMany", () => {
  it.effect.each(backends)("runs compiled with the %s backend, interpreting only where a chunk ends", (backend) =>
    Effect.gen(function* () {
      const line = Parser.terminated(Ascii.decInt, Token.literal("\n"))
      const watchedResult = watched(line, backend)
      const collect = (parser: typeof line, chunks: ReadonlyArray<string>) =>
        Stream.fromIterable(chunks).pipe(ParserStream.parseMany(parser), Stream.runCollect)
      const chunks = ["1\n2", "3\n-4\n5", "\n6\n"]
      expect(yield* collect(watchedResult.parser, chunks)).toEqual(yield* collect(line, chunks))
      expect(yield* collect(watchedResult.parser, chunks)).toEqual([1, 23, -4, 5, 6])
      // "2" and "5", cut short by their chunk, end `Incomplete` compiled: nothing runs interpreted
      expect(watchedResult.interpreted).toBe(0)
      const failed = yield* Effect.flip(
        Stream.fromIterable(["1\nx\n"]).pipe(ParserStream.parseMany(watchedResult.parser), Stream.runCollect)
      )
      // The interpreter's error, with offsets in the buffer of unconsumed input
      expect(watchedResult.interpreted).toBe(1)
      assert(Predicate.isTagged(failed, "ParseError"))
      expect(failed.offset).toBe(2)
      expect(failed.input).toEqual(Option.some("1\nx\n"))
    })
  )
})

describe("running from an offset", () => {
  it("json (Token/Ascii)", () => {
    jsonInputs.forEach((input) => sameAtOffset(Json.json, "[1, 2] ", input))
  })

  it("json-text with Text.utf8", () => {
    const parser = jsonGrammar(Text.utf8)
    const prefix = Encoding.utf8.encode("é😀{")
    jsonInputs.forEach((input) => sameAtOffset(parser, prefix, Encoding.utf8.encode(input)))
  })

  // Every grammar on every short string, in every runner and backend, each
  // run compiling a fresh parser (`watched`): about 25 s, mostly compiling
  // (a WebAssembly module takes about 0.5 ms), and two to three times that
  // under coverage
  it("combinators", () => {
    grammars.forEach(([name, parser]) => {
      const positions = name === "taken and spans" || name === "eof, location, rest" || name === "mapSpan and seqWith"
      allStrings(alphabet, 2).forEach((input) => sameAtOffset(parser, "ab\n", input, { positions, leafRoot: true }))
    })
  }, 120_000)

  it.each(backends)("takes the compiled path with the %s backend, in complete and partial mode", (backend) => {
    const token = Parser.preceded(Ascii.multispace0, Parser.alt(Ascii.alpha1, Ascii.digit1, Token.literal("=")))
    const watchedResult = watched(token, backend)
    const buffer = "let x = 10;"
    // A lexer loop: one token at a time, in partial mode, until the buffer runs out
    const tokens: Array<string> = []
    const lex = (offset: number): number => {
      const partial = Parser.parsePartial(watchedResult.parser, buffer, { offset })
      if (Result.isFailure(partial) || partial.success._tag === "Incomplete") return offset
      tokens.push(partial.success.value)
      return lex(partial.success.offset)
    }
    const offset = lex(0)
    expect(tokens).toEqual(["let", "x", "=", "10"])
    expect(offset).toBe(10)
    // Only the final failure (at ";") ran interpreted
    expect(watchedResult.interpreted).toBe(1)
    watchedResult.interpreted = 0
    expect(Parser.parsePartial(watchedResult.parser, "let x", { offset: 3 })).toEqual(
      Result.succeed({ _tag: "Incomplete", needed: Option.some(1) })
    )
    // `Incomplete`, `needed` included, comes from the compiled run: nothing runs interpreted
    expect(watchedResult.interpreted).toBe(0)
    watchedResult.interpreted = 0
    expect(Parser.parse(watchedResult.parser, buffer.slice(0, 10), { offset: 7 })).toEqual(Result.succeed("10"))
    expect(Parser.parsePeek(watchedResult.parser, buffer, { offset: 3 })).toEqual(Result.succeed([" = 10;", "x"]))
    expect(Parser.parseSync(watchedResult.parser, "let x", { offset: 3 })).toBe("x")
    expect(watchedResult.interpreted).toBe(0)
    expect(Registry.compiled(watchedResult.parser, 0, false)?.backend).toBe(backend)
    // The streaming build of the WebAssembly compiler is the JIT's
    expect(Registry.compiled(watchedResult.parser, 0, true)?.backend).toBe(backend === "wasm" ? "jit" : backend)
  })

  it("reports offsets, lines and columns in the whole input", () => {
    const parser = Compiler.jit(Parser.terminated(Ascii.decInt, Token.literal(";")))
    const result = Parser.parse(parser, "1;\n2;\n3?", { offset: 6 })
    expect(Result.isFailure(result) && result.failure.offset).toBe(7)
    expect(Result.isFailure(result) && result.failure.position).toMatchObject({ line: 3, column: 2 })
    expect(Parser.parsePeek(Parser.span(Token.take(1)), "abc", { offset: 2 })).toEqual(
      Result.succeed(["", { start: 2, end: 3 }])
    )
  })

  it("rejects offsets outside the input", () => {
    ;[-1, 4, 1.5, Number.NaN].forEach((offset) => {
      expect(() => Parser.parse(Token.rest, "abc", { offset })).toThrow(RangeError)
    })
    expect(Parser.parse(Token.rest, "abc", { offset: 3 })).toEqual(Result.succeed(""))
  })
})

describe("the JIT", () => {
  it("falls back to the closure compiler where new Function is blocked", () => {
    vi.stubGlobal("Function", function () {
      throw new EvalError("Refused to evaluate a string as JavaScript")
    })
    try {
      const jitResult = Compiler.jit(Parser.repeat(firstParser))
      expect(Parser.parse(jitResult, "aa")).toEqual(Result.succeed(["a", "a"]))
      expect(Registry.compiled(jitResult, 0)?.backend).toBe("closure")
    } finally {
      vi.unstubAllGlobals()
    }
    const parser = Compiler.jit(Parser.repeat(firstParser))
    Parser.parse(parser, "a")
    expect(Registry.compiled(parser, 0)?.backend).toBe("jit")
  })
})

describe("a bounded repetition checks progress", () => {
  const callback = (...xs: ReadonlyArray<number>) => new Uint8Array(xs)
  const optA = Parser.opt(firstParser)
  const comma = Token.literal(",")
  const text: ReadonlyArray<[name: string, p: Parser.Parser.Any]> = [
    ["repeat(opt(a), 3)", Parser.repeat(optA, 3)],
    ["repeat(opt(a), { min: 1, max: 4 })", Parser.repeat(optA, { min: 1, max: 4 })],
    ["repeat(succeed(0), 2)", Parser.repeat(Parser.succeed(0), 2)],
    ["repeat(takeWhile(a), { max: 2 })", Parser.repeat(Token.takeWhile("a"), { max: 2 })],
    ["repeat(a, 3)", Parser.repeat(firstParser, 3)],
    ["repeat(a, { max: 2 }) then rest", Parser.seq(Parser.repeat(firstParser, { max: 2 }), Token.rest)],
    [
      "fold(opt(a), { max: 3 })",
      Parser.fold(optA, { range: { max: 3 }, init: () => 0, f: (count: number) => count + 1 })
    ],
    ["separated(a, opt(comma), { max: 3 })", Parser.separated(firstParser, Parser.opt(comma), { max: 3 })],
    ["separated(opt(a), comma, 2)", Parser.separated(optA, comma, 2)],
    ["separated(a, comma, { max: 2 })", Parser.separated(firstParser, comma, { max: 2 })],
    ["repeatTill(opt(a), b, { max: 3 })", Parser.repeatTill(optA, Token.literal("b"), { max: 3 })],
    ["repeat(struct of optionals, 2)", Parser.repeat(Parser.struct({ x: optA, y: Parser.opt(comma) }), 2)],
    ["Nom.count(opt(a), 2)", Nom.count(optA, 2)]
  ]
  const strings = ["", "a", "aa", "aaa", "aaaa", "a,a", "a,a,a", "aab", "b", "ab", ",", "a,", "x"]

  it.each(text)("%s: every backend agrees", (_, parser) => {
    strings.forEach((input) => same(parser, input))
  })

  const counted: ReadonlyArray<[name: string, p: Parser.Parser.Any]> = [
    ["lengthRepeat(u8, succeed(0))", Binary.lengthRepeat(Binary.u8, Parser.succeed(0))],
    ["lengthRepeat(u8, opt(u8))", Binary.lengthRepeat(Binary.u8, Parser.opt(Binary.u8))],
    ["lengthRepeat(u8, take(0))", Binary.lengthRepeat(Binary.u8, Token.take<Uint8Array>(0))],
    ["lengthRepeat(u8, u8)", Binary.lengthRepeat(Binary.u8, Binary.u8)]
  ]
  const bytes = [
    callback(),
    callback(0),
    callback(1),
    callback(1, 7),
    callback(2, 7),
    callback(2, 7, 8),
    callback(3, 7, 8),
    callback(0xff),
    callback(0xff, 1, 2, 3)
  ]

  it.each(counted)("%s: every backend agrees", (_, parser) => {
    bytes.forEach((input) => same(parser, input))
  })

  it("an element that consumes nothing is an Assert failure, whatever the range", () => {
    const error = expectFailure(Parser.repeat(optA, 3), "ab")
    expect(error.kind).toBe("Assert")
    expect(error.mode).toBe("Cut")
    expect(error.offset).toBe(1)
    expect(error.message).toContain("`repeat` parsers must always consume")
    expect(expectFailure(Parser.separated(firstParser, Parser.opt(comma), { max: 3 }), "aa").kind).toBe("Assert")
    // A repetition that never reaches such an element is unchanged
    expect(Parser.parse(Parser.repeat(optA, 3), "aaa")).toEqual(Result.succeed(Array.replicate(Option.some("a"), 3)))
  })

  it("a count from the input cannot ask for more elements than the input has tokens", () => {
    // Used to succeed with 16 777 215 elements from 3 bytes, and to throw a RangeError from 4
    let elements = 0
    const element = Parser.tap(Parser.succeed(0), () => elements++)
    const three = Parser.parse(Binary.lengthRepeat(Binary.beU24, element), callback(0xff, 0xff, 0xff))
    const four = Parser.parse(Binary.lengthRepeat(Binary.beU32, element), callback(0xff, 0xff, 0xff, 0xff))
    assert(Result.isFailure(three))
    assert(Result.isFailure(four))
    expect(three.failure.kind).toBe("Assert")
    expect(four.failure.kind).toBe("Assert")
    // One attempt at an element each, not 16 777 215: the count is never iterated out
    expect(elements).toBe(2)
    backends.forEach((backend) => {
      const parser = Compiler[backend](Binary.lengthRepeat(Binary.beU32, Parser.opt(Binary.u8)))
      const result = Parser.parse(parser, callback(0xff, 0xff, 0xff, 0xff, 1, 2, 3))
      assert(Result.isFailure(result), backend)
      expect(result.failure.kind, backend).toBe("Assert")
    })
  })
})

describe("hostile counts and bounds", () => {
  /** A bound that is a number only in the types, as one read from JSON or a query string is. */
  const payload = "64&&(globalThis.effectParseHit=(globalThis.effectParseHit||0)+1,64)"
  // SAFETY: deliberately ill-typed, as `JSON.parse(text).max` is for a grammar that trusts its config: a string
  // where a `number` is declared
  const hostile: number = payload as never
  const hit = () => "effectParseHit" in globalThis

  const constructors: ReadonlyArray<[name: string, build: (n: number) => Parser.Parser.Any]> = [
    ["Token.take", (count) => Token.take(count)],
    ["Token.takeWhile max", (count) => Token.takeWhile("abc", { min: 1, max: count })],
    ["Token.takeWhile min", (count) => Token.takeWhile("abc", { min: count })],
    ["Token.takeWhile on arrays", (count) => Token.takeWhile<ReadonlyArray<number>>([1, 2], { max: count })],
    ["Token.takeTill", (count) => Token.takeTill("abc", count)],
    ["Token.takeUntil", (count) => Token.takeUntil("abc", { max: count })],
    ["Token.takeUntilAny", (count) => Token.takeUntilAny(["a", "b"], { min: count })],
    ["Text.utf8.take", (count) => Text.utf8.take(count)],
    ["Text.utf8.takeWhile", (count) => Text.utf8.takeWhile("abc", { max: count })],
    ["Text.utf8.takeUntil", (count) => Text.utf8.takeUntil("abc", { max: count })],
    ["Parser.repeat count", (count) => Parser.repeat(firstParser, count)],
    ["Parser.repeat max", (count) => Parser.repeat(firstParser, { max: count })],
    [
      "Parser.fold",
      (count) => Parser.fold(firstParser, { range: { max: count }, init: () => 0, f: (acc: number) => acc + 1 })
    ],
    ["Parser.repeatTill", (count) => Parser.repeatTill(firstParser, Token.literal("b"), { min: count })],
    ["Parser.separated min", (count) => Parser.separated(firstParser, Token.literal(","), { min: count })],
    ["Parser.separated max", (count) => Parser.separated(firstParser, Token.literal(","), { max: count })],
    ["Bits.take", (count) => Bits.take(count)],
    ["Bits.takeBig", (count) => Bits.takeBig(count)],
    ["Bits.pattern", (count) => Bits.pattern(1, count)]
  ]

  it.each(constructors)("%s rejects a count that is not a non-negative integer", (_, build) => {
    ;[hostile, -1, 1.5, Number.NaN, -Infinity, 2 ** 53].forEach((count) => {
      expect(() => build(count), String(count)).toThrow(RangeError)
    })
    expect(hit()).toBe(false)
  })

  it("accepts the counts that are", () => {
    expect(() => constructors.forEach(([, build]) => [1, 7].forEach(build))).not.toThrow()
    expect(Parser.parsePeek(Token.take(0), "abc")).toEqual(Result.succeed(["abc", ""]))
    expect(Parser.parse(Parser.repeat(firstParser, { min: 0, max: Infinity }), "aa")).toEqual(
      Result.succeed(["a", "a"])
    )
  })

  it("a range names its bad bound without printing it", () => {
    expect(() => Parser.repeat(firstParser, { max: hostile })).toThrow(
      "invalid range: max: expected a non-negative integer, got a string"
    )
    expect(() => Token.take(-1)).toThrow("invalid count: expected a non-negative integer, got -1")
    expect(() => Token.takeWhile("a", { min: 3, max: 2 })).toThrow("invalid range: min (3) > max (2)")
  })

  it("rejects a control character that is not a character or its code", () => {
    const control = { charCodeAt: () => payload, codePointAt: () => payload }
    // SAFETY: deliberately ill-typed: an object answering `charCodeAt`, whose answer the JIT used to write into its source
    const hostileControl: string = control as never
    const escape = Token.literal("n")
    expect(() => Ascii.escaped(Token.takeTill("\\", { min: 1 }), hostileControl, escape)).toThrow(RangeError)
    expect(() => Ascii.takeEscaped(Token.takeTill("\\", { min: 1 }), hostileControl, escape)).toThrow(RangeError)
    expect(() =>
      Text.utf8.escaped(Text.utf8.takeTill("\\", { min: 1 }), hostileControl, Text.utf8.literal("n"))
    ).toThrow(RangeError)
    expect(() => Ascii.escaped(Token.takeTill("\\", { min: 1 }), "", escape)).toThrow(RangeError)
    expect(() => Ascii.escaped(Token.takeTill("\\", { min: 1 }), -1, escape)).toThrow(RangeError)
    expect(hit()).toBe(false)
  })

  it("the JIT writes no bound into its source that is not a number", () => {
    // A description built by hand, past the constructors' checks: the emitter refuses it on its own
    const descriptions: ReadonlyArray<Parser.Parser<unknown, never, never, string>> = [
      Parser.described(Parser.repeat(firstParser).step, "repeat", {
        _tag: "Repeat",
        self: firstParser,
        min: 0,
        max: hostile
      }),
      Parser.described(Parser.repeat(firstParser).step, "repeat", {
        _tag: "Repeat",
        self: firstParser,
        min: hostile,
        max: Infinity
      }),
      Parser.described(Token.takeWhile("a").step, "takeWhile", {
        _tag: "TakeWhile",
        set: "a",
        negate: false,
        min: 1,
        max: hostile,
        encoding: undefined
      }),
      Parser.described(Parser.separated(firstParser, Token.literal(",")).step, "separated", {
        _tag: "Separated",
        self: firstParser,
        separator: Token.literal(","),
        min: hostile,
        max: hostile
      })
    ]
    const builds = descriptions.map((description) => {
      const parser = Compiler.jit(Parser.preceded(Token.literal("x"), description))
      Parser.parse(parser, "xaaa")
      const compiled = defined(Registry.compiled(parser, 0))
      return { backend: compiled.backend, refused: compiled.jitError instanceof TypeError }
    })
    // Where the emitter would have written the bound, it gives up and the closure compiler takes over
    expect(builds.filter((build) => build.backend !== "jit")).toEqual(
      builds.filter((build) => build.refused).map(() => ({ backend: "closure", refused: true }))
    )
    expect(builds.some((build) => build.refused)).toBe(true)
    expect(hit()).toBe(false)
  })

  describe("a count read from the input", () => {
    const callback = (...xs: ReadonlyArray<number>) => new Uint8Array(xs)
    const float = Parser.map(Binary.beF32, (beF32Entry) => beF32Entry)
    const grammars: ReadonlyArray<[name: string, p: Parser.Parser.Any]> = [
      ["lengthTake(i8)", Binary.lengthTake(Binary.i8)],
      ["lengthTake(beI64)", Binary.lengthTake(Binary.beI64)],
      ["lengthTake(beU64)", Binary.lengthTake(Binary.beU64)],
      ["lengthTake(beF32)", Binary.lengthTake(float)],
      ["seq(lengthTake(i8), u8, u8)", Parser.seq(Binary.lengthTake(Binary.i8), Binary.u8, Binary.u8)],
      ["repeat(lengthTake(i8))", Parser.repeat(Binary.lengthTake(Binary.i8))],
      ["lengthRepeat(i8, u8)", Binary.lengthRepeat(Binary.i8, Binary.u8)],
      ["repeat(lengthRepeat(i8, u8))", Parser.repeat(Binary.lengthRepeat(Binary.i8, Binary.u8))],
      ["lengthAndThen(i8, rest)", Binary.lengthAndThen(Binary.i8, Token.restOf<Uint8Array>())]
    ]
    const inputs = [
      callback(0xfe),
      callback(0xfe, 1, 2, 3),
      callback(0xff),
      callback(0x80, 0, 0, 0, 0, 0, 0, 0, 1),
      callback(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff),
      // 1.5 and NaN as big-endian floats
      callback(0x3f, 0xc0, 0, 0, 1, 2),
      callback(0x7f, 0xc0, 0, 0, 1, 2),
      callback(2, 1, 2),
      callback(0),
      callback(1, 0xfe, 0xfe)
    ]

    it.each(grammars)("%s: every backend agrees", (_, parser) => {
      inputs.forEach((input) => same(parser, input))
    })

    it("a negative length fails at the length, and the cursor never moves back", () => {
      const negative = Parser.parsePeek(
        Parser.seq(Binary.lengthTake(Binary.i8), Binary.u8, Binary.u8),
        callback(0xfe, 1, 2, 3)
      )
      assert(Result.isFailure(negative))
      expect(negative.failure.offset).toBe(0)
      expect(negative.failure.kind).toBe("Verify")
      // Used to alternate between -1 and 0 until the heap ran out
      expect(Parser.parsePeek(Parser.repeat(Binary.lengthTake(Binary.i8)), callback(0xfe))).toEqual(
        Result.succeed([callback(0xfe), []])
      )
      expect(Result.isFailure(Parser.parse(Binary.lengthRepeat(Binary.i8, Binary.u8), callback(0xff)))).toBe(true)
      expect(Result.isFailure(Parser.parse(Binary.lengthTake(float), callback(0x3f, 0xc0, 0, 0, 1, 2)))).toBe(true)
      expect(
        Result.isFailure(
          Parser.parse(Binary.lengthTake(Binary.beU64), callback(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))
        )
      ).toBe(true)
    })

    it("a text protocol's signed length throws where the grammar builds the parser", () => {
      const netstring = Parser.flatMap(Ascii.decInt, (decIntEntry) => Token.take(decIntEntry))
      expect(() => Parser.parse(netstring, "-3:abc")).toThrow(RangeError)
    })
  })
})

describe("generated code stays proportional to the grammar", () => {
  const leaf: Parser.Parser.Any = Parser.map(firstParser, (text) => text)
  /** `p` used twice by its parent, `levels` times over: 2^levels uses of the innermost parser. */
  const doubled = (levels: number): Parser.Parser.Any =>
    Array.reduce(Array.range(1, levels), leaf, (accumulated): Parser.Parser.Any => Parser.seq(accumulated, accumulated))

  it.each(["jit", "wasm"] as const)("a parser used twice by one parent is generated once (%s)", (backend) => {
    const parser = doubled(20)
    const compiled = Compiler[backend](parser)
    // The first parse compiles: it took 22 s and 160 MB of source on the JIT, and ran wasm out of memory.
    // The generated source staying small pins "generated once", without a clock
    expect(Result.isFailure(runners.parse(compiled, "b"))).toBe(true)
    const built = defined(Registry.compiled(compiled, 0))
    expect(built.backend).toBe(backend)
    expect(defined(built.source).length).toBeLessThan(100_000)
    expect(outcome(runners.parse(compiled, "b"))).toEqual(outcome(runners.parse(parser, "b")))
  })

  it("agrees with the interpreter on a doubled grammar, on every backend", () => {
    const parser = doubled(4)
    ;["a".repeat(16), "a".repeat(15), `${"a".repeat(16)}a`, `${"a".repeat(7)}b`, ""].forEach((input) =>
      same(parser, input)
    )
  })

  it("gives up generating code for a grammar of a hundred thousand distinct parsers", () => {
    /** A tree of distinct parsers: nothing is shared, so nothing can be made a rule. */
    let leaves = 0
    const tree = (levels: number): Parser.Parser.Any =>
      levels === 0 ? Parser.tap(Token.literal("a"), () => leaves++) : Parser.seq(tree(levels - 1), tree(levels - 1))
    const parser = tree(16)
    const input = "a".repeat(2 ** 16)
    const expected = runners.parse(parser, input)
    expect(Result.isSuccess(expected)).toBe(true)
    // Each leaf parses one character once: a re-parse shows up in this count, not on a clock
    expect(leaves).toBe(input.length)
    ;(["jit", "wasm"] as const).forEach((backend) => {
      const compiled = Compiler[backend](parser)
      leaves = 0
      expect(Result.isSuccess(runners.parse(compiled, input)), backend).toBe(true)
      expect(leaves, backend).toBe(input.length)
      const built = defined(Registry.compiled(compiled, 0))
      // The closure compiler takes over, and says why
      expect(built.backend, backend).toBe("closure")
      expect(String(built.jitError), backend).toContain("too large to generate code for")
    })
    leaves = 0
    expect(Result.isSuccess(runners.parse(Compiler.closure(parser), input))).toBe(true)
    expect(leaves).toBe(input.length)
  })
})

describe("the WebAssembly compiler", () => {
  /** A JSON document of `count` records, pretty-printed. */
  const records = (count: number) =>
    `[\n${Array.makeBy(count, (index) => ` {\n  "id": ${index},\n  "name": "item ${index}",\n  "tags": ["a", "b"],\n  "price": ${index * 1.25}\n }`).join(",\n")}\n]`

  /** `parser` compiled with the WebAssembly compiler parses `input` as the interpreter does, compiled. */
  const sameAsInterpreted = <A, E, I extends string | Uint8Array>(parser: Parser.Parser<A, E, never, I>, input: I) => {
    const compiled = Compiler.wasm(Parser.named(parser, "wasm"))
    expect(Parser.parse(compiled, input)).toEqual(Parser.parse(parser, input))
    expect(Registry.compiled(compiled, Predicate.isString(input) ? 0 : 1)?.backend).toBe("wasm")
  }

  it("grows its trace past the memory it starts with", () => {
    // About 8 MB of trace: several times the initial memory
    const doc = records(40000)
    sameAsInterpreted(JsonFast.json, doc)
    sameAsInterpreted(JsonFast.jsonGrammar(Text.utf8), new TextEncoder().encode(doc))
  })

  describe("limits", () => {
    /** Watches `WebAssembly.Memory.grow`; once `refuse` is called, it throws as an engine out of memory does. */
    const watchGrowth = () => {
      const spy = vi.spyOn(WebAssembly.Memory.prototype, "grow")
      onTestFinished(() => spy.mockRestore())
      const refuse = () =>
        spy.mockImplementation(() => {
          throw new RangeError("WebAssembly.Memory.grow(): Unable to grow instance memory")
        })
      return { calls: () => spy.mock.calls.length, refuse }
    }

    it("parses on the JIT when the memory cannot grow to hold the input", () => {
      const { calls, refuse } = watchGrowth()
      refuse()
      const zeros = Compiler.wasm(Token.takeWhile<Uint8Array>([0]))
      const bytes = new Uint8Array(1 << 20)
      // Used to throw `RangeError: WebAssembly.Memory.grow()` out of `Parser.parse`
      expect(Parser.parse(zeros, bytes)).toEqual(Result.succeed(bytes))
      const letters = Compiler.wasm(Parser.repeat(Token.oneOf("ab")))
      const text = "ab".repeat(200_000)
      expect(Parser.parse(letters, text)).toEqual(Parser.parse(Parser.repeat(Token.oneOf("ab")), text))
      expect(Result.isFailure(Parser.parse(letters, `${text}!`))).toBe(true)
      expect(calls()).toBeGreaterThan(0)
      // The parser is still the WebAssembly build: only that parse left it
      expect(Registry.compiled(letters, 0)?.backend).toBe("wasm")
    })

    it("starts again on the JIT when the trace cannot grow mid-parse", () => {
      // The growth that holds the input goes through; the first token then turns the engine "out of
      // memory", so the trace's own growth, part-way through the scan, is refused
      const { calls, refuse } = watchGrowth()
      const rest = Parser.repeat(Token.oneOf<Uint8Array>([97, 98]))
      // A `filter` callback runs during the scan, when its token has been read
      const first = Parser.filter(Token.oneOf<Uint8Array>([97]), () => {
        refuse()
        return true
      })
      const compiled = Compiler.wasm(Parser.preceded(first, rest))
      const bytes = new TextEncoder().encode("ab".repeat(300_000))
      const expected = Parser.parse(Parser.preceded(Token.oneOf<Uint8Array>([97]), rest), bytes)
      expect(Result.isSuccess(expected)).toBe(true)
      expect(Parser.parse(compiled, bytes)).toEqual(expected)
      expect(calls()).toBeGreaterThanOrEqual(2)
      expect(Parser.parse(compiled, bytes.subarray(0, 5))).toEqual(Result.succeed([98, 97, 98, 97]))
      expect(Registry.compiled(compiled, 1)?.backend).toBe("wasm")
    })

    it("gives back the memory of a large parse", () => {
      const created = vi.spyOn(WebAssembly, "Memory")
      onTestFinished(() => created.mockRestore())
      const zeros = Compiler.wasm(Token.takeWhile<Uint8Array>([0]))
      expect(Parser.parse(zeros, new Uint8Array(1024))).toEqual(Result.succeed(new Uint8Array(1024)))
      const before = created.mock.calls.length
      // 28 MB of input reserves five times as much: past the 128 MiB above which a memory is replaced
      const large = new Uint8Array(28 * 1024 * 1024)
      const parsed = Parser.parse(zeros, large)
      expect(Result.isSuccess(parsed) && parsed.success.length).toBe(large.length)
      expect(created.mock.calls.length).toBe(before + 1)
      // The new instance has its tables and parses as the old one did
      expect(Parser.parse(zeros, new Uint8Array([0, 0, 1]))).toEqual(
        Parser.parse(Token.takeWhile<Uint8Array>([0]), new Uint8Array([0, 0, 1]))
      )
      expect(created.mock.calls.length).toBe(before + 1)
      expect(Registry.compiled(zeros, 1)?.backend).toBe("wasm")
    })

    describe("at the memory cap", () => {
      const Page = 65536
      /** Lowers the cap for one test: the real one is 2 GiB. */
      const cap = (bytes: number) => {
        const real = Wasm.limits.maxMemory
        Wasm.limits.maxMemory = bytes
        onTestFinished(() => {
          Wasm.limits.maxMemory = real
        })
      }

      it("pagesToGrow never asks for more than the cap, and does not wrap at 2 GiB", () => {
        const max = 2 ** 31
        expect(Wasm.pagesToGrow(2 * Page, 2 * Page, max)).toBe(0)
        expect(Wasm.pagesToGrow(2 * Page, Page, max)).toBe(0)
        // Doubling, when that is more than was asked for
        expect(Wasm.pagesToGrow(4 * Page, 4 * Page + 1, max)).toBe(4)
        expect(Wasm.pagesToGrow(4 * Page, 20 * Page, max)).toBe(16)
        // One byte under the cap, at it, and one over
        expect(Wasm.pagesToGrow(2 * Page, max - 1, max)).toBe(max / Page - 2)
        expect(Wasm.pagesToGrow(2 * Page, max, max)).toBe(max / Page - 2)
        expect(Wasm.pagesToGrow(2 * Page, max + 1, max)).toBe(-1)
        // Doubling is clamped to the cap; a full memory cannot grow
        expect(Wasm.pagesToGrow(2 ** 30 + Page, 2 ** 30 + 2 * Page, max)).toBe((2 ** 30 - Page) / Page)
        expect(Wasm.pagesToGrow(max, max, max)).toBe(0)
        expect(Wasm.pagesToGrow(max, max + Page, max)).toBe(-1)
        expect(Wasm.pagesToGrow(2 * Page, 2 ** 32 + 5, max)).toBe(-1)
        expect(Wasm.pagesToGrow(2 * Page, 2 ** 40, max)).toBe(-1)
      })

      it("layout places the trace after the input without wrapping near 2^31 bytes", () => {
        // As the bitwise form did for small inputs: after the input, aligned to 16
        expect(Wasm.layout(10, 1).traceStart).toBe((131072 + 10 + 15) & -16)
        expect(Wasm.layout(16, 1).traceStart).toBe(131072 + 16)
        expect(Wasm.layout(10, 0).traceStart).toBe((131072 + 20 + 15) & -16)
        // `(Input + bytes + 15) & -16` is negative from here on, and a negative reservation "fits"
        ;[2 ** 31 - 131072 - 16, 2 ** 31 - 1, 2 ** 31, 2 ** 31 + 1, 2 ** 32].forEach((units) => {
          const bytes = Wasm.layout(units, 1)
          expect(bytes.traceStart, String(units)).toBeGreaterThanOrEqual(131072 + units)
          expect(bytes.traceStart % 16, String(units)).toBe(0)
          expect(bytes.reserve, String(units)).toBeGreaterThan(2 ** 31)
          expect(Wasm.pagesToGrow(2 * Page, bytes.reserve, 2 ** 31), String(units)).toBe(-1)
        })
        // A string takes two bytes a unit: 2^30 units are 2^31 bytes
        expect(Wasm.layout(2 ** 30, 0).traceStart).toBeGreaterThanOrEqual(131072 + 2 ** 31)
        expect(Wasm.layout(2 ** 30, 0).reserve).toBeGreaterThan(2 ** 31)
      })

      it.each([
        ["one step under the cap", 183_472, true],
        ["the largest input whose reservation fits the cap", 183_488, true],
        ["one step over the cap", 183_504, false]
      ] as const)("an input of %s runs on WebAssembly exactly when its reservation fits", (_, length, fits) => {
        // 16 pages: a parse of n bytes reserves 131 072 + 5n (in steps of 16 bytes of input)
        cap(16 * Page)
        expect(Wasm.layout(length, 1).reserve <= 16 * Page).toBe(fits)
        const grow = vi.spyOn(WebAssembly.Memory.prototype, "grow")
        onTestFinished(() => grow.mockRestore())
        const zeros = Compiler.wasm(Token.takeWhile<Uint8Array>([0]))
        const bytes = new Uint8Array(length)
        expect(Parser.parse(zeros, bytes)).toEqual(Result.succeed(bytes))
        // Over the cap the memory is never asked to grow: the JIT parses the input in place
        expect(Array.isReadonlyArrayNonEmpty(grow.mock.calls)).toBe(fits)
        expect(Registry.compiled(zeros, 1)?.backend).toBe("wasm")
      })

      it("a trace that reaches the cap mid-scan hands the parse to the JIT, with the interpreter's result", () => {
        // 48 pages hold the reservation of 600 000 bytes (3 131 072) and nothing more: the trace cannot grow
        cap(48 * Page)
        const grow = vi.spyOn(WebAssembly.Memory.prototype, "grow")
        onTestFinished(() => grow.mockRestore())
        const semicolon = new Uint8Array([59])
        const make = () =>
          Parser.terminated(Parser.repeat(Token.oneOf<Uint8Array>([97, 98]), { min: 1 }), Token.literal(semicolon))
        const compiled = Compiler.wasm(make())
        const good = new TextEncoder().encode(`${"ab".repeat(300_000)};`)
        expect(outcome(Parser.parse(compiled, good))).toEqual(outcome(Parser.parse(make(), good)))
        // One growth, for the input; the trace's is refused without asking the engine
        expect(grow.mock.calls).toHaveLength(1)
        // A failing parse reports what the interpreter does: the same offset, expectations and message
        const bad = new TextEncoder().encode(`${"ab".repeat(300_000)}!`)
        const failed = outcome(Parser.parse(compiled, bad))
        expect(failed).toEqual(outcome(Parser.parse(make(), bad)))
        expect(failed).toMatchObject({ ok: false, error: { offset: 600_000 } })
        const peeked = outcome(Parser.parsePeek(compiled, bad))
        expect(peeked).toEqual(outcome(Parser.parsePeek(make(), bad)))
        // A state the caller owns is left as the interpreter leaves it
        const mine = new State(bad)
        const theirs = new State(bad)
        expect(Parser.run(compiled, mine)).toBe(Parser.run(make(), theirs))
        expect([mine.pos, mine.mode, mine.hintOffset, mine.hintExpected]).toEqual([
          theirs.pos,
          theirs.mode,
          theirs.hintOffset,
          theirs.hintExpected
        ])
        expect(Registry.compiled(compiled, 1)?.backend).toBe("wasm")
      })

      it("an input too large to reserve fails as the interpreter does, through the JIT", () => {
        cap(4 * Page)
        const semicolon = new Uint8Array([59])
        const make = () =>
          Parser.terminated(Token.takeWhile<Uint8Array>([97, 98], { min: 1 }), Token.literal(semicolon))
        const compiled = Compiler.wasm(make())
        const bad = new TextEncoder().encode(`${"ab".repeat(100_000)}!`)
        expect(outcome(Parser.parse(compiled, bad))).toEqual(outcome(Parser.parse(make(), bad)))
        expect(outcome(Parser.parse(compiled, bad.subarray(0, 200_000)))).toEqual(
          outcome(Parser.parse(make(), bad.subarray(0, 200_000)))
        )
      })
    })

    const huge: ReadonlyArray<[name: string, p: Parser.Parser.Any]> = [
      ["repeat(a, { min: 2 ** 32 })", Parser.repeat(firstParser, { min: 2 ** 32 })],
      ["repeat(a, { max: 2 ** 32 })", Parser.repeat(firstParser, { max: 2 ** 32 })],
      ["repeat(a, { min: 1, max: 2 ** 32 + 1 })", Parser.repeat(firstParser, { min: 1, max: 2 ** 32 + 1 })],
      ["repeat(a, { max: 2 ** 31 })", Parser.repeat(firstParser, { max: 2 ** 31 })],
      ["repeat(a, { min: 2 ** 31 })", Parser.repeat(firstParser, { min: 2 ** 31 })],
      ["separated(a, ',', { min: 2 ** 32 })", Parser.separated(firstParser, Token.literal(","), { min: 2 ** 32 })],
      ["separated(a, ',', { max: 2 ** 32 })", Parser.separated(firstParser, Token.literal(","), { max: 2 ** 32 })],
      [
        "fold(a, { max: 2 ** 40 })",
        Parser.fold(firstParser, { range: { max: 2 ** 40 }, init: () => 0, f: (count: number) => count + 1 })
      ],
      ["takeWhile(a, { min: 2 ** 32 })", Token.takeWhile("a", { min: 2 ** 32 })],
      ["takeWhile(a, { max: 2 ** 32 })", Token.takeWhile("a", { max: 2 ** 32 })],
      ["takeWhile(a, { min: 2, max: 2 ** 32 + 2 })", Token.takeWhile("a", { min: 2, max: 2 ** 32 + 2 })],
      ["Text.string.takeWhile(a, { max: 2 ** 32 })", Text.string.takeWhile("a", { max: 2 ** 32 })],
      ["repeat(a, { max: 2 ** 32 - 1 })", Parser.repeat(firstParser, { max: 2 ** 32 - 1 })],
      ["repeat(a, { max: 2 ** 32 - 2 })", Parser.repeat(firstParser, { max: 2 ** 32 - 2 })],
      ["repeat(a, { min: 2 ** 32 - 1 })", Parser.repeat(firstParser, { min: 2 ** 32 - 1 })],
      ["repeat(a, { min: 2 ** 32 - 2 })", Parser.repeat(firstParser, { min: 2 ** 32 - 2 })],
      ["repeat(a, { min: 2, max: 2 ** 32 - 1 })", Parser.repeat(firstParser, { min: 2, max: 2 ** 32 - 1 })],
      ["takeWhile(a, { max: 2 ** 32 - 1 })", Token.takeWhile("a", { max: 2 ** 32 - 1 })],
      ["takeWhile(a, { min: 2 ** 32 - 2 })", Token.takeWhile("a", { min: 2 ** 32 - 2 })],
      ["takeWhile(a, { min: 1, max: 2 ** 32 - 2 })", Token.takeWhile("a", { min: 1, max: 2 ** 32 - 2 })]
    ]

    it.each(huge)("%s: a bound past 32 bits is not truncated", (_, parser) => {
      ;["", "a", "aa", "aaa", "a,a", "a,a,a", "aab"].forEach((input) => same(parser, input))
    })
  })

  it("parses again after a callback threw", () => {
    let calls = 0
    const parser = Compiler.wasm(
      Parser.separated(
        Ascii.decUint.pipe(
          Parser.tap((count) => {
            calls++
            if (count === 13) throw new RangeError("unlucky")
          })
        ),
        Token.literal(",")
      )
    )
    expect(() => Parser.parseSync(parser, "1,13,2")).toThrow("unlucky")
    expect(Parser.parseSync(parser, "1,2,3")).toEqual([1, 2, 3])
    expect(Registry.compiled(parser, 0)?.backend).toBe("wasm")
    expect(calls).toBeGreaterThan(3)
  })

  it("returns the same strings from its string cache, across parses", () => {
    const doc = '[{"key": "value", "k\\u00e9y": "é"}, {"key": "value", "k\\u00e9y": "é"}, "aé", "a\\u00e9"]'
    const expected = [{ key: "value", ["kéy"]: "é" }, { key: "value", ["kéy"]: "é" }, "aé", "aé"]
    const parser = Compiler.wasm(Parser.named(JsonFast.json, "json"))
    const wasmResult = Compiler.wasm(JsonFast.jsonGrammar(Text.utf8))
    const bytes = new TextEncoder().encode(doc)
    Array.makeBy(3, () => {
      expect(Parser.parseSync(parser, doc)).toEqual(expected)
      expect(Parser.parseSync(wasmResult, bytes)).toEqual(expected)
    })
    // Slots shared by different strings of the same hash still give each its own text
    const many = Array.makeBy(5000, (index) => `s${index % 1500}`)
    expect(Parser.parseSync(parser, `[${many.map((text) => `"${text}"`).join(",")}]`)).toEqual(many)
  })

  it("converts floats exactly as Number does", () => {
    const random = rng(12)
    const digits = () => Array.makeBy(1 + Math.floor(random() * 21), () => Math.floor(random() * 10)).join("")
    const texts = [
      "9007199254740993",
      "1.00000000000000011102230246251565404236316680908203125",
      "2.2250738585072011e-308",
      ...Array.makeBy(20000, () => {
        const digitsText = digits()
        return `${random() < 0.3 ? "-" : ""}${digitsText}.${digitsText.slice(0, 3)}e${Math.floor(random() * 50) - 25}`
      })
    ]
    const string = Compiler.wasm(Parser.named(Ascii.float, "float"))
    const bytes = Compiler.wasm(Parser.named(Text.utf8.float, "float"))
    const utf16 = Compiler.wasm(Parser.named(Text.utf16le.float, "float"))
    texts.forEach((text) => {
      const expected = Number(text)
      expect(Object.is(Parser.parseSync(string, text), expected), text).toBe(true)
      expect(Object.is(Parser.parseSync(bytes, new TextEncoder().encode(text)), expected), text).toBe(true)
      expect(Object.is(Parser.parseSync(utf16, Encoding.utf16le.encode(text)), expected), text).toBe(true)
    })
  })

  it("runs filter, tryMap and filterMap on values built from the trace", () => {
    const even = Parser.filter(Ascii.decUint, (decUintEntry) => decUintEntry % 2 === 0)
    const half = Parser.tryMap(Ascii.decUint, (count) =>
      count % 2 === 0 ? Result.succeed(count / 2) : Result.fail("odd")
    )
    const third = Parser.filterMap(Ascii.decUint, (decUintEntry) =>
      decUintEntry % 3 === 0 ? Option.some(decUintEntry / 3) : Option.none()
    )
    const parser = Parser.separated(
      Parser.alt(
        Parser.map(even, (count) => ["even", count]),
        Parser.map(half, () => "never"),
        Parser.map(third, (count) => ["third", count]),
        Parser.map(Ascii.decUint, (decUintEntry) => ["other", decUintEntry])
      ),
      Token.literal(",")
    )
    sameAsInterpreted(parser, "4,9,7,12,15,1")
    const fast = Compiler.wasm(Parser.named(parser, "p"))
    Parser.parse(fast, "4")
    expect(Registry.compiled(fast, 0)?.fallbacks).toEqual([])
  })

  it("copies strings exactly, lone surrogates and U+FFFD included", () => {
    const random = rng(21)
    const pieces = ["a", "é", "日", "😀", "\ud800", "\udc00", "\ufffd", "\u0000", "abcdefghijklmnopq"]
    const units = Parser.repeat(Token.any)
    const codePoints = Parser.repeat(Text.string.any)
    const fastUnits = Compiler.wasm(Parser.named(units, "units"))
    const fastCodePoints = Compiler.wasm(Parser.named(codePoints, "codePoints"))
    Array.makeBy(2000, () =>
      Array.makeBy(Math.floor(random() * 50), () => pieces[Math.floor(random() * pieces.length)]).join("")
    ).forEach((input) => {
      expect(Parser.parse(fastUnits, input)).toEqual(Parser.parse(units, input))
      expect(Parser.parse(fastCodePoints, input)).toEqual(Parser.parse(codePoints, input))
    })
    expect(Registry.compiled(fastUnits, 0)?.backend).toBe("wasm")
  })

  it("parses bytes in a SharedArrayBuffer", () => {
    const text = '{"key": ["é", "😀", 1.5, true], "other": "a\\nb"}'
    const encoded = new TextEncoder().encode(text)
    const shared = new Uint8Array(new SharedArrayBuffer(encoded.length))
    shared.set(encoded)
    sameAsInterpreted(JsonFast.jsonGrammar(Text.utf8), shared)
  })

  it("copies the input of every parse that needs it", () => {
    const word = <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
      Parser.preceded(textParsers.takeWhile(" "), textParsers.takeWhile(Ascii.isAlpha, { min: 1 }))
    // Strings: the latest is kept in memory, and replaced by another
    const text = word(Text.string)
    const fastText = Compiler.wasm(word(Text.string))
    ;["abc", "xyz", "abc", " def"].forEach((input) => {
      expect(Parser.parsePeek(fastText, input)).toEqual(Parser.parsePeek(text, input))
    })
    // Bytes may change in place between parses
    const bytes = word(Text.utf8)
    const fastBytes = Compiler.wasm(word(Text.utf8))
    const buffer = new TextEncoder().encode("hello world")
    expect(Parser.parsePeek(fastBytes, buffer)).toEqual(Parser.parsePeek(bytes, buffer))
    buffer.set(new TextEncoder().encode("howdy"))
    expect(Parser.parsePeek(fastBytes, buffer)).toEqual(Parser.parsePeek(bytes, buffer))
  })

  it("lexes one token at a time, from strings and from large buffers", () => {
    const token = <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
      Parser.preceded(
        textParsers.takeWhile(" "),
        Parser.alt(textParsers.takeWhile(Ascii.isAlphanumeric, { min: 1 }), textParsers.oneOf("{}();,"))
      )
    /** The tokens of `input`, one `parsePeek` from each offset. */
    const lex = <I extends string | Uint8Array>(parser: Parser.Parser<string, never, never, I>, input: I) =>
      Array.unfold(0, (offset) => {
        if (offset >= input.length) return Option.none()
        const peek = Parser.parsePeek(parser, input, { offset })
        return Result.isFailure(peek)
          ? Option.none()
          : Option.some([peek.success[1], input.length - peek.success[0].length] as const)
      })
    // Longer than the rest that a parse from a later offset copies (beyond it, they run the JIT)
    const text = "foo bar 12 ( baz ; qux ) { 7 } ".repeat(400)
    const expected = lex(token(Text.string), text)
    expect(expected).toHaveLength(4400)
    expect(lex(Compiler.wasm(token(Text.string)), text)).toEqual(expected)
    expect(lex(Compiler.wasm(token(Text.utf8)), new TextEncoder().encode(text))).toEqual(expected)
  })

  it("uses the JIT where WebAssembly is unavailable", () => {
    vi.stubGlobal("WebAssembly", undefined)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const parser = Compiler.wasm(Parser.repeat(firstParser))
    expect(Parser.parse(parser, "aa")).toEqual(Result.succeed(["a", "a"]))
    expect(Registry.compiled(parser, 0)?.backend).toBe("jit")
  })
})

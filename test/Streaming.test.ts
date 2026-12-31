/**
 * Incremental (streaming) parsing: parsing a stream of chunks must give
 * exactly the result of parsing the whole input at once, however it is
 * split, while parsing as the chunks arrive.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Formatter from "effect/Formatter"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { afterAll, assert, describe, expect, it } from "@effect/vitest"
import * as Arithmetic from "../examples/arithmetic.js"
import * as Http from "../examples/http.js"
import * as Ini from "../examples/ini.js"
import * as Json from "../examples/json.js"
import * as JsonFast from "../examples/json-fast.js"
import { jsonGrammar } from "../examples/json-text.js"
import * as Sexpr from "../examples/sexpr.js"
import type { Input } from "../src/index.js"
import {
  Ascii,
  Binary,
  Compiler,
  Encoding,
  Expression,
  ParseError,
  Parser,
  ParserStream,
  Text,
  Token
} from "../src/index.js"
import * as Registry from "../src/internal/compiler/registry.js"
import { JsonDocument, jsonText, mutations, randomJson, rng } from "./generators.js"
import { layouts } from "./layouts.js"
import { runOfAs } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
const errorFields = (entry: any) => ({
  offset: entry.offset,
  kind: entry.kind,
  mode: entry.mode,
  expected: entry.expected,
  context: entry.context,
  contextFrames: ParseError.contextFrames(entry),
  cause: entry.cause,
  message: entry.message
})

const outcome = (result: Result.Result<unknown, any>) =>
  Result.isSuccess(result) ? { ok: true, value: result.success } : { ok: false, error: errorFields(result.failure) }

/** Splits an input into chunks of random sizes (at most `max`). */
const split = <I extends string | Uint8Array>(input: I, random: () => number, max: number): Array<I> => {
  const out: Array<I> = []
  const take = (index: number): Array<I> => {
    if (index >= input.length) return out
    const sum = 1 + Math.floor(random() * max)
    // SAFETY: a slice of a string is a string and of a `Uint8Array` a
    // `Uint8Array`, so it has the input's type.
    out.push(input.slice(index, index + sum) as I)
    return take(index + sum)
  }
  return take(0)
}

/** Splits an input into chunks of the given sizes, taken in turn and repeated. */
const splitAt = (input: string, sizes: ReadonlyArray<number>, index = 0, position = 0): Array<string> =>
  index >= input.length
    ? []
    : [
        input.slice(index, index + arrayAt(sizes, position % sizes.length)),
        ...splitAt(input, sizes, index + arrayAt(sizes, position % sizes.length), position + 1)
      ]

const streamed = (
  parser: Parser.Parser<any, any, never, any>,
  chunks: ReadonlyArray<string | Uint8Array>,
  empty?: Input.Input
) => Effect.result(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(parser, { empty })))

let checked = 0

const twins = new WeakMap<Parser.Parser.Any, ReadonlyArray<Parser.Parser.Any>>()

/** The parser itself (interpreted) and compiled twins of it, one per backend. */
const variants = <P extends Parser.Parser.Any>(value: P): ReadonlyArray<P> => {
  let parsers = twins.get(value)
  if (parsers === undefined) {
    parsers = [
      value,
      ...(["closure", "jit", "wasm"] as const).map((backend) => Compiler[backend](Parser.named(value, "twin")))
    ]
    twins.set(value, parsers)
  }
  // SAFETY: each variant is `p` or `Compiler[backend](Parser.named(p, …))`,
  // which has `p`'s type; only the cache erases it to `Parser.Any`.
  return parsers as ReadonlyArray<P>
}

/** Checks that streaming `input` in chunks gives the result of parsing it whole, interpreted and compiled. */
const same = <I extends string | Uint8Array>(
  parser: Parser.Parser<any, any, never, I>,
  input: I,
  seed: number
): Effect.Effect<void> => {
  const expected = outcome(Parser.parse(parser, input))
  const random = rng(seed)
  const empty = Predicate.isString(input) ? "" : new Uint8Array(0)
  return Effect.forEach(
    [1, 3, 17, 4096],
    (max) => {
      const chunks = split(input, random, max)
      return Effect.forEach(
        variants(parser),
        (variant, index) =>
          Effect.map(streamed(variant, chunks, empty), (result) => {
            expect(outcome(result), `variant ${index}, chunks of up to ${max}`).toEqual(expected)
            checked++
          }),
        { concurrency: 1, discard: true }
      )
    },
    { concurrency: 1, discard: true }
  )
}

/** Runs `same` over each input in turn. */
const sameAll = <I extends string | Uint8Array>(
  parser: Parser.Parser<any, any, never, I>,
  inputs: Iterable<I>
): Effect.Effect<void> =>
  Effect.forEach(inputs, (input, index) => same(parser, input, index), { concurrency: 1, discard: true })

const jsonDocs = (() => {
  const random = rng(5)
  const docs = globalThis.Array.from({ length: 30 }, () => ` ${randomJson(random)} `)
  docs.push("[1,,2]", '{"a": "unterminated}', '"\\x"', "", " ", "[", '{"a" 1}', "[1] x", '"\\ud800\\u0041"')
  return [
    ...docs,
    ...docs.slice(0, 12).flatMap((doc, index) => mutations(doc, '{}[],:"\\0123456789.e-tfnul é😀', 10, index))
  ]
})()

describe("streaming parses", () => {
  it.effect("json (Token/Ascii) on strings", () => sameAll(Json.json, jsonDocs))

  // Generated documents split at generated boundaries: chunk sizes cycle
  it.effect.prop(
    "json (Token/Ascii) on generated documents and chunk boundaries",
    {
      doc: JsonDocument,
      sizes: Schema.NonEmptyArray(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })))
    },
    ({ doc, sizes }) => {
      const input = jsonText(doc, '{}[],:"\\0123456789.e-tfnul é😀')
      const chunks = splitAt(input, sizes)
      const expected = outcome(Parser.parse(Json.json, input))
      return Effect.forEach(
        variants(Json.json),
        (variant, index) =>
          Effect.map(streamed(variant, chunks, ""), (result) => {
            assert.deepStrictEqual(outcome(result), expected, `variant ${index}`)
          }),
        { concurrency: 1, discard: true }
      )
    },
    { arbitrary: { runs: 100 } }
  )

  it.effect.each<[name: string, T: Text.TextParsers<any>]>([
    ["Text.string", Text.string],
    ["Text.utf8", Text.utf8],
    ["Text.utf16le", Text.utf16le]
  ])("json-text with %s", ([, textParsers]) =>
    sameAll(
      jsonGrammar(textParsers),
      jsonDocs.map((doc) => textParsers.encoding.encode(doc))
    )
  )

  it.effect.each<[name: string, T: Text.TextParsers<any>]>([
    ["Text.string", Text.string],
    ["Text.utf8", Text.utf8]
  ])("json-fast with %s (objects built with fromEntries)", ([, textParsers]) => {
    const keys = ['{"__proto__": 1, "a": [2], "1": 3, "a": 4}', '{"b": {"__proto__": {"0": null}}, "2": 0, "c": 1}']
    return sameAll(
      JsonFast.jsonGrammar(textParsers),
      [...jsonDocs, ...keys].map((doc) => textParsers.encoding.encode(doc))
    )
  })

  it.effect("json-text on malformed bytes", () => {
    const random = rng(8)
    const base = Encoding.utf8.encode('["aé😀", {"k": "v\\n"}, 12, [true]]')
    const inputs = globalThis.Array.from({ length: 100 }, (_, index) => {
      const bytes = base.slice()
      bytes[Math.floor(random() * bytes.length)] = arrayAt([0x80, 0xc3, 0xf0, 0xff, 0x22, 0x5c], index % 6)
      return bytes
    })
    return sameAll(jsonGrammar(Text.utf8), inputs)
  })

  it.effect.each(layouts(15))("layout: $name", ({ grammar, inputs }) =>
    sameAll<string>(grammar, [...inputs, ...inputs.map((input) => input.repeat(4))])
  )

  it.effect("context labels around a swallowed failure", () => {
    const inner = Parser.seq(Ascii.digit1, Parser.opt(Parser.preceded(Token.literal(","), Ascii.digit1)))
    const outer = Parser.delimited(Token.literal("<"), inner.pipe(Parser.context("inner")), Token.literal(">"))
    const grammar = Parser.preceded(Parser.opt(outer.pipe(Parser.context("outer"))), Token.literal("!"))
    return sameAll(grammar, ["<12,34>!", "<12,x>!", "<12,", "<12", "<x"])
  })

  it.effect("the other examples", () =>
    Effect.gen(function* () {
      const ini = "[owner]\nname=John Doe\norganization=Acme\n\n[database]\nserver=192.0.2.62\nport=143\n"
      yield* sameAll(Ini.ini, [ini, ...mutations(ini, "[]=\n ab", 40, 3)])
      const http = "GET /index.html HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\n continued\r\n\r\n"
      yield* sameAll(
        Http.request,
        [http, ...mutations(http, "\r\n :/GE", 40, 4)].map((input) => new TextEncoder().encode(input))
      )
      const sums = ["1 + 2*3 - 4 / 2", " 2* (  3 + 4 ) ", "1 +", "(1 + 2"]
      yield* Effect.forEach(
        [...sums, ...sums.flatMap((sum, index) => mutations(sum, "0123456789+-*/() ", 10, index))],
        (input, index) =>
          Effect.andThen(
            same(Arithmetic.evaluate, input, index),
            same(Sexpr.program, `(+ ${input.replace(/[^0-9 ]/g, " ")})`, index)
          ),
        { concurrency: 1, discard: true }
      )
    })
  )

  it.effect("repetitions of every kind", () => {
    const firstParser = Token.literal("a")
    const secondParser = Token.literal("b")
    const grammars: ReadonlyArray<Parser.Parser<any, any, never, string>> = [
      Parser.repeat(Parser.alt(Token.literal("ab"), firstParser)),
      Parser.fold(Parser.alt(firstParser, secondParser), { init: () => "", f: (acc, text) => acc + text }),
      Parser.fold(Parser.alt(firstParser, secondParser), {
        init: () => "",
        f: (acc, text) => acc + text,
        while: (acc) => acc.length < 4
      }),
      Parser.separated(Parser.repeat(firstParser, { min: 1 }), secondParser, { min: 2, max: 5 }),
      Parser.separatedFoldl1(Ascii.digit1, Token.literal("+"), (line, _, raw) => `(${line}+${raw})`),
      Parser.terminated(Ascii.escaped(Token.takeTill('\\"'), "\\", Token.oneOf('\\"n')), Token.literal('"')),
      Parser.terminated(Ascii.takeEscaped(Ascii.alpha1, "\\", Token.oneOf("an")), Token.literal(";")),
      Parser.repeat(Parser.separated(firstParser, secondParser), { min: 1, max: 3 }),
      // Repetitions of a character set whose values are unused scan as runs
      Parser.taken(
        Parser.repeat(Parser.alt(Token.oneOf("ab"), Parser.seq(Token.literal("\\"), Token.any)), { min: 1 })
      ),
      Parser.terminated(Parser.taken(Parser.repeat(Token.oneOf("ab"), { min: 1, max: 4 })), Token.literal(";")),
      Parser.repeat(
        Parser.seqWith(
          [firstParser, Parser.mapSpan(Parser.repeat(secondParser), (bs, start, end) => end - start - bs.length)],
          (text, count) => text + count
        )
      ),
      Parser.repeat(
        Parser.preceded(Parser.quiet(Parser.repeat(Parser.alt(secondParser, Token.literal("c")))), firstParser)
      ),
      Parser.alt(
        Parser.seq(Parser.repeat(firstParser), secondParser),
        Parser.seq(Parser.repeat(firstParser), Token.literal("c"))
      ),
      // Objects built directly: a checkpoint holds the object so far and its deferred keys
      Parser.fromEntries(
        Parser.separated(
          Parser.separatedPair(Token.oneOf("ab1"), Token.literal("+"), Parser.opt(Token.literal("n"))),
          Token.literal(";")
        )
      ),
      Parser.fromEntries(
        Parser.repeat(
          Parser.seq(
            Parser.alt(firstParser.pipe(Parser.as("__proto__")), Token.oneOf("b1")),
            Parser.opt(Token.literal("n"))
          ),
          { min: 1, max: 3 }
        )
      ),
      // Object keys defer their entries to the end, so a checkpoint holds the deferred ones too
      Parser.fromEntries(
        // SAFETY: a deliberate type lie: the keys are tuples, not property
        // keys; `fromEntries` converts them as `Object.fromEntries` does.
        Parser.separated(
          Parser.seq(Parser.seq(Token.oneOf("ab1")), Parser.opt(Token.literal("n"))),
          Token.literal(";")
        ) as Parser.Parser<Array<[any, unknown]>>
      ),
      Parser.repeat(
        Parser.alt(Parser.alt(Token.literal("ab"), secondParser, Token.literal("c")), Token.literal("+"), Ascii.digit1)
      ),
      // Branches led by a lookahead are dispatched on what follows it
      Parser.repeat(
        Parser.alt(
          Parser.preceded(Parser.not(Token.literal("ab")), Token.literal("a+")),
          Parser.preceded(Parser.not(Parser.preceded(secondParser, Parser.cut(Token.literal("c")))), secondParser),
          Parser.seq(Parser.not(Token.literal("1")), firstParser),
          Token.oneOf("1;")
        )
      ),
      Parser.repeat(
        Parser.permutation(Parser.alt(Token.literal("ab"), secondParser), Parser.alt(firstParser, Token.literal("c")))
      ),
      Expression.make({
        operand: Parser.alt(Ascii.digit1, Token.literal("ab")),
        operators: [
          Expression.prefix(Parser.alt(Token.literal("+"), Token.literal("n")), 3, (_, item) => `-${item}`),
          Expression.postfix(Token.literal(";"), 4, (item) => `${item};`),
          Expression.infixLeft(
            Parser.alt(firstParser, Token.literal("+")),
            1,
            (left, _, result) => `(${left}+${result})`
          ),
          Expression.infixLeft(
            Parser.alt(secondParser, Token.literal("c")),
            2,
            (left, _, result) => `(${left}*${result})`
          )
        ]
      })
    ]
    const random = rng(9)
    const alphabet = 'ab+1\\"n;c'
    return Effect.forEach(
      grammars,
      (grammar) =>
        sameAll(
          grammar,
          globalThis.Array.from({ length: 300 }, () =>
            globalThis.Array.from(
              { length: Math.floor(random() * 12) },
              () => alphabet[Math.floor(random() * alphabet.length)]
            ).join("")
          )
        ),
      { concurrency: 1, discard: true }
    )
  })

  it.effect("Binary numbers across chunk boundaries", () => {
    const grammars: ReadonlyArray<Parser.Parser<any, any, never, Uint8Array>> = [
      Parser.repeat(Binary.beU32),
      Parser.repeat(Parser.seq(Binary.u8, Binary.leU16, Binary.beF64)),
      Parser.terminated(Parser.repeat(Binary.leI24), Parser.eof)
    ]
    const random = rng(13)
    return Effect.forEach(
      grammars,
      (grammar) =>
        sameAll(
          grammar,
          globalThis.Array.from({ length: 60 }, () =>
            Uint8Array.from({ length: Math.floor(random() * 40) }, () => Math.floor(random() * 256))
          )
        ),
      { concurrency: 1, discard: true }
    )
  })

  it.effect("objects built directly resume with their entries", () => {
    const entry = Parser.seq(Token.oneOf("ab1"), Parser.opt(Token.literal("n")))
    const plain = Parser.fromEntries(Parser.separated(entry, Token.literal(";")))
    const proto = Parser.fromEntries(
      Parser.repeat(
        Parser.seq(
          Parser.alt(Token.literal("p").pipe(Parser.as("__proto__")), Token.oneOf("ab1")),
          Parser.opt(Token.literal("n"))
        )
      )
    )
    const objects = Parser.fromEntries(
      // SAFETY: a deliberate type lie: the keys are tuples, not property
      // keys; `fromEntries` converts them, as `Object.fromEntries` does,
      // once every entry is parsed, so a checkpoint holds the deferred ones.
      Parser.separated(
        Parser.seq(Parser.seq(Token.oneOf("ab1")), Parser.opt(Token.literal("n"))),
        Token.literal(";")
      ) as Parser.Parser<Array<[any, unknown]>>
    )
    const lists = ["a;bn;1", "an;b;1n;a;b", "1;an;b;bn;1;a;a"]
    const runs = ["abn1", "pnap1bpn", "anbnpp1an"]
    return Effect.andThen(
      Effect.forEach(lists, (input, index) => Effect.andThen(same(plain, input, index), same(objects, input, index)), {
        concurrency: 1,
        discard: true
      }),
      sameAll(proto, runs)
    )
  })

  it.effect("withFastPath defers at the end of a partial input", () => {
    const grammar = Parser.terminated(Token.takeWhile("a", { min: 1 }), Token.literal("b"))
    const parser = Parser.repeat(Parser.withFastPath(grammar, runOfAs))
    return sameAll(parser, ["ab", "aabab", "aaaab" + "ab".repeat(20), "aba", "b"])
  })

  it.effect("takeTill searches across chunk boundaries", () => {
    const quoted = Parser.repeat(
      Parser.terminated(
        Parser.delimited(Token.literal('"'), Token.takeTill('"'), Token.literal('"')),
        Token.takeWhile(",\n", { min: 1 })
      )
    )
    const plain = Parser.repeat(Parser.terminated(Token.takeTill(",\r\n", { min: 1 }), Token.literal(",")))
    const callback = (count: number) => "ab😀".repeat(count).slice(0, count)
    return Effect.forEach(
      [0, 1, 7, 8, 9, 16, 17, 200],
      (count, index) =>
        Effect.all(
          [
            same(quoted, `"${callback(count)}","${callback(count)}"\n"${callback(count)}",`, index),
            same(quoted, `"${callback(count)}","${callback(count)}`, index),
            same(plain, `${callback(count)},${callback(count)},${callback(count)}`, index)
          ],
          { concurrency: 1, discard: true }
        ),
      { concurrency: 1, discard: true }
    )
  })

  it("scans resume where they ran out of input", () => {
    // Every chunking (chunks of one unit included) splits the runs at every
    // offset: inside a UTF-8 sequence or a surrogate pair, and through a delimiter
    const callback = (count: number) => "aé😀b".repeat(count).slice(0, count)
    const field = (tag: string, scan: Parser.Parser<string>) => Parser.preceded(Token.literal(tag), scan)
    const tokens = Parser.repeat(
      Parser.alt(
        field("w", Token.takeWhile([Token.range("a", "z"), "é", "😀"], { min: 2, max: 9 })),
        field("t", Parser.terminated(Token.takeTill(";"), Token.literal(";"))),
        field("u", Parser.terminated(Token.takeUntil("-->"), Token.literal("-->"))),
        field("y", Parser.terminated(Token.takeUntilAny(["::", "!!"]), Token.rest)),
        field("l", Parser.terminated(Ascii.tillLineEnding, Ascii.lineEnding))
      )
    )
    const inputs = [0, 1, 2, 5, 9, 10, 40].flatMap((count) => [
      `w${callback(count)}t${callback(count)};u${callback(count)}--${callback(count)}-->l${callback(count)}\r\n`,
      `t${callback(count)}`,
      `u${callback(count)}--`,
      `y${callback(count)}:${callback(count)}!!${callback(count)}`,
      `l${callback(count)}\r`,
      `w${callback(count)}`
    ])
    inputs.forEach((input, index) => same(tokens, input, index))
    const encodings: ReadonlyArray<Text.TextParsers<any>> = [Text.string, Text.utf8, Text.utf16le]
    encodings.forEach((encoding) => {
      const text = Parser.repeat(
        Parser.alt(
          Parser.preceded(
            encoding.literal("w"),
            encoding.takeWhile([Token.range("a", "z"), "é", "😀"], { min: 2, max: 9 })
          ),
          Parser.preceded(encoding.literal("t"), Parser.terminated(encoding.takeTill(";"), encoding.literal(";"))),
          Parser.preceded(encoding.literal("u"), Parser.terminated(encoding.takeUntil("-->"), encoding.literal("-->"))),
          Parser.preceded(encoding.literal("l"), Parser.terminated(encoding.tillLineEnding, encoding.lineEnding))
        )
      )
      inputs.forEach((input, index) => same(text, encoding.encoding.encode(input.replace(/^y.*/, "t;")), index))
    })
  })

  // The total is asserted after every test in this block has run, so the
  // check holds whatever order the tests run in. A thrown tagged error
  // rather than an expect: expects belong to test blocks.
  class SplitsCollapsed extends Schema.TaggedError<SplitsCollapsed, { readonly SplitsCollapsed: unique symbol }>()(
    "SplitsCollapsed",
    { checked: Schema.Int }
  ) {
    override get message(): string {
      return `only ${this.checked} splits checked; the split-point coverage collapsed`
    }
  }
  afterAll(() => {
    if (checked <= 15000) throw new SplitsCollapsed({ checked })
  })
})

describe("incremental parsing", () => {
  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "does not parse elements again when more input arrives (%s)",
    (backend) =>
      Effect.gen(function* () {
        let parsed = 0
        const element = Ascii.decUint.pipe(Parser.tap(() => parsed++))
        const list = Parser.delimited(
          Token.literal("["),
          Parser.separated(element, Token.literal(",")),
          Token.literal("]")
        )
        if (backend !== "interpreted") Compiler[backend](list)
        const doc = `[${globalThis.Array.from({ length: 2000 }, (_, index) => index).join(",")}]`
        const chunks = split(doc, rng(1), 16)
        expect(yield* Stream.fromIterable(chunks).pipe(ParserStream.parseAll(list))).toHaveLength(2000)
        // Each element is parsed about once, not once per chunk
        expect(chunks.length).toBeGreaterThan(500)
        expect(parsed).toBeLessThan(2000 * 1.5)
        if (backend !== "interpreted")
          assert.strictEqual(Registry.compiled(list, 0, true)?.backend, backend === "wasm" ? "jit" : backend)
      })
  )

  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "parses an input that arrives in one chunk once (%s)",
    (backend) =>
      Effect.gen(function* () {
        let parsed = 0
        const element = Ascii.decUint.pipe(Parser.tap(() => parsed++))
        // The list completes without resuming, then the trailing spaces run out
        // of input: a partial attempt would keep no checkpoint for the list
        const doc = Parser.terminated(
          Parser.delimited(Token.literal("["), Parser.separated(element, Token.literal(",")), Token.literal("]")),
          Ascii.multispace0
        )
        if (backend !== "interpreted") Compiler[backend](doc)
        const input = `[${globalThis.Array.from({ length: 100 }, (_, index) => index).join(",")}]  `
        expect(yield* Stream.make(input).pipe(ParserStream.parseAll(doc))).toHaveLength(100)
        expect(parsed).toBe(100)
      })
  )

  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "resumes long strings where they stopped (%s)",
    (backend) =>
      Effect.gen(function* () {
        let segments = 0
        const normal = Text.utf8.takeTill('\\"', { min: 1 }).pipe(Parser.tap(() => segments++))
        const string = Parser.delimited(
          Text.utf8.literal('"'),
          Text.utf8.escaped(normal, "\\", Text.utf8.oneOf('\\"')),
          Text.utf8.literal('"')
        )
        if (backend !== "interpreted") Compiler[backend](string)
        const text = globalThis.Array.from({ length: 500 }, (_, index) => `segment ${index}\\"`).join("")
        const bytes = new TextEncoder().encode(`"${text}"`)
        const chunks = split(bytes, rng(2), 32)
        const value = yield* Stream.fromIterable(chunks).pipe(ParserStream.parseAll(string))
        expect(value).toBe(text.replaceAll('\\"', '"'))
        expect(segments).toBeLessThan(500 * 1.5 + chunks.length)
      })
  )

  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)("resumes long raw escaped text (%s)", (backend) =>
    Effect.gen(function* () {
      let segments = 0
      const normal = Text.utf8.takeTill('\\"', { min: 1 }).pipe(Parser.tap(() => segments++))
      const string = Parser.delimited(
        Text.utf8.literal('"'),
        Text.utf8.takeEscaped(normal, "\\", Text.utf8.oneOf('\\"')),
        Text.utf8.literal('"')
      )
      if (backend !== "interpreted") Compiler[backend](string)
      const text = globalThis.Array.from({ length: 500 }, (_, index) => `segment ${index}\\"`).join("")
      const bytes = new TextEncoder().encode(`"${text}"`)
      const chunks = split(bytes, rng(3), 32)
      const value = yield* Stream.fromIterable(chunks).pipe(ParserStream.parseAll(string))
      expect(value).toBe(text)
      expect(segments).toBeLessThan(500 * 1.5 + chunks.length)
    })
  )

  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)("reads a long scan once (%s)", (backend) =>
    Effect.gen(function* () {
      // Code points above the compilers' tables, so the compiled scans call the predicate too
      let reads = 0
      const text = Text.utf8.takeWhile((character: string) => {
        reads++
        return character !== "\n"
      })
      const value = Parser.terminated(text, Text.utf8.literal("\n"))
      if (backend !== "interpreted") Compiler[backend](value)
      const count = 100_000
      const bytes = new TextEncoder().encode(`${"é".repeat(count)}\n`)
      const chunks = split(bytes, rng(4), 1024)
      const all = yield* Stream.fromIterable(chunks).pipe(ParserStream.parseAll(value))
      expect(all).toHaveLength(count)
      // The first attempt of a compiled scan reads its run twice, compiled and then interpreted
      expect(reads).toBeLessThan(count * 1.5)
      reads = 0
      const many = yield* Stream.fromIterable(chunks).pipe(ParserStream.parseMany(value), Stream.runCollect)
      expect(many).toEqual([all])
      expect(reads).toBeLessThan(count * 1.5)
    })
  )

  it.effect.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "a search that ran out of input finds a literal split across chunks (%s)",
    (backend) =>
      Effect.gen(function* () {
        const comment = Parser.delimited(Token.literal("<!--"), Token.takeUntil("-->"), Token.literal("-->"))
        if (backend !== "interpreted") Compiler[backend](comment)
        const body = "x-".repeat(5000)
        const parts = ["<!--" + body, "-", "-", ">"]
        // Every chunk ends inside the delimiter or right before it
        const splits = Array.map(parts, (_, cut) =>
          Array.filter(
            [parts.slice(0, cut + 1).join(""), parts.slice(cut + 1).join("")],
            (character) => character !== ""
          )
        )
        const values = yield* Effect.forEach(
          splits,
          (chunks) => Stream.fromIterable(chunks).pipe(ParserStream.parseAll(comment)),
          { concurrency: 1 }
        )
        expect(values).toEqual(Array.map(splits, () => body))
      })
  )

  // Live: the stream is fed while the parse runs.
  it.live("parses chunks as they arrive", () =>
    Effect.gen(function* () {
      let parsed = 0
      let onSixth!: () => void
      const sixth = new Promise<void>((resolve) => {
        onSixth = resolve
      })
      const element = Text.utf8.decUint.pipe(
        Parser.tap(() => {
          if (++parsed === 6) onSixth()
        })
      )
      const list = Parser.separated(element, Text.utf8.literal(","))
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start: (defaultController) => void (controller = defaultController)
      })
      const result = yield* Effect.forkChild(ParserStream.parseReadable(body, list))
      const encode = (text: string) => new TextEncoder().encode(text)
      controller.enqueue(encode("1,2,3,"))
      controller.enqueue(encode("4,5,6,7"))
      // The elements received so far are parsed before the stream ends: wait
      // for the sixth, whenever the parse fiber gets to it, not a fixed time
      yield* Effect.tryPromise(() => sixth).pipe(Effect.timeout("5 seconds"))
      expect(parsed).toBeGreaterThanOrEqual(6)
      controller.enqueue(encode("8,9"))
      controller.close()
      expect(yield* Fiber.join(result)).toEqual([1, 2, 3, 4, 5, 6, 78, 9])
    })
  )
})

describe("chunk input kinds", () => {
  it.effect("parseMany and parseAll reject a chunk of a different kind", () =>
    Effect.gen(function* () {
      const parser = Token.restOf<Input.Input>()
      const cases: ReadonlyArray<{
        readonly chunks: ReadonlyArray<Input.Input>
        readonly expected: "string" | "bytes" | "array"
        readonly actual: "string" | "bytes" | "array"
      }> = [
        { chunks: ["a", new Uint8Array([98])], expected: "string", actual: "bytes" },
        { chunks: [new Uint8Array([97]), []], expected: "bytes", actual: "array" },
        { chunks: [[1], ""], expected: "array", actual: "string" }
      ]
      yield* Effect.forEach(
        cases,
        ({ chunks, expected, actual }) =>
          Effect.gen(function* () {
            const many = yield* Effect.flip(
              Stream.fromIterable(chunks).pipe(ParserStream.parseMany(parser), Stream.runCollect)
            )
            assert(Predicate.isTagged(many, "ChunkKindError"))
            expect(many).toMatchObject({ expected, actual })

            const all = yield* Effect.flip(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(parser)))
            assert(Predicate.isTagged(all, "ChunkKindError"))
            expect(all).toMatchObject({ expected, actual })
          }),
        { concurrency: 1, discard: true }
      )
    })
  )
})

describe("parseReadable and parseResponse", () => {
  const json = jsonGrammar(Text.utf8)
  const doc = { a: [1, 2.5, "é😀"], b: { c: null, d: true } }

  it.effect("parses a fetch Response body", () =>
    Effect.gen(function* () {
      const response = new Response(Formatter.formatJson(doc))

      expect(yield* ParserStream.parseResponse(response, json)).toEqual(doc)
      expect(yield* ParserStream.parseResponse(json)(new Response("[1]"))).toEqual([1])
    })
  )

  it.effect("parses a response without a body as empty input", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.result(ParserStream.parseResponse(new Response(null), json))
      expect(Result.isFailure(exit) && exit.failure._tag).toBe("ParseError")
      expect(yield* ParserStream.parseResponse(new Response(null), Text.utf8.rest)).toBe("")
    })
  )

  it.effect("reports the same errors as Parser.parse", () =>
    Effect.gen(function* () {
      const text = '{"a": [1,, 2]}'
      const exit = yield* Effect.result(ParserStream.parseResponse(new Response(text), json))
      const direct = Parser.parse(json, new TextEncoder().encode(text))
      expect(outcome(exit)).toEqual(outcome(direct))
    })
  )

  it.effect("fails with a ReadError when the stream fails", () =>
    Effect.gen(function* () {
      const body = new ReadableStream<Uint8Array>({
        // How `fetch` reports a dropped connection
        pull: (defaultController) => defaultController.error(new TypeError("connection reset"))
      })
      const exit = yield* Effect.result(ParserStream.parseReadable(body, json))
      expect(Result.isFailure(exit) && exit.failure._tag).toBe("ReadError")
    })
  )
})

describe("buffer limits and linear re-parsing", () => {
  const line = Parser.terminated(Token.takeTill("\n"), Token.literal("\n"))
  const byteLine = Parser.terminated(Text.utf8.takeTill("\n"), Text.utf8.literal("\n"))
  const encode = (text: string) => new TextEncoder().encode(text)

  it.effect("parseMany fails with a BufferLimitError when an unfinished value outgrows the limit", () =>
    Effect.gen(function* () {
      const chunks = Array.replicate("x".repeat(10), 20)
      const error = yield* Effect.flip(
        Stream.fromIterable(chunks).pipe(ParserStream.parseMany(line, { maxBufferSize: 64 }), Stream.runCollect)
      )
      assert(Predicate.isTagged(error, "BufferLimitError"))
      expect(error.limit).toBe(64)
      expect(error.size).toBe(70)
      expect(error.message).toBe("the input is larger than maxBufferSize: 70 tokens, limit 64")
      // Nothing of the input is attached to it
      expect("input" in error).toBe(false)
      const bytes = yield* Effect.flip(
        Stream.fromIterable(chunks.map(encode)).pipe(
          ParserStream.parseMany(byteLine, { maxBufferSize: 64 }),
          Stream.runCollect
        )
      )
      expect(bytes._tag).toBe("BufferLimitError")
    })
  )

  it.effect("parseMany counts only what no value consumes: a large chunk of small records passes", () =>
    Effect.gen(function* () {
      const chunk = "ab\n".repeat(1000)
      const out = yield* Stream.make(chunk, chunk).pipe(
        ParserStream.parseMany(line, { maxBufferSize: 8 }),
        Stream.runCollect
      )
      expect(out).toHaveLength(2000)
      // A value of exactly the limit is not over it
      const exact = yield* Stream.make("abcd", "efg", "\n").pipe(
        ParserStream.parseMany(line, { maxBufferSize: 8 }),
        Stream.runCollect
      )
      expect(exact).toEqual(["abcdefg"])
    })
  )

  it.effect("parseAll, parseReadable and parseResponse count the whole input", () =>
    Effect.gen(function* () {
      const all = yield* Effect.flip(
        Stream.make("ab\n", "cd\n", "ef\n").pipe(ParserStream.parseAll(Parser.repeat(line), { maxBufferSize: 8 }))
      )
      assert(Predicate.isTagged(all, "BufferLimitError"))
      expect(all).toMatchObject({ limit: 8, size: 9 })
      expect(
        yield* Stream.make("ab\n", "cd\n", "ef\n").pipe(
          ParserStream.parseAll(Parser.repeat(line), { maxBufferSize: 9 })
        )
      ).toEqual(["ab", "cd", "ef"])
      const body = () => new Response("ab\ncd\nef\n").body ?? assert.fail("no body")
      const readable = yield* Effect.flip(
        ParserStream.parseReadable(body(), Parser.repeat(byteLine), { maxBufferSize: 8 })
      )
      expect(readable._tag).toBe("BufferLimitError")
      expect(yield* ParserStream.parseReadable(Parser.repeat(byteLine), { maxBufferSize: 9 })(body())).toEqual([
        "ab",
        "cd",
        "ef"
      ])
      expect(
        yield* ParserStream.parseResponse(Parser.repeat(byteLine), { maxBufferSize: 9 })(new Response("ab\ncd\nef\n"))
      ).toEqual(["ab", "cd", "ef"])
    })
  )

  it.effect("parseResponse fails on a Content-Length over the limit before reading the body", () =>
    Effect.gen(function* () {
      const response = new Response("ab\n", { headers: { "content-length": "1000000" } })
      const error = yield* Effect.flip(
        ParserStream.parseResponse(response, Parser.repeat(byteLine), { maxBufferSize: 1024 })
      )
      assert(Predicate.isTagged(error, "BufferLimitError"))
      expect(error).toMatchObject({ limit: 1024, size: 1_000_000 })
      expect(response.bodyUsed).toBe(false)
      // A length that is absent, malformed or of an encoded body decides nothing: the bytes read do
      const headers = [{}, { "content-length": "many" }, { "content-length": "1000000", "content-encoding": "gzip" }]
      const parsed = yield* Effect.forEach(
        headers,
        (h) =>
          ParserStream.parseResponse(new Response("ab\n", { headers: h }), Parser.repeat(byteLine), {
            maxBufferSize: 1024
          }),
        { concurrency: 1 }
      )
      expect(parsed).toEqual([["ab"], ["ab"], ["ab"]])
      const lying = yield* Effect.flip(
        ParserStream.parseResponse(
          new Response("ab\ncd\nef\n", { headers: { "content-length": "1" } }),
          Parser.repeat(byteLine),
          {
            maxBufferSize: 8
          }
        )
      )
      expect(lying._tag).toBe("BufferLimitError")
    })
  )

  it.effect("rejects a limit that is not a positive number", () =>
    Effect.gen(function* () {
      ;[0, -1, Number.NaN].forEach((maxBufferSize) => {
        expect(() => ParserStream.parseMany(Stream.make("a\n"), line, { maxBufferSize })).toThrow(RangeError)
        expect(() => ParserStream.parseAll(Stream.make("a\n"), line, { maxBufferSize })).toThrow(RangeError)
        expect(() => ParserStream.parseResponse(new Response("a\n"), byteLine, { maxBufferSize })).toThrow(RangeError)
      })
      expect(
        yield* Stream.make("a\n").pipe(ParserStream.parseMany(line, { maxBufferSize: Infinity }), Stream.runCollect)
      ).toEqual(["a"])
    })
  )

  it.effect.each([
    ["string", (text: string): string | Uint8Array => text],
    ["bytes", (text: string): string | Uint8Array => encode(text)]
  ] as const)("a value that never completes is re-parsed in linear time (%s)", ([kind, make]) =>
    Effect.gen(function* () {
      // 2 MiB in 1 KiB chunks with no newline took 10 s: every chunk parsed the value again from its start
      let scanned = 0
      const scan = (current: string | number) => {
        scanned++
        return current !== "\n"
      }
      const counting =
        kind === "string"
          ? Parser.terminated(Token.takeWhile(scan), Token.literal("\n"))
          : Parser.terminated(Text.utf8.takeWhile(scan), Text.utf8.literal("\n"))
      const chunk = make("x".repeat(1024))
      const chunks: Array<string | Uint8Array> = Array.replicate(chunk, 2048)
      chunks.push(make("\n"))
      // SAFETY: the chunks are all strings or all `Uint8Array`s, matching the parser given with them
      const out = yield* Stream.fromIterable(chunks).pipe(
        ParserStream.parseMany(counting as Parser.Parser<string, never, never, any>),
        Stream.runCollect
      )
      // Each token is scanned once, however many chunks it arrived in; a value
      // re-parsed from its start on every chunk would scan them ~2048 times over
      expect(scanned).toBeLessThan(2 * (2048 * 1024 + 1))
      expect(out).toHaveLength(1)
      expect(out[0]).toHaveLength(2048 * 1024)
    })
  )

  it.effect("a value of bytes of any size is emitted as soon as its last chunk arrives", () =>
    Effect.gen(function* () {
      const chunks = Stream.concat(
        Stream.make(encode("x".repeat(200_000)), encode("yz"), encode("\n"), encode("next")),
        Stream.never
      )
      const out = yield* chunks.pipe(ParserStream.parseMany(byteLine), Stream.take(1), Stream.runCollect)
      expect(out).toHaveLength(1)
      expect(out[0]).toHaveLength(200_002)
    })
  )

  it.effect("parseMany resumes scans the same, chunked or whole", () =>
    Effect.gen(function* () {
      const record = Parser.terminated(
        Parser.separated(Text.utf8.takeTill(",\n"), Text.utf8.literal(",")),
        Text.utf8.literal("\n")
      )
      const callback = (count: number) => "aé😀b".repeat(count).slice(0, count)
      const whole = encode(
        [0, 1, 3, 70, 900].map((count) => `${callback(count)},${callback(count + 1)},\n`).join("") + `${callback(50)}\n`
      )
      const expected = outcome(Parser.parse(Parser.repeat(record), whole))
      const cases = Array.flatMap(variants(record), (variant, index) =>
        Array.map([1, 3, 64, 4096], (max) => ({ v: variant, i: index, max }))
      )
      yield* Effect.forEach(
        cases,
        ({ i: index, max, v: parser }) =>
          Stream.fromIterable(split(whole, rng(max), max)).pipe(
            ParserStream.parseMany(parser),
            Stream.runCollect,
            Effect.map((out) =>
              expect({ ok: true, value: out }, `variant ${index}, chunks of up to ${max}`).toEqual(expected)
            )
          ),
        { concurrency: 1 }
      )
    })
  )

  it.effect("a value up to 64 KiB is emitted as soon as its last chunk arrives", () =>
    Effect.gen(function* () {
      // The stream never ends: only the chunks themselves can produce the value
      const chunks = Stream.concat(Stream.make("x".repeat(60_000), "yz", "\n", "next"), Stream.never)
      const out = yield* chunks.pipe(ParserStream.parseMany(line), Stream.take(1), Stream.runCollect)
      expect(out).toHaveLength(1)
      expect(out[0]).toHaveLength(60_002)
    })
  )

  it.effect("values parsed from bytes stay intact as later chunks are buffered", () => {
    const frame = Binary.lengthTake(Binary.u8)
    const random = rng(7)
    const whole = new Uint8Array(8000)
    const fill = (index: number): void => {
      if (index >= whole.length) return
      const smallest = Math.min(Math.floor(random() * 200), whole.length - index - 1)
      whole[index] = smallest
      whole.fill(1 + Math.floor(random() * 250), index + 1, index + 1 + smallest)
      fill(index + 1 + smallest)
    }
    fill(0)
    const expected = Parser.parseSync(Parser.repeat(frame), whole).map((frame) => frame.slice())
    return Effect.forEach(
      [3, 7, 64, 1000, 5000],
      (max) =>
        Effect.map(
          Stream.fromIterable(split(whole, random, max)).pipe(ParserStream.parseMany(frame), Stream.runCollect),
          (out) => expect(out, `chunks of up to ${max}`).toEqual(expected)
        ),
      { concurrency: 1, discard: true }
    )
  })

  it.effect("parseMany over arrays of tokens", () =>
    Effect.gen(function* () {
      const pair = Token.take<ReadonlyArray<number>>(2)
      const out = yield* Stream.make([1], [2, 3], [4, 5, 6], [7, 8]).pipe(
        ParserStream.parseMany(pair),
        Stream.runCollect
      )
      expect(out).toEqual([
        [1, 2],
        [3, 4],
        [5, 6],
        [7, 8]
      ])
    })
  )
})

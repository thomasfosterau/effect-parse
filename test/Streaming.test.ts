/**
 * Incremental (streaming) parsing: parsing a stream of chunks must give
 * exactly the result of parsing the whole input at once, however it is
 * split, while parsing as the chunks arrive.
 */
import * as Arr from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Effect from "effect/Effect"
import * as Formatter from "effect/Formatter"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { assert, describe, expect, it } from "vite-plus/test"
import * as Arithmetic from "../examples/arithmetic.js"
import * as Http from "../examples/http.js"
import * as Ini from "../examples/ini.js"
import * as Json from "../examples/json.js"
import * as JsonFast from "../examples/json-fast.js"
import { jsonGrammar } from "../examples/json-text.js"
import * as Sexpr from "../examples/sexpr.js"
import type { Input } from "../src/index.js"
import { Ascii, Binary, Compiler, Encoding, Expression, Parser, ParserStream, Text, Token } from "../src/index.js"
import * as Registry from "../src/internal/compiler/registry.js"
import { mutations, randomJson, rng } from "./generators.js"
import { runOfAs } from "./utils.js"

const errorFields = (e: any) => ({
  offset: e.offset,
  kind: e.kind,
  mode: e.mode,
  expected: e.expected,
  context: e.context,
  cause: e.cause,
  message: e.message
})

const outcome = (r: Result.Result<unknown, any>) =>
  Result.isSuccess(r) ? { ok: true, value: r.success } : { ok: false, error: errorFields(r.failure) }

/** Splits an input into chunks of random sizes (at most `max`). */
const split = <I extends string | Uint8Array>(input: I, random: () => number, max: number): Array<I> => {
  const out: Array<I> = []
  const take = (i: number): Array<I> => {
    if (i >= input.length) return out
    const n = 1 + Math.floor(random() * max)
    // SAFETY: a slice of a string is a string and of a `Uint8Array` a
    // `Uint8Array`, so it has the input's type.
    out.push(input.slice(i, i + n) as I)
    return take(i + n)
  }
  return take(0)
}

const streamed = (
  p: Parser.Parser<any, any, never, any>,
  chunks: ReadonlyArray<string | Uint8Array>,
  empty?: Input.Input
) => Effect.runSync(Effect.result(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(p, { empty }))))

let checked = 0

const twins = new WeakMap<Parser.Parser.Any, ReadonlyArray<Parser.Parser.Any>>()

/** The parser itself (interpreted) and compiled twins of it, one per backend. */
const variants = <P extends Parser.Parser.Any>(p: P): ReadonlyArray<P> => {
  let v = twins.get(p)
  if (v === undefined) {
    v = [p, ...(["closure", "jit", "wasm"] as const).map((backend) => Compiler[backend](Parser.named(p, "twin")))]
    twins.set(p, v)
  }
  // SAFETY: each variant is `p` or `Compiler[backend](Parser.named(p, …))`,
  // which has `p`'s type; only the cache erases it to `Parser.Any`.
  return v as ReadonlyArray<P>
}

/** Checks that streaming `input` in chunks gives the result of parsing it whole, interpreted and compiled. */
const same = <I extends string | Uint8Array>(p: Parser.Parser<any, any, never, I>, input: I, seed: number): void => {
  const expected = outcome(Parser.parse(p, input))
  const random = rng(seed)
  const empty = Predicate.isString(input) ? "" : new Uint8Array(0)
  ;[1, 3, 17, 4096].forEach((max) => {
    const chunks = split(input, random, max)
    variants(p).forEach((v, i) => {
      expect(outcome(streamed(v, chunks, empty)), `variant ${i}, chunks of up to ${max}`).toEqual(expected)
      checked++
    })
  })
}

const jsonDocs = (() => {
  const random = rng(5)
  const docs = Array.from({ length: 30 }, () => ` ${randomJson(random)} `)
  docs.push("[1,,2]", '{"a": "unterminated}', '"\\x"', "", " ", "[", '{"a" 1}', "[1] x", '"\\ud800\\u0041"')
  return [...docs, ...docs.slice(0, 12).flatMap((d, i) => mutations(d, '{}[],:"\\0123456789.e-tfnul é😀', 10, i))]
})()

describe("streaming parses", () => {
  it("json (Token/Ascii) on strings", () => {
    jsonDocs.forEach((doc, i) => same(Json.json, doc, i))
  })

  it.each<[name: string, T: Text.TextParsers<any>]>([
    ["Text.string", Text.string],
    ["Text.utf8", Text.utf8],
    ["Text.utf16le", Text.utf16le]
  ])("json-text with %s", (_, T) => {
    const p = jsonGrammar(T)
    jsonDocs.forEach((doc, i) => same(p, T.encoding.encode(doc), i))
  })

  it.each<[name: string, T: Text.TextParsers<any>]>([
    ["Text.string", Text.string],
    ["Text.utf8", Text.utf8]
  ])("json-fast with %s (objects built with fromEntries)", (_, T) => {
    const p = JsonFast.jsonGrammar(T)
    const keys = ['{"__proto__": 1, "a": [2], "1": 3, "a": 4}', '{"b": {"__proto__": {"0": null}}, "2": 0, "c": 1}']
    ;[...jsonDocs, ...keys].forEach((doc, i) => same(p, T.encoding.encode(doc), i))
  })

  it("json-text on malformed bytes", () => {
    const p = jsonGrammar(Text.utf8)
    const random = rng(8)
    const base = Encoding.utf8.encode('["aé😀", {"k": "v\\n"}, 12, [true]]')
    Array.from({ length: 100 }).forEach((_, i) => {
      const bytes = base.slice()
      bytes[Math.floor(random() * bytes.length)] = [0x80, 0xc3, 0xf0, 0xff, 0x22, 0x5c][i % 6]
      same(p, bytes, i)
    })
  })

  it("the other examples", () => {
    const ini = "[owner]\nname=John Doe\norganization=Acme\n\n[database]\nserver=192.0.2.62\nport=143\n"
    ;[ini, ...mutations(ini, "[]=\n ab", 40, 3)].forEach((input, i) => same(Ini.ini, input, i))
    const http = "GET /index.html HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\n continued\r\n\r\n"
    ;[http, ...mutations(http, "\r\n :/GE", 40, 4)].forEach((input, i) => {
      same(Http.request, new TextEncoder().encode(input), i)
    })
    const sums = ["1 + 2*3 - 4 / 2", " 2* (  3 + 4 ) ", "1 +", "(1 + 2"]
    ;[...sums, ...sums.flatMap((d, j) => mutations(d, "0123456789+-*/() ", 10, j))].forEach((input, i) => {
      same(Arithmetic.evaluate, input, i)
      same(Sexpr.program, `(+ ${input.replace(/[^0-9 ]/g, " ")})`, i)
    })
  })

  it("repetitions of every kind", () => {
    const a = Token.literal("a")
    const b = Token.literal("b")
    const grammars: ReadonlyArray<Parser.Parser<any, any, never, string>> = [
      Parser.repeat(Parser.alt(Token.literal("ab"), a)),
      Parser.fold(Parser.alt(a, b), { init: () => "", f: (acc, x) => acc + x }),
      Parser.fold(Parser.alt(a, b), { init: () => "", f: (acc, x) => acc + x, while: (acc) => acc.length < 4 }),
      Parser.separated(Parser.repeat(a, { min: 1 }), b, { min: 2, max: 5 }),
      Parser.separatedFoldl1(Ascii.digit1, Token.literal("+"), (l, _, r) => `(${l}+${r})`),
      Parser.terminated(Ascii.escaped(Token.takeTill('\\"'), "\\", Token.oneOf('\\"n')), Token.literal('"')),
      Parser.terminated(Ascii.takeEscaped(Ascii.alpha1, "\\", Token.oneOf("an")), Token.literal(";")),
      Parser.repeat(Parser.separated(a, b), { min: 1, max: 3 }),
      // Repetitions of a character set whose values are unused scan as runs
      Parser.taken(
        Parser.repeat(Parser.alt(Token.oneOf("ab"), Parser.seq(Token.literal("\\"), Token.any)), { min: 1 })
      ),
      Parser.terminated(Parser.taken(Parser.repeat(Token.oneOf("ab"), { min: 1, max: 4 })), Token.literal(";")),
      Parser.repeat(
        Parser.seqWith([a, Parser.mapSpan(Parser.repeat(b), (bs, s, e) => e - s - bs.length)], (x, n) => x + n)
      ),
      Parser.repeat(Parser.preceded(Parser.quiet(Parser.repeat(Parser.alt(b, Token.literal("c")))), a)),
      Parser.alt(Parser.seq(Parser.repeat(a), b), Parser.seq(Parser.repeat(a), Token.literal("c"))),
      // Objects built directly: a checkpoint holds the object so far and its deferred keys
      Parser.fromEntries(
        Parser.separated(
          Parser.separatedPair(Token.oneOf("ab1"), Token.literal("+"), Parser.opt(Token.literal("n"))),
          Token.literal(";")
        )
      ),
      Parser.fromEntries(
        Parser.repeat(
          Parser.seq(Parser.alt(a.pipe(Parser.as("__proto__")), Token.oneOf("b1")), Parser.opt(Token.literal("n"))),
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
        Parser.alt(Parser.alt(Token.literal("ab"), b, Token.literal("c")), Token.literal("+"), Ascii.digit1)
      ),
      // Branches led by a lookahead are dispatched on what follows it
      Parser.repeat(
        Parser.alt(
          Parser.preceded(Parser.not(Token.literal("ab")), Token.literal("a+")),
          Parser.preceded(Parser.not(Parser.preceded(b, Parser.cut(Token.literal("c")))), b),
          Parser.seq(Parser.not(Token.literal("1")), a),
          Token.oneOf("1;")
        )
      ),
      Parser.repeat(Parser.permutation(Parser.alt(Token.literal("ab"), b), Parser.alt(a, Token.literal("c")))),
      Expression.make({
        operand: Parser.alt(Ascii.digit1, Token.literal("ab")),
        operators: [
          Expression.prefix(Parser.alt(Token.literal("+"), Token.literal("n")), 3, (_, x) => `-${x}`),
          Expression.postfix(Token.literal(";"), 4, (x) => `${x};`),
          Expression.infixLeft(Parser.alt(a, Token.literal("+")), 1, (l, _, r) => `(${l}+${r})`),
          Expression.infixLeft(Parser.alt(b, Token.literal("c")), 2, (l, _, r) => `(${l}*${r})`)
        ]
      })
    ]
    const random = rng(9)
    const alphabet = 'ab+1\\"n;c'
    grammars.forEach((p) => {
      Array.from({ length: 300 }).forEach((_, i) => {
        const input = Array.from(
          { length: Math.floor(random() * 12) },
          () => alphabet[Math.floor(random() * alphabet.length)]
        ).join("")
        same(p, input, i)
      })
    })
  })

  it("Binary numbers across chunk boundaries", () => {
    const grammars: ReadonlyArray<Parser.Parser<any, any, never, Uint8Array>> = [
      Parser.repeat(Binary.beU32),
      Parser.repeat(Parser.seq(Binary.u8, Binary.leU16, Binary.beF64)),
      Parser.terminated(Parser.repeat(Binary.leI24), Parser.eof)
    ]
    const random = rng(13)
    grammars.forEach((p) => {
      Array.from({ length: 60 }).forEach((_, i) => {
        const input = Uint8Array.from({ length: Math.floor(random() * 40) }, () => Math.floor(random() * 256))
        same(p, input, i)
      })
    })
  })

  it("objects built directly resume with their entries", () => {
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
    lists.forEach((input, i) => {
      same(plain, input, i)
      same(objects, input, i)
    })
    runs.forEach((input, i) => same(proto, input, i))
  })

  it("withFastPath defers at the end of a partial input", () => {
    const grammar = Parser.terminated(Token.takeWhile("a", { min: 1 }), Token.literal("b"))
    const p = Parser.repeat(Parser.withFastPath(grammar, runOfAs))
    ;["ab", "aabab", "aaaab" + "ab".repeat(20), "aba", "b"].forEach((input, i) => same(p, input, i))
  })

  it("takeTill searches across chunk boundaries", () => {
    const quoted = Parser.repeat(
      Parser.terminated(
        Parser.delimited(Token.literal('"'), Token.takeTill('"'), Token.literal('"')),
        Token.takeWhile(",\n", { min: 1 })
      )
    )
    const plain = Parser.repeat(Parser.terminated(Token.takeTill(",\r\n", { min: 1 }), Token.literal(",")))
    const x = (n: number) => "ab😀".repeat(n).slice(0, n)
    ;[0, 1, 7, 8, 9, 16, 17, 200].forEach((n, i) => {
      same(quoted, `"${x(n)}","${x(n)}"\n"${x(n)}",`, i)
      same(quoted, `"${x(n)}","${x(n)}`, i)
      same(plain, `${x(n)},${x(n)},${x(n)}`, i)
    })
  })

  it("scans resume where they ran out of input", () => {
    // Every chunking (chunks of one unit included) splits the runs at every
    // offset: inside a UTF-8 sequence or a surrogate pair, and through a delimiter
    const x = (n: number) => "aé😀b".repeat(n).slice(0, n)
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
    const inputs = [0, 1, 2, 5, 9, 10, 40].flatMap((n) => [
      `w${x(n)}t${x(n)};u${x(n)}--${x(n)}-->l${x(n)}\r\n`,
      `t${x(n)}`,
      `u${x(n)}--`,
      `y${x(n)}:${x(n)}!!${x(n)}`,
      `l${x(n)}\r`,
      `w${x(n)}`
    ])
    inputs.forEach((input, i) => same(tokens, input, i))
    const encodings: ReadonlyArray<Text.TextParsers<any>> = [Text.string, Text.utf8, Text.utf16le]
    encodings.forEach((T) => {
      const text = Parser.repeat(
        Parser.alt(
          Parser.preceded(T.literal("w"), T.takeWhile([Token.range("a", "z"), "é", "😀"], { min: 2, max: 9 })),
          Parser.preceded(T.literal("t"), Parser.terminated(T.takeTill(";"), T.literal(";"))),
          Parser.preceded(T.literal("u"), Parser.terminated(T.takeUntil("-->"), T.literal("-->"))),
          Parser.preceded(T.literal("l"), Parser.terminated(T.tillLineEnding, T.lineEnding))
        )
      )
      inputs.forEach((input, i) => same(text, T.encoding.encode(input.replace(/^y.*/, "t;")), i))
    })
  })

  it("checked many splits", () => {
    expect(checked).toBeGreaterThan(15000)
  })
})

describe("incremental parsing", () => {
  it.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "does not parse elements again when more input arrives (%s)",
    (backend) => {
      let parsed = 0
      const element = Ascii.decUint.pipe(Parser.tap(() => parsed++))
      const list = Parser.delimited(
        Token.literal("["),
        Parser.separated(element, Token.literal(",")),
        Token.literal("]")
      )
      if (backend !== "interpreted") Compiler[backend](list)
      const doc = `[${Array.from({ length: 2000 }, (_, i) => i).join(",")}]`
      const chunks = split(doc, rng(1), 16)
      expect(Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(list)))).toHaveLength(2000)
      // Each element is parsed about once, not once per chunk
      expect(chunks.length).toBeGreaterThan(500)
      expect(parsed).toBeLessThan(2000 * 1.5)
      if (backend !== "interpreted")
        assert.strictEqual(Registry.compiled(list, 0, true)?.backend, backend === "wasm" ? "jit" : backend)
    }
  )

  it.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "parses an input that arrives in one chunk once (%s)",
    (backend) => {
      let parsed = 0
      const element = Ascii.decUint.pipe(Parser.tap(() => parsed++))
      // The list completes without resuming, then the trailing spaces run out
      // of input: a partial attempt would keep no checkpoint for the list
      const doc = Parser.terminated(
        Parser.delimited(Token.literal("["), Parser.separated(element, Token.literal(",")), Token.literal("]")),
        Ascii.multispace0
      )
      if (backend !== "interpreted") Compiler[backend](doc)
      const input = `[${Array.from({ length: 100 }, (_, i) => i).join(",")}]  `
      expect(Effect.runSync(Stream.make(input).pipe(ParserStream.parseAll(doc)))).toHaveLength(100)
      expect(parsed).toBe(100)
    }
  )

  it.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "resumes long strings where they stopped (%s)",
    (backend) => {
      let segments = 0
      const normal = Text.utf8.takeTill('\\"', { min: 1 }).pipe(Parser.tap(() => segments++))
      const string = Parser.delimited(
        Text.utf8.literal('"'),
        Text.utf8.escaped(normal, "\\", Text.utf8.oneOf('\\"')),
        Text.utf8.literal('"')
      )
      if (backend !== "interpreted") Compiler[backend](string)
      const text = Array.from({ length: 500 }, (_, i) => `segment ${i}\\"`).join("")
      const bytes = new TextEncoder().encode(`"${text}"`)
      const chunks = split(bytes, rng(2), 32)
      const value = Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(string)))
      expect(value).toBe(text.replaceAll('\\"', '"'))
      expect(segments).toBeLessThan(500 * 1.5 + chunks.length)
    }
  )

  it.each(["interpreted", "closure", "jit", "wasm"] as const)("resumes long raw escaped text (%s)", (backend) => {
    let segments = 0
    const normal = Text.utf8.takeTill('\\"', { min: 1 }).pipe(Parser.tap(() => segments++))
    const string = Parser.delimited(
      Text.utf8.literal('"'),
      Text.utf8.takeEscaped(normal, "\\", Text.utf8.oneOf('\\"')),
      Text.utf8.literal('"')
    )
    if (backend !== "interpreted") Compiler[backend](string)
    const text = Array.from({ length: 500 }, (_, i) => `segment ${i}\\"`).join("")
    const bytes = new TextEncoder().encode(`"${text}"`)
    const chunks = split(bytes, rng(3), 32)
    const value = Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(string)))
    expect(value).toBe(text)
    expect(segments).toBeLessThan(500 * 1.5 + chunks.length)
  })

  it.each(["interpreted", "closure", "jit", "wasm"] as const)("reads a long scan once (%s)", (backend) => {
    // Code points above the compilers' tables, so the compiled scans call the predicate too
    let reads = 0
    const text = Text.utf8.takeWhile((c: string) => {
      reads++
      return c !== "\n"
    })
    const value = Parser.terminated(text, Text.utf8.literal("\n"))
    if (backend !== "interpreted") Compiler[backend](value)
    const n = 100_000
    const bytes = new TextEncoder().encode(`${"é".repeat(n)}\n`)
    const chunks = split(bytes, rng(4), 1024)
    const all = Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(value)))
    expect(all).toHaveLength(n)
    // The first attempt of a compiled scan reads its run twice, compiled and then interpreted
    expect(reads).toBeLessThan(n * 1.5)
    reads = 0
    const many = Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseMany(value), Stream.runCollect))
    expect(many).toEqual([all])
    expect(reads).toBeLessThan(n * 1.5)
  })

  it.each(["interpreted", "closure", "jit", "wasm"] as const)(
    "a search that ran out of input finds a literal split across chunks (%s)",
    (backend) => {
      const comment = Parser.delimited(Token.literal("<!--"), Token.takeUntil("-->"), Token.literal("-->"))
      if (backend !== "interpreted") Compiler[backend](comment)
      const body = "x-".repeat(5000)
      // Every chunk ends inside the delimiter or right before it
      ;["<!--" + body, "-", "-", ">"].forEach((_, cut, parts) => {
        const chunks = [parts.slice(0, cut + 1).join(""), parts.slice(cut + 1).join("")].filter((c) => c !== "")
        expect(Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(comment)))).toBe(body)
      })
    }
  )

  it("parses chunks as they arrive", async () => {
    let parsed = 0
    const element = Text.utf8.decUint.pipe(Parser.tap(() => parsed++))
    const list = Parser.separated(element, Text.utf8.literal(","))
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
    const result = Effect.runPromise(ParserStream.parseReadable(body, list))
    const encode = (s: string) => new TextEncoder().encode(s)
    controller.enqueue(encode("1,2,3,"))
    controller.enqueue(encode("4,5,6,7"))
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The elements received so far were parsed before the stream ended
    expect(parsed).toBeGreaterThanOrEqual(6)
    controller.enqueue(encode("8,9"))
    controller.close()
    expect(await result).toEqual([1, 2, 3, 4, 5, 6, 78, 9])
  })
})

describe("parseReadable and parseResponse", () => {
  const json = jsonGrammar(Text.utf8)
  const doc = { a: [1, 2.5, "é😀"], b: { c: null, d: true } }

  it("parses a fetch Response body", async () => {
    const response = new Response(Formatter.formatJson(doc))

    expect(await Effect.runPromise(ParserStream.parseResponse(response, json))).toEqual(doc)
    expect(await Effect.runPromise(ParserStream.parseResponse(json)(new Response("[1]")))).toEqual([1])
  })

  it("parses a response without a body as empty input", async () => {
    const exit = await Effect.runPromise(Effect.result(ParserStream.parseResponse(new Response(null), json)))
    expect(Result.isFailure(exit) && exit.failure._tag).toBe("ParseError")
    expect(await Effect.runPromise(ParserStream.parseResponse(new Response(null), Text.utf8.rest))).toBe("")
  })

  it("reports the same errors as Parser.parse", async () => {
    const text = '{"a": [1,, 2]}'
    const exit = await Effect.runPromise(Effect.result(ParserStream.parseResponse(new Response(text), json)))
    const direct = Parser.parse(json, new TextEncoder().encode(text))
    expect(outcome(exit)).toEqual(outcome(direct))
  })

  it("fails with a ReadError when the stream fails", async () => {
    const body = new ReadableStream<Uint8Array>({
      // How `fetch` reports a dropped connection
      pull: (c) => c.error(new TypeError("connection reset"))
    })
    const exit = await Effect.runPromise(Effect.result(ParserStream.parseReadable(body, json)))
    expect(Result.isFailure(exit) && exit.failure._tag).toBe("ReadError")
  })
})

describe("buffer limits and linear re-parsing", () => {
  const line = Parser.terminated(Token.takeTill("\n"), Token.literal("\n"))
  const byteLine = Parser.terminated(Text.utf8.takeTill("\n"), Text.utf8.literal("\n"))
  const encode = (s: string) => new TextEncoder().encode(s)
  const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(Effect.flip(effect))

  it("the default is one exported constant, 64 MiB", () => {
    expect(ParserStream.defaultMaxBufferSize).toBe(64 * 1024 * 1024)
  })

  it("parseMany fails with a BufferLimitError when an unfinished value outgrows the limit", () => {
    const chunks = Arr.replicate("x".repeat(10), 20)
    const error = failure(
      Stream.fromIterable(chunks).pipe(ParserStream.parseMany(line, { maxBufferSize: 64 }), Stream.runCollect)
    )
    assert(Predicate.isTagged(error, "BufferLimitError"))
    expect(error.limit).toBe(64)
    expect(error.size).toBe(70)
    expect(error.message).toBe("the input is larger than maxBufferSize: 70 tokens, limit 64")
    // Nothing of the input is attached to it
    expect("input" in error).toBe(false)
    const bytes = failure(
      Stream.fromIterable(chunks.map(encode)).pipe(
        ParserStream.parseMany(byteLine, { maxBufferSize: 64 }),
        Stream.runCollect
      )
    )
    expect(bytes._tag).toBe("BufferLimitError")
  })

  it("parseMany counts only what no value consumes: a large chunk of small records passes", () => {
    const chunk = "ab\n".repeat(1000)
    const out = Effect.runSync(
      Stream.make(chunk, chunk).pipe(ParserStream.parseMany(line, { maxBufferSize: 8 }), Stream.runCollect)
    )
    expect(out).toHaveLength(2000)
    // A value of exactly the limit is not over it
    const exact = Effect.runSync(
      Stream.make("abcd", "efg", "\n").pipe(ParserStream.parseMany(line, { maxBufferSize: 8 }), Stream.runCollect)
    )
    expect(exact).toEqual(["abcdefg"])
  })

  it("parseAll, parseReadable and parseResponse count the whole input", async () => {
    const all = failure(
      Stream.make("ab\n", "cd\n", "ef\n").pipe(ParserStream.parseAll(Parser.repeat(line), { maxBufferSize: 8 }))
    )
    assert(Predicate.isTagged(all, "BufferLimitError"))
    expect(all).toMatchObject({ limit: 8, size: 9 })
    expect(
      Effect.runSync(
        Stream.make("ab\n", "cd\n", "ef\n").pipe(ParserStream.parseAll(Parser.repeat(line), { maxBufferSize: 9 }))
      )
    ).toEqual(["ab", "cd", "ef"])
    const body = () => new Response("ab\ncd\nef\n").body ?? assert.fail("no body")
    const readable = await Effect.runPromise(
      Effect.flip(ParserStream.parseReadable(body(), Parser.repeat(byteLine), { maxBufferSize: 8 }))
    )
    expect(readable._tag).toBe("BufferLimitError")
    expect(
      await Effect.runPromise(ParserStream.parseReadable(Parser.repeat(byteLine), { maxBufferSize: 9 })(body()))
    ).toEqual(["ab", "cd", "ef"])
    expect(
      await Effect.runPromise(
        ParserStream.parseResponse(Parser.repeat(byteLine), { maxBufferSize: 9 })(new Response("ab\ncd\nef\n"))
      )
    ).toEqual(["ab", "cd", "ef"])
  })

  it("parseResponse fails on a Content-Length over the limit before reading the body", async () => {
    const response = new Response("ab\n", { headers: { "content-length": "1000000" } })
    const error = await Effect.runPromise(
      Effect.flip(ParserStream.parseResponse(response, Parser.repeat(byteLine), { maxBufferSize: 1024 }))
    )
    assert(Predicate.isTagged(error, "BufferLimitError"))
    expect(error).toMatchObject({ limit: 1024, size: 1_000_000 })
    expect(response.bodyUsed).toBe(false)
    // A length that is absent, malformed or of an encoded body decides nothing: the bytes read do
    const headers = [{}, { "content-length": "many" }, { "content-length": "1000000", "content-encoding": "gzip" }]
    const parsed = await Effect.runPromise(
      Effect.forEach(
        headers,
        (h) =>
          ParserStream.parseResponse(new Response("ab\n", { headers: h }), Parser.repeat(byteLine), {
            maxBufferSize: 1024
          }),
        { concurrency: 1 }
      )
    )
    expect(parsed).toEqual([["ab"], ["ab"], ["ab"]])
    const lying = await Effect.runPromise(
      Effect.flip(
        ParserStream.parseResponse(
          new Response("ab\ncd\nef\n", { headers: { "content-length": "1" } }),
          Parser.repeat(byteLine),
          {
            maxBufferSize: 8
          }
        )
      )
    )
    expect(lying._tag).toBe("BufferLimitError")
  })

  it("rejects a limit that is not a positive number", () => {
    ;[0, -1, Number.NaN].forEach((maxBufferSize) => {
      expect(() => ParserStream.parseMany(Stream.make("a\n"), line, { maxBufferSize })).toThrow(RangeError)
      expect(() => ParserStream.parseAll(Stream.make("a\n"), line, { maxBufferSize })).toThrow(RangeError)
    })
    expect(
      Effect.runSync(
        Stream.make("a\n").pipe(ParserStream.parseMany(line, { maxBufferSize: Infinity }), Stream.runCollect)
      )
    ).toEqual(["a"])
  })

  it.each([
    ["string", (s: string): string | Uint8Array => s, line],
    ["bytes", (s: string): string | Uint8Array => encode(s), byteLine]
  ] as const)("a value that never completes is re-parsed in linear time (%s)", (_, make, p) => {
    // 2 MiB in 1 KiB chunks with no newline took 10 s: every chunk parsed the value again from its start
    const chunk = make("x".repeat(1024))
    const chunks: Array<string | Uint8Array> = Arr.replicate(chunk, 2048)
    chunks.push(make("\n"))
    const started = performance.now()
    // SAFETY: the chunks are all strings or all `Uint8Array`s, matching the parser given with them
    const out = Effect.runSync(
      Stream.fromIterable(chunks).pipe(
        ParserStream.parseMany(p as Parser.Parser<string, never, never, any>),
        Stream.runCollect
      )
    )
    expect(performance.now() - started).toBeLessThan(2000)
    expect(out).toHaveLength(1)
    expect(out[0]).toHaveLength(2048 * 1024)
  })

  it("a value of bytes of any size is emitted as soon as its last chunk arrives", async () => {
    const chunks = Stream.concat(
      Stream.make(encode("x".repeat(200_000)), encode("yz"), encode("\n"), encode("next")),
      Stream.never
    )
    const out = await Effect.runPromise(
      chunks.pipe(ParserStream.parseMany(byteLine), Stream.take(1), Stream.runCollect)
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toHaveLength(200_002)
  })

  it("parseMany resumes scans the same, chunked or whole", () => {
    const record = Parser.terminated(
      Parser.separated(Text.utf8.takeTill(",\n"), Text.utf8.literal(",")),
      Text.utf8.literal("\n")
    )
    const x = (n: number) => "aé😀b".repeat(n).slice(0, n)
    const whole = encode([0, 1, 3, 70, 900].map((n) => `${x(n)},${x(n + 1)},\n`).join("") + `${x(50)}\n`)
    const expected = outcome(Parser.parse(Parser.repeat(record), whole))
    variants(record).forEach((v, i) => {
      ;[1, 3, 64, 4096].forEach((max) => {
        const chunks = split(whole, rng(max), max)
        const out = Effect.runSync(Stream.fromIterable(chunks).pipe(ParserStream.parseMany(v), Stream.runCollect))
        expect({ ok: true, value: out }, `variant ${i}, chunks of up to ${max}`).toEqual(expected)
      })
    })
  })

  it("a value up to 64 KiB is emitted as soon as its last chunk arrives", async () => {
    // The stream never ends: only the chunks themselves can produce the value
    const chunks = Stream.concat(Stream.make("x".repeat(60_000), "yz", "\n", "next"), Stream.never)
    const out = await Effect.runPromise(chunks.pipe(ParserStream.parseMany(line), Stream.take(1), Stream.runCollect))
    expect(out).toHaveLength(1)
    expect(out[0]).toHaveLength(60_002)
  })

  it("values parsed from bytes stay intact as later chunks are buffered", () => {
    const frame = Binary.lengthTake(Binary.u8)
    const random = rng(7)
    const whole = new Uint8Array(8000)
    const fill = (i: number): void => {
      if (i >= whole.length) return
      const n = Math.min(Math.floor(random() * 200), whole.length - i - 1)
      whole[i] = n
      whole.fill(1 + Math.floor(random() * 250), i + 1, i + 1 + n)
      fill(i + 1 + n)
    }
    fill(0)
    const expected = Parser.parseSync(Parser.repeat(frame), whole).map((frame) => frame.slice())
    ;[3, 7, 64, 1000, 5000].forEach((max) => {
      const out = Effect.runSync(
        Stream.fromIterable(split(whole, random, max)).pipe(ParserStream.parseMany(frame), Stream.runCollect)
      )
      expect(out, `chunks of up to ${max}`).toEqual(expected)
    })
  })

  it("parseMany over arrays of tokens", () => {
    const pair = Token.take<ReadonlyArray<number>>(2)
    const out = Effect.runSync(
      Stream.make([1], [2, 3], [4, 5, 6], [7, 8]).pipe(ParserStream.parseMany(pair), Stream.runCollect)
    )
    expect(out).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8]
    ])
  })
})

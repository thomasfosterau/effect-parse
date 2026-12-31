import * as Record from "effect/Record"
import * as Predicate from "effect/Predicate"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "@effect/vitest"
import { Compiler, Encoding, Parser, ParserStream, Text, Token } from "../src/index.js"
import { jsonGrammar } from "../examples/json-text.js"
import { expectFailure, expectSuccess, peek } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
const encoders = {
  string: (text: string) => text,
  utf8: (text: string) => new TextEncoder().encode(text),
  utf16le: Encoding.utf16le.encode,
  utf16be: Encoding.utf16be.encode
}

const sets: ReadonlyArray<readonly [string, Text.TextParsers<any>, (s: string) => string | Uint8Array]> = [
  ["string", Text.string, encoders.string],
  ["utf8", Text.utf8, encoders.utf8],
  ["utf16le", Text.utf16le, encoders.utf16le],
  ["utf16be", Text.utf16be, encoders.utf16be]
]

const partial = <A, E>(parser: Parser.Parser<A, E, never, any>, input: any) => {
  const result = Parser.parsePartial(parser, input)
  return Result.isSuccess(result) ? result.success : { _tag: "Error", offset: result.failure.offset }
}

describe("Text predicates", () => {
  it("follow Unicode properties", () => {
    expect(Text.isAlphabetic("Ω")).toBe(true)
    expect(Text.isAlphabetic("1")).toBe(false)
    expect(Text.isLetter("ß")).toBe(true)
    expect(Text.isUppercase("Σ")).toBe(true)
    expect(Text.isLowercase("σ")).toBe(true)
    expect(Text.isDecimalDigit("٣")).toBe(true)
    expect(Text.isDecimalDigit("½")).toBe(false)
    expect(Text.isNumeric("½")).toBe(true)
    expect(Text.isAlphanumeric("Ⅻ")).toBe(true)
    expect(Text.isWhitespace("\u2028")).toBe(true)
    expect(Text.isSpace("\u00a0")).toBe(true)
    expect(Text.isSpace("\n")).toBe(false)
    expect(Text.isIdStart("ü")).toBe(true)
    expect(Text.isIdContinue("\u0301")).toBe(true)
    expect(Text.isPunctuation("¿")).toBe(true)
    expect(Text.isControl("\u0007")).toBe(true)
    // Astral code points, as strings or numbers
    expect(Text.isLetter("𝒜")).toBe(true)
    expect(Text.isLetter(0x1d49c)).toBe(true)
    expect(Text.isLetter("😀")).toBe(false)
    expect(Text.property("Emoji")("😀")).toBe(true)
    expect(Text.property("Script=Greek")("λ")).toBe(true)
    expect(Text.property("Script=Greek")("l")).toBe(false)
  })

  it("work with Token parsers and keep their names", () => {
    expectSuccess(Token.takeWhile(Text.isLetter), "Zoë", "Zoë")
    expect(expectFailure(Token.oneOf(Text.isLetter), "1").expected).toEqual(["isLetter"])
  })
})

describe.each(sets)("Text.%s", (_, textParsers, enc) => {
  const ok = <A>(parser: Parser.Parser<A, any, never, any>, input: string, expected: A) =>
    expectSuccess(parser, enc(input), expected)
  const fails = (parser: Parser.Parser<any, any, never, any>, input: string) => expectFailure(parser, enc(input))
  const rest = <A>(parser: Parser.Parser<A, any, never, any>, input: string) => {
    const result = peek(parser, enc(input))
    return Result.map(result, ([remaining, value]) => [
      textParsers.encoding.text(remaining, 0, remaining.length),
      value
    ])
  }

  it("any", () => {
    ok(Parser.repeat(textParsers.any), "aé😀", ["a", "é", "😀"])
    expect(fails(textParsers.any, "").expected).toEqual(["any character"])
  })

  it("literal and caseless", () => {
    ok(textParsers.literal("¡hola!"), "¡hola!", "¡hola!")
    expect(rest(textParsers.literal("π"), "π=3")).toEqual(Result.succeed(["=3", "π"]))
    expect(fails(textParsers.literal("πr"), "πR").expected).toEqual(['"πr"'])
    ok(textParsers.caseless("ΣΟΦΊΑ"), "σοφία", "σοφία")
    ok(textParsers.caseless("straße"), "STRAẞE", "STRAẞE")
    ok(textParsers.caseless("kelvin"), "KELVIN", "KELVIN")
    fails(textParsers.caseless("straße"), "STRASSE")
  })

  it("oneOf / noneOf", () => {
    ok(textParsers.oneOf(Token.range("α", "ω")), "λ", "λ")
    ok(textParsers.oneOf("😀😎"), "😎", "😎")
    expect(fails(textParsers.oneOf("😀😎"), "x").expected).toEqual(['one of "😀😎"'])
    ok(textParsers.noneOf('"\\'), "ü", "ü")
    fails(textParsers.noneOf('"\\'), "\\")
  })

  it("take / takeWhile / takeTill / takeUntil / rest", () => {
    expect(rest(textParsers.take(2), "😀é😀")).toEqual(Result.succeed(["😀", "😀é"]))
    fails(textParsers.take(3), "😀é")
    expect(rest(textParsers.takeWhile(Text.isLetter), "Ελλάδα!")).toEqual(Result.succeed(["!", "Ελλάδα"]))
    expect(rest(textParsers.takeWhile(Text.isLetter, 2), "Ελλάδα!")).toEqual(Result.succeed(["λάδα!", "Ελ"]))
    expect(rest(textParsers.takeTill("→"), "a😀→b")).toEqual(Result.succeed(["→b", "a😀"]))
    expect(rest(textParsers.takeUntil("→"), "a😀→b")).toEqual(Result.succeed(["→b", "a😀"]))
    fails(textParsers.takeUntil("→", { max: 1 }), "a😀→b")
    fails(textParsers.takeUntil("→"), "abc")
    ok(textParsers.rest, "naïve 😀", "naïve 😀")
    ok(
      textParsers.taken(Parser.seq(textParsers.alpha1, textParsers.literal("-"), textParsers.digit1)),
      "ab-٣4",
      "ab-٣4"
    )
  })

  it("character classes", () => {
    expect(rest(textParsers.alpha1, "Ωμέγα rest")).toEqual(Result.succeed([" rest", "Ωμέγα"]))
    expect(rest(textParsers.digit1, "١٢٣x")).toEqual(Result.succeed(["x", "١٢٣"]))
    expect(rest(textParsers.alphanumeric1, "abc٣½ x")).toEqual(Result.succeed([" x", "abc٣½"]))
    expect(rest(textParsers.space1, " \t\u00a0\u3000\nx")).toEqual(Result.succeed(["\nx", " \t\u00a0\u3000"]))
    expect(rest(textParsers.multispace1, " \n\u2028x")).toEqual(Result.succeed(["x", " \n\u2028"]))
    ok(textParsers.alpha0, "", "")
    const err = fails(textParsers.alpha1, "123")
    expect(err.kind).toBe("Alpha")
    expect(err.expected).toEqual(["letter"])
  })

  it("identifier", () => {
    expect(rest(textParsers.identifier, "_über1 x")).toEqual(Result.succeed([" x", "_über1"]))
    ok(textParsers.identifier, "日本語", "日本語")
    ok(textParsers.identifier, "e\u0301", "e\u0301")
    expect(fails(textParsers.identifier, "1abc").expected).toEqual(["identifier"])
  })

  it("line endings", () => {
    ok(Parser.terminated(textParsers.tillLineEnding, textParsers.lineEnding), "héllo wörld\r\n", "héllo wörld")
    ok(textParsers.tillLineEnding, "no newline ✓", "no newline ✓")
    fails(textParsers.tillLineEnding, "bad\rcr")
    ok(Parser.seq(textParsers.tab, textParsers.newline, textParsers.crlf), "\t\n\r\n", ["\t", "\n", "\r\n"])
  })

  it("numbers", () => {
    ok(textParsers.decUint, "42", 42)
    ok(textParsers.decInt, "-17", -17)
    ok(textParsers.decBigInt, "+12345678901234567890", 12345678901234567890n)
    ok(textParsers.decBigUint, "9", 9n)
    ok(textParsers.hexUint, "fF", 255)
    ok(textParsers.float, "-1.5e3", -1500)
    ok(textParsers.float, "INF", Infinity)
    expect(Number.isNaN(Parser.parseSync(textParsers.float, enc("nan")))).toBe(true)
    // Only ASCII digits are numbers
    fails(textParsers.decUint, "١٢")
  })

  it("escapes", () => {
    const esc = textParsers.escaped(
      textParsers.takeTill('\\"'),
      "\\",
      Parser.alt(textParsers.literal("n").pipe(Parser.as("\n")), textParsers.literal('"'), textParsers.literal("\\"))
    )
    ok(esc, 'a→\\nb\\"😀', 'a→\nb"😀')
    ok(textParsers.takeEscaped(textParsers.alpha1, "\\", textParsers.oneOf('"n')), 'äb\\"cd', 'äb\\"cd')
  })

  it("bom", () => {
    ok(Parser.preceded(textParsers.bom, textParsers.alpha1), "\ufeffabc", "abc")
    ok(Parser.zip(textParsers.bom, textParsers.alpha1), "abc", [false, "abc"])
    expect(partial(textParsers.bom, enc(""))).toMatchObject({ _tag: "Incomplete" })
  })

  it("partial input split inside a character is Incomplete", () => {
    const full = enc("é😀")
    // Cut each input in the middle of the emoji
    const cut = Predicate.isString(full) ? full.slice(0, 2) : full.subarray(0, full.length - 1)
    expect(partial(textParsers.alpha0, cut)).toMatchObject({ _tag: "Incomplete" })
    expect(partial(Parser.seq(textParsers.any, textParsers.any), cut)).toMatchObject({ _tag: "Incomplete" })
    expect(
      partial(
        textParsers.takeWhile(() => true),
        cut
      )
    ).toMatchObject({ _tag: "Incomplete" })
    expect(partial(textParsers.literal("é😀"), cut)).toMatchObject({ _tag: "Incomplete" })
    // ...but the same truncated input in complete mode is malformed
    fails(textParsers.any.pipe(Parser.zipRight(textParsers.any)), Predicate.isString(full) ? full.slice(0, 2) : "x")
    expect(partial(textParsers.alpha1, enc("abc!"))).toEqual({ _tag: "Done", value: "abc", offset: enc("abc").length })
  })
})

describe("Token.codePoints in Text parsers", () => {
  const isNameStart = Token.codePoints(
    "name start",
    (code) => code === 0x5f || (code >= 0x61 && code <= 0x7a) || code >= 0xc0
  )
  const isAstral = Token.codePoints("astral", (code) => code > 0xffff, [[0x10000, 0x10ffff]])

  it.each(sets)("%s", (_, textParsers, encode) => {
    const seen: Array<unknown> = []
    const spy = Token.codePoints("spy", (code) => (seen.push(code), code !== 0x20))
    expectSuccess(textParsers.takeWhile(spy), encode("aé😀"), "aé😀")
    expect(seen).toEqual([0x61, 0xe9, 0x1f600])
    expect(peek(textParsers.takeWhile([isNameStart, Token.range("0", "9")], { min: 1 }), encode("x1é😀 y"))).toEqual(
      Result.succeed([encode(" y"), "x1é😀"])
    )
    expectSuccess(textParsers.oneOf(isAstral), encode("😀"), "😀")
    expectFailure(textParsers.oneOf(isAstral), encode("é"))
    expectSuccess(textParsers.noneOf([isAstral, "b"]), encode("é"), "é")
    expectFailure(textParsers.noneOf([isAstral, "b"]), encode("😀"))
    expect(expectFailure(textParsers.oneOf([isNameStart, "1"]), encode("2")).message).toContain(
      'expected name start or "1"'
    )
  })
})

describe("Text over bytes", () => {
  it("rejects malformed UTF-8", () => {
    ;[
      [0xff],
      [0xc0, 0x80], // overlong
      [0xe0, 0x80, 0x80], // overlong
      [0xed, 0xa0, 0x80], // surrogate
      [0xf4, 0x90, 0x80, 0x80], // above U+10FFFF
      [0xc3], // truncated
      [0xe2, 0x82] // truncated
    ].forEach((bad) => expectFailure(Text.utf8.any, new Uint8Array(bad)))
  })

  it("rejects unpaired UTF-16 surrogates", () => {
    expectFailure(Text.utf16le.any, new Uint8Array([0x00, 0xdc]))
    expectFailure(Text.utf16le.any, new Uint8Array([0x3d, 0xd8, 0x41, 0x00]))
    expectFailure(Text.string.any, "\udc00")
    expectFailure(Text.string.rest, "ab\ud800")
  })

  it("stops classes at malformed input and reports it", () => {
    const input = new Uint8Array([0x61, 0x62, 0xff, 0x63])
    const err = expectFailure(Text.utf8.alpha1, input)
    expect(err.offset).toBe(2)
    expect(err.message).toBe(
      [
        "Parse error at line 1, column 3 (byte 2):",
        "1 | ab�c",
        "  |   ^",
        "expected letter or end of input, found invalid UTF-8 0xff"
      ].join("\n")
    )
    expect(Parser.parse(Parser.taken(Text.utf8.alpha1), new Uint8Array([0x61, 0x62]))).toEqual(
      Result.succeed(new Uint8Array([0x61, 0x62]))
    )
  })

  it("renders errors as text with line and column", () => {
    const parser = Parser.separated(Text.utf8.alpha1, Text.utf8.lineEnding)
    const err = expectFailure(parser, encoders.utf8("héllo\nwörld!"))
    expect(err.position).toEqual({ line: 2, column: 6 })
    expect(err.message).toBe(
      [
        "Parse error at line 2, column 6 (byte 13):",
        "2 | wörld!",
        "  |      ^",
        'expected letter, line ending or end of input, found "!"'
      ].join("\n")
    )

    const err16 = expectFailure(Parser.separated(Text.utf16be.alpha1, Text.utf16be.lineEnding), encoders.utf16be("😀"))
    expect(err16.message).toContain("1 | 😀\n  | ^")
    expect(err16.message).toContain('found "😀"')
  })

  it("latin1", () => {
    expectSuccess(Text.latin1.alpha1, new Uint8Array([0x63, 0x61, 0x66, 0xe9]), "café")
    expectSuccess(Text.latin1.literal("é"), new Uint8Array([0xe9]), "é")
    expect(() => Text.latin1.literal("€")).toThrow(RangeError)
  })

  it("custom encodings with make", () => {
    // UTF-32LE
    const utf32: Encoding.Encoding<Uint8Array> = {
      name: "UTF-32LE",
      unit: 4,
      asciiCompatible: false,
      decode: (bytes, index, end) => {
        if (index + 3 >= end) return -2
        const cp =
          (arrayAt(bytes, index) |
            (arrayAt(bytes, index + 1) << 8) |
            (arrayAt(bytes, index + 2) << 16) |
            (arrayAt(bytes, index + 3) << 24)) >>>
          0
        return cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? -1 : cp
      },
      width: () => 4,
      encode: (state) =>
        new Uint8Array(new Uint32Array(Array.from(state, (character) => character.codePointAt(0) ?? 0)).buffer),
      text: (bytes, start, end) => String.fromCodePoint(...new Uint32Array(bytes.slice(start, end).buffer))
    }
    const text = Text.make(utf32)
    expectSuccess(
      Parser.separatedPair(text.alpha1, text.literal("→"), text.decUint),
      utf32.encode("é😀x→42".replace("😀", "")),
      ["éx", 42]
    )
    expect(expectFailure(text.alpha1, utf32.encode("😀")).message).toContain('found "😀"')
  })

  it("Encoding.sniff", () => {
    expect(Encoding.sniff(new Uint8Array([0xef, 0xbb, 0xbf]))).toEqual(Option.some(Encoding.utf8))
    expect(Encoding.sniff(new Uint8Array([0xff, 0xfe]))).toEqual(Option.some(Encoding.utf16le))
    expect(Encoding.sniff(new Uint8Array([0xfe, 0xff]))).toEqual(Option.some(Encoding.utf16be))
    expect(Encoding.sniff(new Uint8Array([0x41]))).toEqual(Option.none())
  })

  it.effect("streams bytes split inside characters", () =>
    Effect.gen(function* () {
      const bytes = encoders.utf8("αβγ\nδεζ\nηθ")
      // One byte per chunk: every multi-byte character is split
      const chunks = Array.from(bytes, (index) => new Uint8Array([index]))
      const word = Parser.terminated(Text.utf8.alpha1, Text.utf8.multispace0)
      const program = Stream.fromIterable(chunks).pipe(ParserStream.parseMany(word), Stream.runCollect)
      expect(yield* program).toEqual(["αβγ", "δεζ", "ηθ"])
    })
  )
})

describe("UTF-8 strings sliced from a decoded ASCII run", () => {
  const parser = jsonGrammar(Text.utf8)
  const variants = [
    parser,
    Compiler.closure(Parser.named(parser, "closure")),
    Compiler.jit(Parser.named(parser, "jit"))
  ]
  type Doc = string | number | ReadonlyArray<Doc> | { readonly [key: string]: Doc }
  // The documents' JSON text, written here: their strings are printable ASCII and their numbers integers
  const quote = (target: string): string => `"${target.replace(/["\\]/g, (character) => `\\${character}`)}"`
  const isList = (doc: Doc): doc is ReadonlyArray<Doc> => Array.isArray(doc)
  const text = (doc: Doc): string => {
    if (Predicate.isString(doc)) return quote(doc)
    if (Predicate.isNumber(doc)) return `${doc}`
    if (isList(doc)) return `[${doc.map(text).join(",")}]`
    return `{${Record.toEntries(doc)
      .map(([key, value]) => `${quote(key)}:${text(value)}`)
      .join(",")}}`
  }
  const ascii = (count: number, index: number) =>
    Array.from({ length: count }, (_, innerIndex) =>
      String.fromCharCode(32 + ((index * 7 + innerIndex * 13) % 95))
    ).join("")
  const docs: ReadonlyArray<Doc> = [
    // Long ASCII strings, one run, some with escapes splitting them
    Array.from({ length: 300 }, (_, index) => ascii(25 + ((index * 37) % 180), index)),
    // Runs ending inside a string, at its quote, or just after it
    Array.from({ length: 60 }, (_, index) => [
      `${ascii(30 + index, index)}é${ascii(40, index + 1)}`,
      ascii(26, index),
      "ü",
      ascii(90, index)
    ]),
    // A string longer than the run is looked for past it, then the strings after it
    [ascii(40_000, 1), ascii(30, 2), ascii(100, 3), `${ascii(50, 4)}😀`, ascii(60, 5)],
    // Keys, numbers and nesting between the strings
    Array.from({ length: 100 }, (_, index) => ({
      [ascii(30, index)]: [index, ascii(28 + index, index + 1), { k: ascii(64, index + 2) }]
    }))
  ]

  it.each(docs.map((doc, index) => [index, doc] as const))("document %i, every backend", (_, doc) => {
    const bytes = Encoding.utf8.encode(text(doc))
    variants.forEach((variant) => expectSuccess(variant, bytes, doc))
  })

  it("a backtrack decodes a string before the run", () => {
    const utf8 = Text.utf8
    const str = Parser.delimited(utf8.literal('"'), utf8.takeTill('"'), utf8.literal('"'))
    const first = ascii(60, 1).replaceAll('"', "'")
    const second = ascii(50, 2).replaceAll('"', "'")
    const tail = ascii(400, 3)
    const altResult = Parser.alt(
      // Decodes the second string first, caching the run from it, then fails
      Parser.seq(Token.take<Uint8Array>(first.length + 3), str, utf8.literal("!")),
      Parser.seq(str, utf8.literal(","), str, utf8.rest)
    )
    const input = Encoding.utf8.encode(`"${first}","${second}"${tail}`)
    const expected: [string, ",", string, string] = [first, ",", second, tail]
    ;[
      altResult,
      Compiler.closure(Parser.named(altResult, "closure")),
      Compiler.jit(Parser.named(altResult, "jit"))
    ].forEach((value) => expectSuccess(value, input, expected))
  })

  it.effect.each(docs.map((doc, index) => [index, doc] as const))("document %i, streamed", ([, doc]) => {
    const bytes = Encoding.utf8.encode(text(doc))
    const chunks = Array.from({ length: Math.ceil(bytes.length / 97) }, (_, index) =>
      bytes.subarray(index * 97, (index + 1) * 97)
    )
    return Effect.forEach(
      variants,
      (variant) =>
        Effect.map(Stream.fromIterable(chunks).pipe(ParserStream.parseAll(variant)), (out) => expect(out).toEqual(doc)),
      { concurrency: 1, discard: true }
    )
  })
})

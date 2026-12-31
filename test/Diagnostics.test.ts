import * as Schema from "effect/Schema"
import { describe, expect, it } from "@effect/vitest"
import { Ascii, Binary, Bits, Parser, ParseError, Syntax, Text, Token } from "../src/index.js"
import { expectFailure } from "./utils.js"

const lines = (...text: ReadonlyArray<string>) => text.join("\n")
const encode = (text: string) => new TextEncoder().encode(text)

type Value = string | ReadonlyArray<Value>
const lexeme = <A, E>(parser: Parser.Parser<A, E>) => Parser.terminated(parser, Parser.quiet(Ascii.multispace0))
const value: Parser.Parser<Value> = Parser.suspend(() => Parser.alt(list, lexeme(Ascii.digit1))).pipe(
  Parser.expected("value")
)
const items = Parser.seq(value, Parser.repeat(Parser.preceded(lexeme(Token.literal(",")), Parser.cut(value)))).pipe(
  Parser.map(([first, rest]) => [first, ...rest])
)
// The label starts once there is a "[", so a missing value isn't reported as a list
const list: Parser.Parser<Value> = Parser.preceded(
  Parser.peek(Token.literal("[")),
  Parser.delimited(lexeme(Token.literal("[")), Parser.cut(items), Parser.cut(lexeme(Token.literal("]")))).pipe(
    Parser.context("list")
  )
)
const file = Parser.preceded(lexeme(Token.literal("data")), list).pipe(Parser.context("file"))

const pointed = (error: ParseError.ParseError<unknown>) => ParseError.report(error, { secondary: "context" })

describe("ParseError.contextFrames", () => {
  it("gives each label the offset where its parser started", () => {
    const error = expectFailure(file, "data [1, [2; 3]]")
    expect(ParseError.contextFrames(error)).toEqual([
      { label: "list", start: 9 },
      { label: "list", start: 5 },
      { label: "file", start: 0 }
    ])
    expect(error.context).toEqual(["list", "list", "file"])
  })

  it("keeps the frames of the furthest failure when it is reported instead", () => {
    const pair = Parser.seq(Token.literal("a"), Token.literal("b")).pipe(Parser.context("pair"))
    const error = expectFailure(
      Parser.preceded(Token.literal("<"), Parser.seq(Parser.opt(pair), Token.literal(">"))).pipe(Parser.context("tag")),
      "<ac"
    )
    expect(error.offset).toBe(2)
    expect(ParseError.contextFrames(error)).toEqual([
      { label: "pair", start: 1 },
      { label: "tag", start: 0 }
    ])
  })

  describe("when backtracking swallowed the furthest failure", () => {
    const inner = Parser.preceded(
      Token.literal("("),
      Parser.seq(
        Ascii.digit1,
        Parser.opt(Parser.preceded(Token.literal(","), Ascii.digit1)),
        Syntax.node(Token.literal(")"), "close")
      )
    ).pipe(Parser.context("inner"))
    const outer = Parser.preceded(
      Syntax.node(Token.literal("<"), "open"),
      Parser.terminated(inner, Token.literal(">"))
    ).pipe(Parser.context("outer"))
    const frames = [
      { label: "inner", start: 1 },
      { label: "outer", start: 0 }
    ]
    const swallowed = Parser.preceded(Parser.opt(outer), Token.literal("!"))

    it.each<[string, Parser.Parser<unknown>]>([
      ["the final failure has the labels too", outer],
      ["the final failure has none", swallowed],
      ["it was incomplete", Parser.preceded(Parser.opt(Parser.complete(outer)), Token.literal("!"))]
    ])("has every label around it: %s", (_, parser) => {
      const error = expectFailure(parser, "<(1,x)>")
      expect(error.offset).toBe(4)
      expect(ParseError.contextFrames(error)).toEqual(frames)
      expect(error.context).toEqual(["inner", "outer"])
    })

    it("has them in a syntax tree and after a reparse", () => {
      const tree = Syntax.parse(swallowed, "<(1,2)>")
      const edited = Syntax.replace(tree, 4, 5, "x")
      expect(edited.errors.map(ParseError.contextFrames)).toEqual([frames])
      expect(Syntax.parse(swallowed, "<(1,x)>").errors.map(ParseError.contextFrames)).toEqual([frames])
    })

    it("has no label of a parser it was not recorded in", () => {
      const pair = Parser.seq(Token.literal("a"), Token.literal("b"), Token.literal("c"))
      const other = Parser.seq(Token.literal("a"), Token.literal("d")).pipe(Parser.context("other"))
      // Recorded in `pair` before `other` began, though further on than `other`'s own failure
      const error = expectFailure(Parser.preceded(Parser.opt(pair), other).pipe(Parser.context("both")), "abx")
      expect(error.offset).toBe(2)
      expect(ParseError.contextFrames(error)).toEqual([{ label: "both", start: 0 }])
    })
  })

  it("converts offsets out of an inner input and out of bits", () => {
    const inner = Parser.seq(Token.literal("x"), Ascii.digit1.pipe(Parser.context("number")))
    const nested = Parser.preceded(Token.literal("("), Parser.mapParser(Token.takeTill(")"), inner))
    expect(ParseError.contextFrames(expectFailure(nested, "(x?)"))).toEqual([{ label: "number", start: 2 }])
    const flags = Parser.preceded(
      Binary.u8,
      Bits.bits(Parser.seq(Bits.take(8), Parser.context(Bits.pattern(1, 4), "tag")))
    )
    expect(ParseError.contextFrames(expectFailure(flags, new Uint8Array([0, 0, 0])))).toEqual([
      { label: "tag", start: 2 }
    ])
  })

  it("is empty for a decoded error, which keeps its labels", () => {
    const wire = Schema.encodeSync(ParseError.ParseError)(expectFailure(list, "[;"))
    const back = Schema.decodeSync(ParseError.ParseError)(wire)
    expect(ParseError.contextFrames(back)).toEqual([])
    expect(ParseError.renderReports("[;", [pointed(back)])).toBe(
      lines("Parse error at line 1, column 2:", "1 | [;", '  |  ^ expected value, found ";"', "while parsing list")
    )
  })

  it("moves with a node reused by a reparse", () => {
    const entry = Syntax.node(
      Parser.seq(
        Parser.opt(Parser.seq(Token.literal("a"), Token.literal("b")).pipe(Parser.context("ab"))),
        Ascii.alpha1
      ),
      "entry"
    )
    const grammar = Parser.separated(entry, Token.literal(","))
    const edited = Syntax.replace(Syntax.parse(grammar, "x,ac!"), 0, 1, "xyz")
    const fresh = Syntax.parse(grammar, "xyz,ac!")
    expect(edited.errors.map(ParseError.contextFrames)).toEqual(fresh.errors.map(ParseError.contextFrames))
  })
})

describe("ParseError.renderReports", () => {
  it("draws a single error, listing its context as the message does", () => {
    const input = "[1,,2]"
    expect(ParseError.renderReports(input, [ParseError.report(expectFailure(list, input))])).toBe(
      lines(
        "Parse error at line 1, column 4:",
        "1 | [1,,2]",
        '  |    ^ expected value, found ","',
        "while parsing list"
      )
    )
  })

  it("points at each context frame, and leaves out the lines between", () => {
    const input = "data [\n  1,\n  2,\n  [3,\n   ;]\n]"
    const report = ParseError.report(expectFailure(file, input), { secondary: "context", notes: ["one\ntwo", "three"] })
    expect(ParseError.renderReports(input, [report])).toBe(
      lines(
        "Parse error at line 5, column 4:",
        "1 | data [",
        "  |      - while parsing list",
        "  | - while parsing file",
        "  …",
        "4 |   [3,",
        "  |   - while parsing list",
        "5 |    ;]",
        '  |    ^ expected value, found ";"',
        "  = note: one",
        "    two",
        "  = note: three"
      )
    )
  })

  it("draws recovered errors on one line and on different lines", () => {
    const item = Ascii.digit1.pipe(Parser.resumeAfter(Token.takeTill(",\n")))
    const input = "1,x,y\n2\n\nz"
    const { errors } = Parser.parseRecoverable(Parser.separated(item, Token.oneOf(",\n")), input)
    expect(
      ParseError.renderReports(
        input,
        errors.map((error) => ParseError.report(error))
      )
    ).toBe(
      lines(
        "Parse error at line 1, column 3:",
        "1 | 1,x,y",
        '  |   ^ expected digit, found "x"',
        "",
        "Parse error at line 1, column 5:",
        "1 | 1,x,y",
        '  |     ^ expected digit, found "y"',
        "",
        "Parse error at line 3, column 1:",
        "3 | ",
        '  | ^ expected digit, found "\\n"',
        "",
        "Parse error at line 4, column 1:",
        "4 | z",
        '  | ^ expected digit, found "z"'
      )
    )
  })

  it("aligns markers after astral characters and tabs, in strings and bytes", () => {
    const predicate = <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
      Parser.seq(
        textParsers.literal("\t😀\t"),
        Parser.seq(textParsers.literal("é"), textParsers.literal("!")).pipe(Parser.context("shout"))
      )
    const input = "\t😀\té?"
    const drawn = (tab: number) => {
      const indent = " ".repeat(tab)
      const gap = " ".repeat(tab - 1)
      return [
        `1 | ${indent}😀${gap}é?`,
        `  | ${" ".repeat(tab * 2 + 1)}^ expected "!", found "?"`,
        `  | ${" ".repeat(tab * 2)}- while parsing shout`
      ]
    }
    const text = pointed(expectFailure(predicate(Text.string), input))
    expect(ParseError.renderReports(input, [text])).toBe(lines("Parse error at line 1, column 5:", ...drawn(4)))
    expect(ParseError.renderReports(input, [text], { tabWidth: 8 })).toBe(
      lines("Parse error at line 1, column 5:", ...drawn(8))
    )
    const bytes = pointed(expectFailure(predicate(Text.utf8), encode(input)))
    expect(ParseError.renderReports(encode(input), [bytes])).toBe(
      lines("Parse error at line 1, column 5 (byte 8):", ...drawn(4))
    )
  })

  it("shows a window around each label of a long line", () => {
    const parser = Token.takeWhile("a")
    const part = Parser.preceded(Token.literal("("), Parser.seq(parser, Token.literal(")"))).pipe(
      Parser.context("group")
    )
    const input = `(${"a".repeat(5000)}!${"b".repeat(50)}`
    expect(ParseError.renderReports(input, [pointed(expectFailure(part, input))], { window: 3 })).toBe(
      lines(
        "Parse error at line 1, column 5002:",
        "1 | (aa…",
        "  | - while parsing group",
        "1 | …aaa!bb…",
        '  |     ^ expected ")", found "!"'
      )
    )
  })

  it("agrees with the message on the position and what went wrong, wherever the input fails", () => {
    const input = "ab\r\nc😀\n\n\tdé\r\n"
    Array.from({ length: Array.from(input).length + 1 }, (_, index) => index).forEach((offset) => {
      const error = expectFailure(Parser.preceded(Token.take(offset), Parser.fail("here\nand there")), input)
      const [heading, , , cause] = error.message.split("\n")
      const drawn = ParseError.renderReports(input, [ParseError.report(error)]).split("\n")
      expect([drawn[0], drawn[2]?.split("^ ")[1]]).toEqual([heading, cause])
      expect(drawn[3]).toBe(`${drawn[2]?.split("^")[0]}  and there`)
    })
  })

  it("passes each part to the style hook, leaving the input alone", () => {
    const input = "[1;"
    const report = ParseError.report(expectFailure(list, input), { secondary: "context", notes: ["n"] })
    expect(ParseError.renderReports(input, [report], { style: (role, text) => `<${role}>${text}</>` })).toBe(
      lines(
        "<error>Parse error at line 1, column 3:</>",
        "<gutter>1 |</> [1;",
        '<gutter>  |</>   <error>^ expected digit, "," or "]", found ";"</>',
        "<gutter>  |</> <label>- while parsing list</>",
        "<note>  = note: n</>"
      )
    )
  })

  it("falls back to offsets for input that isn't text", () => {
    const parser = Parser.preceded(Binary.u8, Token.literal(new Uint8Array([1])).pipe(Parser.context("version")))
    const bytes = new Uint8Array([0, 2])
    expect(ParseError.renderReports(bytes, [pointed(expectFailure(parser, bytes))])).toBe(
      lines(
        "Parse error at offset 1:",
        "00000000 | 00 02",
        "         |    ^",
        "while parsing version (offset 1)",
        'expected b"\\x01", found 0x02'
      )
    )
    const tokens = ["a", "b"]
    const token = Token.satisfy<ReadonlyArray<string>>((text) => text === "a").pipe(Parser.expected("an a"))
    expect(
      ParseError.renderReports(tokens, [ParseError.report(expectFailure(Parser.repeat(token), tokens))])
    ).toContain("Parse error at offset 1:\nexpected an a")
  })
})

describe("ParseError.toLspDiagnostic", () => {
  const predicate = <I extends string | Uint8Array>(textParsers: Text.TextParsers<I>) =>
    Parser.seq(textParsers.literal("a\r\né😀"), textParsers.literal("!").pipe(Parser.context("end")))
  const input = "a\r\né😀😀"
  const cases = [
    ["utf-8", 6, 10],
    ["utf-16", 3, 5],
    ["utf-32", 2, 3]
  ] as const

  it("counts in the negotiated encoding, for strings and UTF-8 bytes", () => {
    ;[expectFailure(predicate(Text.string), input), expectFailure(predicate(Text.utf8), encode(input))].forEach(
      (error) => {
        cases.forEach(([encoding, start, end]) => {
          expect(ParseError.toLspDiagnostic(error, { encoding, source: "test" })).toEqual({
            range: { start: { line: 1, character: start }, end: { line: 1, character: end } },
            severity: 1,
            source: "test",
            message: 'while parsing end\nexpected "!", found "😀"'
          })
        })
        expect(ParseError.toLspDiagnostic(error)).not.toHaveProperty("source")
      }
    )
  })

  it("points at the context when it knows the document", () => {
    const error = expectFailure(list, "[\n1;")
    expect(ParseError.toLspDiagnostic(error, { uri: "file:///a" })).toEqual({
      range: { start: { line: 1, character: 1 }, end: { line: 1, character: 2 } },
      severity: 1,
      message: 'expected digit, "," or "]", found ";"',
      relatedInformation: [
        {
          location: {
            uri: "file:///a",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
          },
          message: "while parsing list"
        }
      ]
    })
  })

  it("ends lines where the protocol does, with an empty range there", () => {
    const text = "a\rb\r\nc\n"
    const at = (offset: number) => {
      const error = expectFailure(Parser.preceded(Token.take(offset), Parser.fail("x")), text)
      const { end, start } = ParseError.toLspDiagnostic(error).range
      return [start.line, start.character, end.line, end.character]
    }
    expect(Array.from({ length: text.length + 1 }, (_, index) => at(index))).toEqual([
      [0, 0, 0, 1],
      [0, 1, 0, 1],
      [1, 0, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [2, 0, 2, 1],
      [2, 1, 2, 1],
      [3, 0, 3, 0]
    ])
  })

  it("counts past the first stretch of a long line", () => {
    const long = `x\n${"é😀".repeat(3000)}!`
    const error = expectFailure(Parser.repeat(Token.oneOf("x\né😀")), long)
    expect(ParseError.toLspDiagnostic(error).range.start).toEqual({ line: 1, character: 9000 })
    expect(ParseError.toLspDiagnostic(error, { encoding: "utf-8" }).range.start).toEqual({ line: 1, character: 18000 })
    const drawn = ParseError.renderReports(long, [ParseError.report(error)], { window: 2 }).split("\n")
    expect(drawn.slice(0, 2)).toEqual(["Parse error at line 2, column 6001:", "2 | …é😀!"])
  })

  it("uses the position of a decoded error, and the offset in a token array", () => {
    const wire = Schema.encodeSync(ParseError.ParseError)(expectFailure(predicate(Text.string), input))
    expect(ParseError.toLspDiagnostic(Schema.decodeSync(ParseError.ParseError)(wire)).range).toEqual({
      start: { line: 1, character: 2 },
      end: { line: 1, character: 3 }
    })
    const token = Token.satisfy<ReadonlyArray<number>>((target) => target === 1)
    const error = expectFailure(Parser.seq(token, token), [1, 2])
    expect(ParseError.toLspDiagnostic(error).range).toEqual({
      start: { line: 0, character: 1 },
      end: { line: 0, character: 2 }
    })
  })
})

describe("Syntax.lspDiagnostics", () => {
  it("converts every error of a tree as toLspDiagnostic does", () => {
    const number = Syntax.node(Ascii.decInt, "number").pipe(Parser.resumeAfter(Token.takeTill(",\n")))
    const tree = Syntax.parse(Parser.separated(number, Token.oneOf(",\n")), "1,😀,x\ny")
    const options = { encoding: "utf-16", source: "numbers", uri: "file:///n" } as const
    const all = Syntax.lspDiagnostics(tree, options)
    expect(all).toEqual(tree.errors.map((error) => ParseError.toLspDiagnostic(error, options)))
    expect(all.map((lspDiagnostic) => lspDiagnostic.range.start)).toEqual([
      { line: 0, character: 2 },
      { line: 0, character: 5 },
      { line: 1, character: 0 }
    ])
    expect(Syntax.lspDiagnostics(Syntax.parse(number, "1"))).toEqual([])
  })
})

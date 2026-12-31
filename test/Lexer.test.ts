import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { assert, describe, expect, it } from "@effect/vitest"
import { Ascii, Encoding, Lexer, ParseError, Parser, Token } from "../src/index.js"
import { fields, type Outline, outline, python, scn, showStatement } from "./layouts.js"
import { expectFailure, expectSuccess, peek, some } from "./utils.js"

const encode = (text: string) => new TextEncoder().encode(text)

/** The `IncorrectIndent` a parser fails with, as `[ordering, reference, actual]`, and where. */
const misindented = <A>(parser: Parser.Parser<A, unknown>, input: string) => {
  const error = expectFailure(parser, input)
  const cause = some(error.cause)
  assert.instanceOf(cause, Lexer.IncorrectIndent)
  return { cause: [cause.ordering, cause.reference, cause.actual], at: error.position }
}

describe("space", () => {
  const sc = Lexer.space({
    whitespace: Ascii.multispace1,
    lineComment: Lexer.lineComment("//"),
    blockComment: Lexer.blockComment("/*", "*/")
  })

  it("skips white space and comments in any order", () => {
    expectSuccess(sc, "", undefined)
    expectSuccess(sc, " /* a */// b\n\t//", undefined)
  })

  it("is not listed among what an error expected", () => {
    expect(expectFailure(Parser.preceded(sc, Ascii.digit1), " /* a */ x").expected).toEqual(["digit"])
  })

  it("fails at the end of the input when a comment is never closed", () => {
    const nested = Lexer.blockComment("/*", "*/", { nested: true })
    ;[sc, nested].forEach((parser) => {
      const error = expectFailure(Parser.alt(parser, Token.literal("/*")), "/* a")
      expect([error.offset, error.mode, error.expected]).toEqual([4, "Cut", ['"*/"']])
    })
    expect(expectFailure(nested, "/* /* */").offset).toBe(8)
  })

  it("balances nested comments of any depth", () => {
    const nested = Lexer.blockComment("(*", "*)", { nested: true })
    expect(peek(nested, "(* a (**) (* b *) *) c")).toMatchObject({ success: [" c", undefined] })
    const depth = 100_000
    expectSuccess(nested, "(*".repeat(depth) + "*)".repeat(depth), undefined)
  })

  it("skips bytes", () => {
    const bytes = Lexer.space({
      whitespace: Ascii.bytes.multispace1,
      lineComment: Lexer.lineComment(encode("#")),
      blockComment: Lexer.blockComment(encode("(*"), encode("*)"), { nested: true })
    })
    expectSuccess(Parser.preceded(bytes, Ascii.bytes.decInt), encode(" # é\n(* é (* *) *)1"), 1)
  })

  it("rejects empty delimiters", () => {
    expect(() => Lexer.lineComment("")).toThrow(RangeError)
    expect(() => Lexer.blockComment("", "*/", { nested: true })).toThrow(RangeError)
  })
})

describe("signed", () => {
  it("allows space after the sign", () => {
    const integer = Lexer.signed(Ascii.multispace0, Ascii.decUint)
    expectSuccess(integer, "- 12", -12)
    expectSuccess(integer, "+12", 12)
    expectSuccess(integer, "12", 12)
    expectSuccess(Lexer.signed(Ascii.multispace0, Ascii.decBigUint), "-12", -12n)
    expectFailure(integer, "--12")
  })
})

describe("column", () => {
  it("agrees with ParseError.lineColumn at every offset, visited in any order", () => {
    const input = "aé\n\t😀 b\n\n  \ud800c\r\nd"
    const offsets = globalThis.Array.from({ length: input.length + 1 }, (_, index) => index).filter(
      (index) => index !== input.indexOf("😀") + 1
    )
    const at = (offset: number) =>
      Parser.preceded(
        Token.take(0),
        Parser.make((state) => ((state.pos = offset), undefined))
      )
    const backwards = Parser.make((state) => {
      const visit = (offset: number) => {
        state.pos = offset
        return Lexer.column.step(state)
      }
      return [offsets.map(visit), Array.reverse(Array.reverse(offsets).map(visit))]
    })
    const expected = offsets.map((offset) => ParseError.lineColumn(input, offset).column)
    expect(Parser.parsePeek(backwards, input)).toMatchObject({ success: [input, [expected, expected]] })
    offsets.forEach((offset, index) => {
      expect(Parser.parsePeek(Parser.preceded(at(offset), Lexer.column), input)).toMatchObject({
        success: [input.slice(offset), expected[index]]
      })
    })
  })

  it("counts characters of bytes in their encoding", () => {
    const after = (options: Lexer.ColumnOptions) =>
      Parser.terminated(Lexer.columnWith(options), Token.restOf<Uint8Array>())
    const end = (options: Lexer.ColumnOptions) => Parser.preceded(Token.restOf<Uint8Array>(), Lexer.columnWith(options))
    expectSuccess(end({}), encode("a\né😀"), 3)
    expectSuccess(end({ encoding: Encoding.utf16be }), Encoding.utf16be.encode("a\n😀Ċb"), 4)
    expectSuccess(after({}), encode("a"), 1)
  })

  it("moves tabs to the next tab stop", () => {
    const column = (tabWidth: number) => Parser.preceded(Ascii.space0, Lexer.columnWith({ tabWidth }))
    expectSuccess(column(1), "\t \t", 4)
    expectSuccess(column(8), "\t", 9)
    expectSuccess(column(8), "  \t \t", 17)
    expect(() => Lexer.columnWith({ tabWidth: 0 })).toThrow(RangeError)
  })
})

describe("indentGuard", () => {
  it("compares the column after the space", () => {
    expectSuccess(Lexer.indentGuard(scn, "gt", 2), "\n  ", 3)
    expectSuccess(Lexer.indentGuard(scn, "eq", 3), "\n  ", 3)
    expectSuccess(Lexer.indentGuard(scn, "lt", 4), "\n  ", 3)
    expect(misindented(Lexer.indentGuard(scn, "lt", 3), "\n  ")).toEqual({
      cause: ["lt", 3, 3],
      at: { line: 2, column: 3 }
    })
  })

  it("fails recoverably", () => {
    expectSuccess(Parser.alt(Lexer.indentGuard(scn, "gt", 1), Ascii.alpha1), "a", "a")
  })
})

const show = (items: ReadonlyArray<Outline>): string =>
  items.map(({ items, text }) => (Array.isReadonlyArrayNonEmpty(items) ? `${text}(${show(items)})` : text)).join(" ")

describe("indentBlock", () => {
  const parsed = (input: string) => show(Parser.parseSync(outline, input))

  it("nests an outline", () => {
    expect(parsed("a\n  b\n    c # one\n\n    d\n  e\nf\n   g")).toBe("a(b(c d) e) f(g)")
    // A comment before an item moves it
    expect(parsed("a\n(**) b\n     c")).toBe("a(b c)")
  })

  it("parses Python's `if` blocks", () => {
    const source = "if a:\n  pass\n  if b:\n      pass\n  pass\npass\n"
    expect(Parser.parseSync(python, source).map(showStatement)).toEqual(["if a { pass; if b { pass }; pass }", "pass"])
  })

  it("rejects an item that lines up with no block", () => {
    expect(misindented(outline, "a\n    b\n  c")).toEqual({ cause: ["eq", 5, 3], at: { line: 3, column: 3 } })
    expect(misindented(outline, "a\n  b\n    c\n   d")).toEqual({ cause: ["eq", 5, 4], at: { line: 4, column: 4 } })
  })

  it("rejects a header without the block it requires", () => {
    expect(misindented(python, "if a:\npass")).toEqual({ cause: ["gt", 1, 1], at: { line: 2, column: 1 } })
    expect(expectFailure(python, "if a: pass").expected).toEqual(["indented block"])
    expect(expectFailure(python, "if a:\n").expected).toEqual(["indented block"])
  })

  it("compares tabs with spaces by the tab width", () => {
    const block = (options?: Lexer.IndentBlockOptions) => Lexer.indentBlock(scn, Ascii.alpha1, Ascii.alpha1, options)
    const mixed = "a\n\tb\n        c"
    expectSuccess(block({ tabWidth: 8 }), mixed, ["a", ["b", "c"]])
    expect(misindented(block(), mixed).cause).toEqual(["eq", 2, 9])
  })

  it("ends at a token on the line of the last item", () => {
    expect(peek(Lexer.indentBlock(scn, Ascii.alpha1, Ascii.alpha1), "a\n b c")).toMatchObject({
      success: ["c", ["a", ["b"]]]
    })
  })

  it("is not left-recursive through its items", () => {
    expect(Parser.leftRecursion(outline)).toEqual([])
  })
})

describe("nonIndented", () => {
  it("rejects an indented declaration", () => {
    expect(misindented(Lexer.nonIndented(scn, Ascii.alpha1), "\n a").cause).toEqual(["eq", 1, 2])
  })
})

describe("lineFold", () => {
  it("continues on more indented lines", () => {
    expectSuccess(fields, "to: ann\n bob\n   cat\nre:x y\nno:", [
      ["to", ["ann", "bob", "cat"]],
      ["re", ["x", "y"]],
      ["no", []]
    ])
  })

  it("nests", () => {
    const inner = Lexer.lineFold(scn, (sc) => Parser.repeat(Parser.preceded(sc, Ascii.digit1), { min: 1 }))
    const group: Parser.Parser<unknown, Lexer.IncorrectIndent> = Lexer.lineFold(scn, (sc) =>
      Parser.seq(
        Ascii.alpha1,
        Parser.opt(Parser.preceded(sc, inner)),
        Parser.opt(
          Parser.preceded(
            sc,
            Parser.suspend(() => group)
          )
        )
      )
    )
    // The inner folds end where they should, and leave the outer ones their own column
    expectSuccess(group, "a\n  1\n    2\n b\n   3\n  c", [
      "a",
      Option.some(["1", "2"]),
      Option.some(["b", Option.some(["3"]), Option.some(["c", Option.none(), Option.none()])])
    ])
    expect(misindented(group, "a\n  1\nb").cause).toEqual(["gt", 1, 1])
  })
})

describe("IncorrectIndent", () => {
  it("says what the column should be, and crosses a boundary in a ParseError", () => {
    const error = expectFailure(Lexer.nonIndented(scn, Ascii.alpha1), "  a")
    expect(error.message).toContain("incorrect indentation: column 3 should be equal to 1")
    const wire = Schema.encodeSync(ParseError.ParseError)(error)
    expect(Schema.decodeSync(ParseError.ParseError)(wire).message).toBe(error.message)
  })
})

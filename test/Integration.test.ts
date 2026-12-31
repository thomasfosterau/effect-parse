import * as Predicate from "effect/Predicate"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { assert, describe, expect, it, layer } from "@effect/vitest"
import { Ascii, Binary, Expression, Nom, Parser, ParserSchema, ParserStream, Token } from "../src/index.js"
import { eagerExpression } from "./eager.js"
import { allStrings } from "./generators.js"
import { expectFailure, expectSuccess, peek } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
describe("Expression", () => {
  const ws = <A, E>(parser: Parser.Parser<A, E>) => Parser.delimited(Ascii.space0, parser, Ascii.space0)
  const op = (text: string) => ws(Token.literal(text))
  const factorial = (count: number): number => (count <= 1 ? 1 : count * factorial(count - 1))

  const arithmetic: Parser.Parser<number, string> = Expression.make({
    operand: ws(
      Parser.alt(
        Ascii.decUint,
        Parser.delimited(
          op("("),
          Parser.suspend(() => arithmetic),
          op(")")
        )
      )
    ),
    operators: [
      Expression.prefix(op("-"), 4, (_, xValue: number) => -xValue),
      Expression.postfix(op("!"), 5, (xValue: number) => factorial(xValue)),
      Expression.infixRight(op("^"), 3, (length: number, _, right: number) => length ** right),
      Expression.infixLeft(op("*"), 2, (length: number, _, right: number) => length * right),
      Expression.infixLeft(op("/"), 2, (length: number, _, right: number) => length / right),
      Expression.infixLeft(op("+"), 1, (length: number, _, right: number) => length + right),
      Expression.infixLeft(op("-"), 1, (length: number, _, right: number) => length - right)
    ]
  })

  it("precedence and associativity", () => {
    expectSuccess(arithmetic, "1 + 2 * 3", 7)
    expectSuccess(arithmetic, "10 - 3 - 2", 5)
    expectSuccess(arithmetic, "2 ^ 3 ^ 2", 512)
    expectSuccess(arithmetic, "(1 + 2) * 3", 9)
    expectSuccess(arithmetic, "1 + 2 * 3 ^ 2", 19)
    expectSuccess(arithmetic, "2 * 3 / 4", 1.5)
  })

  it("prefix and postfix", () => {
    expectSuccess(arithmetic, "-2 ^ 2", 4)
    expectSuccess(arithmetic, "- -3", 3)
    expectSuccess(arithmetic, "3!", 6)
    expectSuccess(arithmetic, "-3! + 1", -5)
    expectSuccess(arithmetic, "2 * 3!", 12)
  })

  it("stops at unknown input", () => {
    expect(peek(arithmetic, "1 + 2 ]")).toEqual(Result.succeed(["]", 3]))
  })

  it("errors", () => {
    const err = expectFailure(arithmetic, "1 + ")
    expect(err.offset).toBe(4)
    const trailing = expectFailure(arithmetic, "1 + 2 3")
    expect(trailing.offset).toBe(6)
    expect(trailing.expected).toContain('"+"')
    expect(trailing.expected).toContain("end of input")
  })

  it("builds trees", () => {
    type Ast = number | { readonly op: string; readonly args: ReadonlyArray<Ast> }
    const operand: Parser.Parser<Ast, string> = Ascii.decUint
    const tree: Parser.Parser<Ast, string> = Expression.make({
      operand,

      operators: [
        Expression.infixLeft(Token.oneOf("+-"), 1, (firstAst: Ast, op, secondAst: Ast): Ast => ({
          op,
          args: [firstAst, secondAst]
        })),
        Expression.infixLeft(Token.oneOf("*/"), 2, (firstAst: Ast, op, secondAst: Ast): Ast => ({
          op,
          args: [firstAst, secondAst]
        }))
      ]
    })
    expectSuccess(tree, "1+2*3-4", {
      op: "-",
      args: [{ op: "+", args: [1, { op: "*", args: [2, 3] }] }, 4]
    })
  })

  it("reports the failure that merging every tie as it happens would", () => {
    // The operator loop leaves tied failures unmerged until they are read,
    // as `Parser.alt` does; `eagerExpression` is the algorithm it
    // replaced. Operators tie with each other, with the operand and with
    // nested alternatives, and a postfix call reruns the whole expression.
    type Make = (options: {
      readonly operand: Parser.Parser<unknown, unknown>
      readonly operators: ReadonlyArray<Expression.Operator<unknown, unknown>>
    }) => Parser.Parser<unknown, unknown>
    const lit = (text: string): Parser.Parser<string, unknown> => Token.literal(text)
    const grammars = (make: Make): ReadonlyArray<Parser.Parser<unknown, unknown>> => {
      const variants: ReadonlyArray<(self: () => Parser.Parser<unknown, unknown>) => Parameters<Make>[0]> = [
        (self) => ({
          operand: Parser.alt(lit("1"), Parser.delimited(lit("("), Parser.suspend(self), lit(")"))),
          operators: [
            Expression.prefix(lit("-"), 4, (_, item) => ["neg", item]),
            Expression.prefix(Parser.alt(lit("~"), lit("!")), 4, (_, item) => ["not", item]),
            Expression.postfix(lit("!"), 5, (item) => ["fact", item]),
            Expression.postfix(Parser.context(lit("?"), "query"), 5, (item) => ["opt", item]),
            Expression.infixRight(lit("^"), 3, (left, _, right) => ["^", left, right]),
            Expression.infixLeft(Parser.alt(lit("*"), lit("/")), 2, (left, _, right) => ["*", left, right]),
            Expression.infixLeft(lit("+"), 1, (left, _, right) => ["+", left, right]),
            Expression.infixLeft(lit("-"), 1, (left, _, right) => ["-", left, right])
          ]
        }),
        (self) => ({
          operand: Parser.alt(Parser.alt(lit("1"), lit("2")), Parser.context(lit("x"), "x")),
          operators: [
            Expression.postfix(lit("!"), 5, (item) => ["fact", item]),
            // A call suffix: its argument is a whole nested expression
            Expression.postfix(Parser.delimited(lit("("), Parser.suspend(self), lit(")")), 6, (item, arg) => [
              item,
              arg
            ]),
            Expression.infixLeft(Parser.preceded(lit("^"), Parser.failMessage("no ^")), 3, (left, _, right) => [
              left,
              right
            ]),
            Expression.infixLeft(Parser.preceded(lit("*"), Parser.cut(lit("*"))), 2, (left, _, right) => [
              "**",
              left,
              right
            ]),
            Expression.infixLeft(lit("+"), 1, (left, _, right) => ["+", left, right]),
            Expression.infixLeft(lit("-"), 1, (left, _, right) => ["-", left, right])
          ]
        }),
        (self) => ({
          operand: Parser.preceded(Parser.opt(lit("(")), lit("1")),
          operators: [
            Expression.prefix(lit("-"), 2, (_, item) => ["neg", item]),
            Expression.prefix(Parser.preceded(lit("+"), Parser.fail({ code: 1 })), 2, (_, item) => item),
            Expression.infixLeft(
              Parser.delimited(lit("("), Parser.suspend(self), lit(")")),
              1,
              (left, options, right) => [options, left, right]
            )
          ]
        })
      ]
      return variants.map((variant) => {
        const parser: Parser.Parser<unknown, unknown> = make(variant(() => parser))
        return Parser.seq(Parser.opt(Parser.seq(lit("x"), parser, lit("x"))), parser)
      })
    }
    const lazy = grammars(Expression.make)
    const eager = grammars(eagerExpression)
    const inputs = [
      ...allStrings(["1", "-", "!", "+", "(", ")", "^", "*", "x"], 3),
      "1+1*1",
      "-1!?^1",
      "1(1)(1+",
      "1(1+1)x",
      "1**1+",
      "(1(1)1",
      "x1+1x1",
      "~!1?!",
      "1(2(x)!)+"
    ]
    lazy.forEach((parser, index) =>
      inputs.forEach((input) =>
        expect(Parser.parse(parser, input), `grammar ${index} on "${input}"`).toEqual(
          Parser.parse(arrayAt(eager, index), input)
        )
      )
    )
  }, 60_000)
})

describe("ParserStream", () => {
  const line = Parser.terminated(Ascii.decInt, Token.literal("\n"))

  it.effect("parseMany across chunk boundaries", () =>
    Effect.gen(function* () {
      const program = Stream.make("1\n2", "3\n", "4", "5\n-6\n").pipe(ParserStream.parseMany(line), Stream.runCollect)
      expect(yield* program).toEqual([1, 23, 45, -6])
    })
  )

  it.effect("parseMany parses trailing input in complete mode", () =>
    Effect.gen(function* () {
      const word = Parser.terminated(Ascii.alpha1, Ascii.space0)
      const program = Stream.make("ab", "c d", "ef").pipe(ParserStream.parseMany(word), Stream.runCollect)
      expect(yield* program).toEqual(["abc", "def"])
    })
  )

  it.effect("parseMany fails with a ParseError", () =>
    Effect.gen(function* () {
      const program = Stream.make("1\n", "x\n").pipe(ParserStream.parseMany(line), Stream.runCollect)
      const exit = yield* Effect.exit(program)
      expect(Exit.isFailure(exit)).toBe(true)
      const error = yield* Effect.flip(program)
      assert(Predicate.isTagged(error, "ParseError"))
      expect(error.expected).toContain("digit")
    })
  )

  it.effect("parseMany over bytes", () =>
    Effect.gen(function* () {
      const frame = Binary.lengthTake(Binary.u8)
      const program = Stream.make(new Uint8Array([2, 1]), new Uint8Array([2, 1, 9]), new Uint8Array([0])).pipe(
        ParserStream.parseMany(frame),
        Stream.runCollect
      )
      expect(yield* program).toEqual([new Uint8Array([1, 2]), new Uint8Array([9]), new Uint8Array([])])
    })
  )

  it.effect("parseMany requires progress", () =>
    Effect.gen(function* () {
      const program = Stream.make("abc").pipe(ParserStream.parseMany(Parser.succeed(1)), Stream.runCollect)
      const error = yield* Effect.flip(program)
      assert(Predicate.isTagged(error, "ParseError"))
      expect(error.kind).toBe("Assert")
    })
  )

  class Sep extends Context.Service<Sep, string>()("Sep") {}

  layer(Layer.succeed(Sep, ";"))((it) => {
    it.effect("parseMany uses services from the stream context", () =>
      Effect.gen(function* () {
        const item = Parser.service(Sep).pipe(
          Parser.flatMap((sep) => Parser.terminated(Ascii.alpha1, Token.literal(sep)))
        )
        expect(yield* Stream.make("a;b", ";").pipe(ParserStream.parseMany(item), Stream.runCollect)).toEqual(["a", "b"])
      })
    )
  })

  it.effect("parseAll", () =>
    Effect.gen(function* () {
      const list = Parser.separated(Ascii.decInt, Token.literal(","))
      const program = Stream.make("1,2", "3,4").pipe(ParserStream.parseAll(list))
      expect(yield* program).toEqual([1, 23, 4])
    })
  )
})

describe("ParserSchema", () => {
  const Version = ParserSchema.make(
    Parser.struct({
      major: Ascii.decUint,
      minor: Parser.preceded(Token.literal("."), Ascii.decUint)
    }),
    { encode: ({ major, minor }) => `${major}.${minor}` }
  )

  it("decodes", () => {
    expect(Schema.decodeSync(Version)("1.2")).toEqual({ major: 1, minor: 2 })
  })

  it("encodes", () => {
    expect(Schema.encodeSync(Version)({ major: 3, minor: 4 })).toBe("3.4")
  })

  it("reports parse errors as issues", () => {
    expect(() => Schema.decodeSync(Version)("1.x")).toThrow(/expected digit/)
    expect(() => Schema.decodeUnknownSync(Version)(12)).toThrow(/Expected string/)
  })

  it("forbids encoding without a printer", () => {
    const parserSchema = ParserSchema.make(Ascii.decUint)
    expect(Schema.decodeSync(parserSchema)("7")).toBe(7)
    expect(() => Schema.encodeSync(parserSchema)(7)).toThrow(/Encoding is not supported/)
  })

  it("composes with other schemas", () => {
    const Point = Schema.Struct({ at: Version })
    expect(Schema.decodeSync(Point)({ at: "0.1" })).toEqual({ at: { major: 0, minor: 1 } })
  })

  it("validates the decoded type on the type side when one is given", () => {
    const Typed = ParserSchema.make(
      Parser.struct({
        major: Ascii.decUint,
        minor: Parser.preceded(Token.literal("."), Ascii.decUint)
      }),
      {
        encode: ({ major, minor }) => `${major}.${minor}`,
        type: Schema.Struct({ major: Schema.Int, minor: Schema.Int })
      }
    )
    expect(Schema.decodeSync(Typed)("1.2")).toEqual({ major: 1, minor: 2 })
    expect(Schema.encodeSync(Typed)({ major: 3, minor: 4 })).toBe("3.4")
    const is = Schema.is(Typed)
    expect(is({ major: 1, minor: 2 })).toBe(true)
    expect(is({ major: 1.5, minor: 2 })).toBe(false)
    expect(is(42)).toBe(false)
    // Encoding validates against the type before the printer sees the value
    expect(() => Schema.encodeUnknownSync(Typed)(42)).toThrow(/Expected object/)
    expect(() => Schema.encodeUnknownSync(Typed)({ major: 1.5, minor: 2 })).toThrow(/integer/)
  })

  it("leaves the type side unchecked without a decoded type", () => {
    // The documented opt-out: an opaque declaration accepts every value
    expect(Schema.is(Version)(42)).toBe(true)
    expect(Schema.is(Version)({ major: 1.5, minor: 2 })).toBe(true)
  })
})

describe("Nom", () => {
  it("hex color (nom README example)", () => {
    const hexPrimary = Nom.mapRes(
      Nom.takeWhileMN(2, 2, (character: string) => Ascii.isHexDigit(character)),
      (text) => Result.succeed(parseInt(text, 16))
    )
    const hexColor = Nom.preceded(Nom.tag("#"), Nom.tuple(hexPrimary, hexPrimary, hexPrimary))
    expectSuccess(hexColor, "#2F14DF", [47, 20, 223])
  })

  it("multi combinators", () => {
    const abc = Nom.tag("abc")
    expectSuccess(Nom.many0(abc), "abcabc", ["abc", "abc"])
    expectFailure(Nom.many1(abc), "")
    expectSuccess(Nom.manyMN(1, 2, abc), "abcabc", ["abc", "abc"])
    expectSuccess(Nom.count(abc, 2), "abcabc", ["abc", "abc"])
    expectSuccess(Nom.separatedList1(Nom.char(","), abc), "abc,abc", ["abc", "abc"])
    expectSuccess(Nom.separatedList0(Nom.char(","), abc), "", [])
    expectSuccess(Nom.manyTill(abc, Nom.tag("end")), "abcend", [["abc"], "end"])
    expectSuccess(
      Nom.foldMany0(
        abc,
        () => 0,
        (count) => count + 1
      ),
      "abcabcabc",
      3
    )
    expectSuccess(
      Nom.foldMany1(
        abc,
        () => 0,
        (count) => count + 1
      ),
      "abc",
      1
    )
    expectSuccess(
      Nom.foldManyMN(
        1,
        2,
        abc,
        () => 0,
        (count) => count + 1
      ),
      "abcabc",
      2
    )
  })

  it("combinators", () => {
    expectSuccess(Nom.value(42, Nom.tag("x")), "x", 42)
    expectSuccess(Nom.recognize(Nom.pair(Nom.alpha1, Nom.digit1)), "ab12", "ab12")
    expectSuccess(Nom.consumed(Nom.map(Nom.digit1, Number)), "12", ["12", 12])
    expectSuccess(
      Nom.verify(Nom.alpha1, (text) => text.length === 2),
      "ab",
      "ab"
    )
    expectSuccess(
      Nom.mapOpt(Nom.digit1, (text) => (text === "1" ? Option.some(1) : Option.none())),
      "1",
      1
    )
    expectSuccess(Nom.isA("ab"), "abba", "abba")
    expectSuccess(Nom.isNot(";"), "abc", "abc")
    expectSuccess(Nom.takeWhile1(Ascii.isAlpha), "abc", "abc")
    expectSuccess(
      Nom.takeTill1((character: string) => character === ";"),
      "abc",
      "abc"
    )
    expectSuccess(Nom.tagNoCase("hello"), "HELLO", "HELLO")
    expectSuccess(Nom.double, "1e2", 100)
    expectSuccess(Nom.recognizeFloat, "-1.5", "-1.5")
    expectSuccess(Nom.consumed(Nom.success(1)), "", ["", 1])
    expectFailure(Nom.fail, "")
    expect(expectFailure(Nom.context("thing", Nom.tag("x")), "y").context).toEqual(["thing"])
  })
})

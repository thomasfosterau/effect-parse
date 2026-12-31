import * as Array from "effect/Array"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as String from "effect/String"
import { describe, expect, it } from "@effect/vitest"
import * as Arithmetic from "../examples/arithmetic.js"
import * as Http from "../examples/http.js"
import * as Ini from "../examples/ini.js"
import * as Jq from "../examples/jq.js"
import * as JsonFast from "../examples/json-fast.js"
import * as JsonSyntax from "../examples/json-syntax.js"
import { jsonGrammar } from "../examples/json-text.js"
import * as Json from "../examples/json.js"
import { toSvg } from "../examples/railroad.js"
import * as Sexpr from "../examples/sexpr.js"
import { Ascii, Binary, Expression, Grammar, Parser, Syntax, Text, Token } from "../src/index.js"
import { allStrings } from "./generators.js"

type Any = Parser.Parser<any, any, never, any>

const lit = Token.literal
const firstParser = lit("a")
const secondParser = lit("b")

/** The body of the start rule, in both notations. */
const bodies = (parser: Any): readonly [w3c: string, iso: string] => {
  const named = Parser.named(Parser.seq(parser), "p")
  const body = (text: string) =>
    text
      .split("\n")[0]
      ?.replace(/^\S+ +(::)?= /, "")
      .replace(/ ;$/, "") ?? ""
  return [body(Grammar.toEbnf(named)), body(Grammar.toEbnf(named, { dialect: "iso" }))]
}

const examples = {
  json: Json.json,
  "json-text": jsonGrammar(Text.utf8),
  "json-fast": JsonFast.jsonGrammar(Text.string),
  "json-syntax": JsonSyntax.json,
  ini: Ini.ini,
  jq: Jq.program,
  evaluate: Arithmetic.evaluate,
  ast: Arithmetic.ast,
  lex: Arithmetic.lex,
  tokens: Arithmetic.tokens,
  http: Http.request
} satisfies Readonly<Record<string, Any>>

describe("Grammar.describe", () => {
  it("makes rules of named parsers, rules and suspended parsers", () => {
    type Nested = ReadonlyArray<Nested>
    const nested: Parser.Parser<Nested> = Parser.delimited(
      lit("["),
      Parser.repeat(Parser.suspend(() => nested)),
      lit("]")
    )
    const digits = Ascii.digit1.pipe(Parser.named("digits"))
    const body = Parser.seq(digits, nested)
    const rule = Parser.rule("rule", () => body)
    expect(Grammar.describe(Parser.preceded(Ascii.digit1, rule)).rules.map((result) => result.name)).toEqual([
      "start",
      "rule",
      "digits",
      "rule_2"
    ])
    expect(Grammar.describe(nested)).toEqual({
      start: "start",
      rules: [
        {
          name: "start",
          term: {
            _tag: "Seq",
            terms: [
              { _tag: "Terminal", token: { _tag: "Literal", value: "[", caseless: false } },
              {
                _tag: "Repeat",
                term: { _tag: "NonTerminal", name: "start" },
                min: 0,
                max: Infinity,
                separator: Option.none()
              },
              { _tag: "Terminal", token: { _tag: "Literal", value: "]", caseless: false } }
            ]
          }
        }
      ]
    })
  })

  it("calls a suspended parser what its label says, and keeps names apart", () => {
    const value: Parser.Parser<string> = Parser.terminated(
      Parser.alt(
        firstParser,
        Parser.taken(
          Parser.seq(
            lit("("),
            Parser.suspend(() => value),
            lit(")")
          )
        )
      ).pipe(Parser.expected("value")),
      Ascii.space0
    )
    const other = secondParser.pipe(Parser.named("value"))
    expect(Grammar.toEbnf(Parser.seq(other, value))).toBe(
      ["start   ::= value value_2", 'value   ::= "b"', 'value_2 ::= ("a" | "(" value_2 ")") [#x9#x20]*'].join("\n")
    )
  })

  it("follows a rule through its other names, and suspends that go nowhere", () => {
    const rule = Parser.rule("a", () => firstParser)
    expect(Grammar.toEbnf(Parser.seq(rule, rule.pipe(Parser.named("b"))))).toBe(
      ["start ::= a b", 'a     ::= "a"', 'b     ::= "a"'].join("\n")
    )
    const loop: Parser.Parser<string> = Parser.suspend(() => loop)
    expect(Grammar.toEbnf(loop)).toBe("start ::= /* never matches */")
    const one: Parser.Parser<string> = Parser.suspend(() => two)
    const two: Parser.Parser<string> = Parser.suspend(() => one)
    expect(Grammar.toEbnf(Parser.seq(firstParser, one))).toBe('start ::= "a" /* never matches */')
  })

  it("describes only part of a grammar that never ends", () => {
    const endless = (): Parser.Parser<string> => Parser.seqWith([firstParser, Parser.suspend(endless)], (text) => text)
    const { rules } = Grammar.describe(endless())
    expect(rules.length).toBe(1000)
    expect(Grammar.toEbnf(endless())).toContain("/* a rule beyond the size limit */")
  })

  it("finds the characters that a predicate accepts", () => {
    const set = (parser: Any) => bodies(parser)[0]
    expect(set(Token.oneOf((character: string) => character === '"' || character < " "))).toBe('[#x0-#x1F"]')
    expect(set(Token.oneOf<Uint8Array>((code) => code === 0x20 || code > 0x7f))).toBe("[^#x0-#x1F!-#x7F]")
    expect(set(Text.string.takeWhile((character: string) => character !== "a", { min: 1 }))).toBe("[^a]+")
    // Bytes and characters disagree on what is below 32, and neither kind of token has a `kind`
    const control = (code: number) => code < 32
    expect(set(Token.oneOf<Uint8Array>(control))).toBe("/* control */")
    expect(Grammar.toEbnf(Arithmetic.tokens)).toContain("/* OpenParen */")
    expect(set(Token.oneOf((character: string) => String.isNonEmpty(character.normalize())))).toMatch(/^\/\*/)
    // Unicode properties have too many ranges to list
    expect(set(Text.string.oneOf(Text.isLetter))).toBe("/* isLetter */")
  })
})

describe("Grammar.toEbnf", () => {
  it("writes the example grammars", () => {
    expect(Grammar.toEbnf(Json.json)).toMatchSnapshot("json")
    expect(Grammar.toEbnf(Json.json, { dialect: "iso" })).toMatchSnapshot("json, iso")
    expect(Grammar.toEbnf(Ini.ini)).toMatchSnapshot("ini")
    expect(Grammar.toEbnf(Jq.program)).toMatchSnapshot("jq")
  })

  class Service extends Context.Service<Service, string>()("Service") {}

  const make = Parser.make<string>(() => "", "custom")
  const cases: ReadonlyArray<readonly [name: string, parser: Any, w3c: string, iso: string]> = [
    // Constants
    ["make", make, "/* custom */", "? custom ?"],
    ["gen", Parser.gen(function* () { return yield* firstParser }), "/* gen */", "? gen ?"], // prettier-ignore
    ["succeed", Parser.succeed(1), "/* nothing */", "? nothing ?"],
    ["sync", Parser.sync(() => 1), "/* nothing */", "? nothing ?"],
    ["location", Parser.location, "/* nothing */", "? nothing ?"],
    ["restLen", Token.restLen, "/* nothing */", "? nothing ?"],
    ["service", Parser.provideService(Parser.service(Service), Service, ""), "/* nothing */", "? nothing ?"],
    ["reject", Parser.reject, "/* never matches */", "? never matches ?"],
    ["eof", Parser.eof, "/* end of input */", "? end of input ?"],
    // Tokens
    ["any", Token.any, "[#x0-#x10FFFF]", "? any token ?"],
    ["literal", lit(`say "it's"\n`), `'say "it' "'s" '"' #xA`, `'say "it', "'s", '"', ? U+000A ?`],
    ["literal of bytes", lit(new Uint8Array([71, 0])), '"G" #x0', '"G", ? U+0000 ?'],
    ["literal of tokens", lit(["if", 1]), '/* ["if", 1] */', '? ["if", 1] ?'],
    ["empty literal", lit(""), "/* nothing */", "? nothing ?"],
    ["caseless", Ascii.caseless("e1"), '[Ee] "1"', '? "e1" in any case ?'],
    ["oneOf", Token.oneOf("+-"), "[+-]", '"+" | "-"'],
    ["oneOf hexadecimal", Token.oneOf("\tA]"), "[#x9#x41#x5D]", "? [#x9#x41#x5D] ?"],
    ["noneOf", Token.noneOf('"'), '[^"]', '? [^"] ?'],
    ["take", Token.take(2), "[#x0-#x10FFFF] [#x0-#x10FFFF]", "2 * ? any token ?"],
    ["takeWhile", Ascii.digit1, "[0-9]+", "? [0-9] ?, {? [0-9] ?}"],
    ["takeUntil", Token.takeUntil("*/"), '/* text up to "* /" */', '? text up to "*/" ?'],
    ["takeUntilAny", Token.takeUntilAny(["a", "?"]), '/* text up to "a" or "?" */', '? text up to "a" or "U+003F" ?'],
    ["rest", Token.rest, "[#x0-#x10FFFF]*", "{? any token ?}"],
    ["fixed", Binary.u8, "[#x0-#x10FFFF]", "? any token ?"],
    ["tillLineEnding", Ascii.tillLineEnding, "[^#xA#xD]*", "{? [^#xA#xD] ?}"],
    ["identifier", Text.string.identifier, "/* Unicode identifier */", "? Unicode identifier ?"],
    ["bom", Text.string.bom, "#xFEFF?", "[? U+FEFF ?]"],
    ["escaped", Ascii.takeEscaped(Ascii.alpha1, "\\", Token.oneOf("n")), '([A-Za-z] | "\\" "n")*', '{? [A-Za-z] ? | "\\", "n"}'], // prettier-ignore
    // Functions of the output
    ["map", Parser.map(firstParser, () => 1), '"a"', '"a"'],
    ["tryMap", Parser.tryMap(firstParser, Result.succeed), '"a"', '"a"'],
    ["filter", Parser.filter(firstParser, () => true), '"a" /* only some */', '"a", ? only some ?'],
    ["filter named", Parser.filter(firstParser, Boolean), '"a" /* only Boolean */', '"a", ? only Boolean ?'],
    [
      "filter labelled",
      Parser.expected(Parser.filter(firstParser, Boolean), "x"),
      '"a" /* only x */',
      '"a", ? only x ?'
    ],
    ["filterMap", Parser.filterMap(firstParser, () => Option.none()), '"a" /* only some */', '"a", ? only some ?'],
    ["flatMap", Parser.flatMap(firstParser, () => secondParser), '"a" /* not described */', '"a", ? not described ?'],
    // One parser inside, unchanged
    ["taken and errors", firstParser.pipe(Parser.taken, Parser.cut, Parser.quiet, Parser.context("x"), Parser.span), '"a"', '"a"'], // prettier-ignore
    ["trace", Parser.trace(firstParser, "x"), '"a"', '"a"'],
    ["withFastPath", Parser.withFastPath(firstParser, () => Parser.Defer), '"a"', '"a"'],
    ["resumeAfter", Parser.resumeAfter(firstParser, secondParser), '"a"', '"a"'],
    ["Syntax.token", Syntax.token(firstParser), '"a"', '"a"'],
    // Control
    ["opt", Parser.opt(Parser.seq(firstParser, secondParser)), '("a" "b")?', '["a", "b"]'],
    ["opt of a repetition", Parser.opt(Ascii.digit1), "[0-9]*", "{? [0-9] ?}"],
    ["peek", Parser.peek(firstParser), '/* followed by "a" */', '? followed by "a" ?'],
    ["not", Parser.not(firstParser), '/* not followed by "a" */', '? not followed by "a" ?'],
    // Sequencing and choice
    [
      "seq",
      Parser.seq(firstParser, Parser.seq(secondParser, firstParser), Parser.empty),
      '"a" "b" "a"',
      '"a", "b", "a"'
    ],
    ["struct", Parser.struct({ a: firstParser, b: secondParser }), '"a" "b"', '"a", "b"'],
    ["zipWith", Parser.zipWith(firstParser, secondParser, () => 1), '"a" "b"', '"a", "b"'],
    ["alt", Parser.seq(firstParser, Parser.alt(firstParser, secondParser)), '"a" ("a" | "b")', '"a", ("a" | "b")'],
    ["alt with nothing", Parser.alt(firstParser, secondParser, Parser.empty), '("a" | "b")?', '["a" | "b"]'],
    [
      "permutation",
      Parser.permutation(firstParser, secondParser),
      '/* permutation, of: "a"; "b" */',
      '? permutation, of: "a"; "b" ?'
    ],
    // Dispatch: on the text read, on a byte, on a peek, on another value, on a function
    ["dispatch", Parser.dispatch(Token.any, { x: firstParser, 1: secondParser }, Parser.eof), '"1" "b" | "x" "a" | [#x0-#x10FFFF] /* end of input */', '"1", "b" | "x", "a" | ? any token ?, ? end of input ?'], // prettier-ignore
    ["dispatch on a word", Parser.dispatch(Ascii.alpha1, { if: firstParser }), '"if" "a"', '"if", "a"'],
    ["dispatch on a byte", Parser.dispatch(Binary.u8, { 65: Binary.u8 }), '"A" [#x0-#x10FFFF]', '"A", ? any token ?'],
    ["dispatch on a digit or byte", Parser.dispatch(Token.any, { 1: firstParser, 2: secondParser }), '[#x0-#x10FFFF] ("a" | "b")', '? any token ?, ("a" | "b")'], // prettier-ignore
    [
      "dispatch on a peek",
      Parser.dispatch(Parser.peek(Token.any), { a: firstParser, b: secondParser }),
      '"a" | "b"',
      '"a" | "b"'
    ],
    ["dispatch on a value", Parser.dispatch(Parser.as(firstParser, "x"), { x: secondParser }), '"a" "b"', '"a", "b"'],
    [
      "dispatch on a function",
      Parser.dispatch(firstParser, () => secondParser),
      '"a" /* not described */',
      '"a", ? not described ?'
    ],
    // Repetition
    ["repeat", Parser.repeat(firstParser), '"a"*', '{"a"}'],
    ["repeat 2", Parser.repeat(firstParser, 2), '"a" "a"', '2 * "a"'],
    ["repeat 2..", Parser.repeat(firstParser, { min: 2 }), '"a" "a" "a"*', '2 * "a", {"a"}'],
    ["repeat 1..3", Parser.repeat(firstParser, { min: 1, max: 3 }), '"a" ("a" "a"?)?', '"a", 2 * ["a"]'],
    ["repeat 100", Parser.repeat(firstParser, 100), '"a"+ /* 100 times */', '100 * "a"'],
    ["repeat ..100", Parser.repeat(firstParser, { max: 100 }), '"a"* /* 0 to 100 times */', '100 * ["a"]'],
    ["repeat 0", Parser.repeat(firstParser, 0), "/* nothing */", "? nothing ?"],
    ["fold", Parser.fold(firstParser, { init: () => 0, f: (count) => count + 1 }), '"a"*', '{"a"}'],
    ["repeatTill", Parser.repeatTill(firstParser, secondParser), '"a"* "b"', '{"a"}, "b"'],
    ["separated", Parser.separated(firstParser, secondParser), '("a" ("b" "a")*)?', '["a", {"b", "a"}]'],
    ["separated 1", Parser.separated(firstParser, secondParser, 1), '"a"', '"a"'],
    [
      "separated 2..",
      Parser.separated(firstParser, secondParser, { min: 2 }),
      '"a" ("b" "a")+',
      '"a", "b", "a", {"b", "a"}'
    ],
    [
      "separatedFoldl1",
      Parser.separatedFoldl1(firstParser, secondParser, (line) => line),
      '"a" ("b" "a")*',
      '"a", {"b", "a"}'
    ],
    // Expressions
    ["Expression.make", Expression.make({ operand: Ascii.digit1, operators: [Expression.prefix(lit("-"), 3, (_, text: string) => text), Expression.postfix(lit("!"), 4, (text: string) => text), Expression.infixLeft(lit("+"), 1, (line: string) => line), Expression.infixLeft(lit("*"), 2, (line: string) => line)] }), '"-"* [0-9]+ "!"* (("+" | "*") "-"* [0-9]+ "!"*)*', '{"-"}, ? [0-9] ?, {? [0-9] ?}, {"!"}, {("+" | "*"), {"-"}, ? [0-9] ?, {? [0-9] ?}, {"!"}}'], // prettier-ignore
    ["Expression.make, no operators", Expression.make({ operand: firstParser, operators: [] }), '"a"', '"a"']
  ]

  it.each(cases)("writes %s", (_, parser, w3c, iso) => {
    expect(bodies(parser)).toEqual([w3c, iso])
  })

  it("makes names that the notation allows, and keeps them apart", () => {
    const parser = Parser.seq(
      Parser.named(firstParser, "a b"),
      Parser.named(secondParser, "a-b"),
      Parser.named(secondParser, "a_b"),
      Parser.named(secondParser, "1")
    )
    expect(Grammar.toEbnf(parser).split("\n")[0]).toBe("start ::= a_b a-b a_b_2 _1")
    expect(Grammar.toEbnf(parser, { dialect: "iso" }).split("\n")[0]).toBe("start  = a b, a b 2, a b 3, rule 1 ;")
  })
})

describe("Grammar.toRailroad", () => {
  it("is plain JSON that a renderer draws: the diagrams in the guide", async () => {
    const json = Grammar.toRailroad(Json.json)
    expect(structuredClone(json)).toEqual(json)
    await expect(toSvg(json)).toMatchFileSnapshot("../docs/json-grammar.svg")
  })

  it("lays out every kind of term", () => {
    const term = (parser: Any) => Grammar.toRailroad(parser).rules[0]?.diagram
    const [skip, item, other] = [{ type: "Skip" }, { type: "Terminal", text: "a" }, { type: "Terminal", text: "b" }]
    const comment = (text: string) => ({ type: "Comment", text })
    expect(term(Parser.empty)).toEqual(skip)
    expect(term(Parser.reject)).toEqual(comment("never matches"))
    expect(term(Parser.eof)).toEqual(comment("end of input"))
    expect(term(lit(" "))).toEqual({ type: "Terminal", text: '" "' })
    expect(term(Parser.repeat(firstParser, { min: 1 }))).toEqual({ type: "OneOrMore", item, separator: skip })
    expect(term(Parser.separated(firstParser, secondParser))).toEqual({ type: "ZeroOrMore", item, separator: other })
    expect(term(Parser.separated(firstParser, secondParser, { max: 3 }))).toEqual({
      type: "Optional",
      item: { type: "OneOrMore", item, separator: { type: "Sequence", items: [other, comment("1 to 3 times")] } }
    })
    const everything = Parser.seq(
      Parser.alt(firstParser, secondParser),
      Parser.opt(Parser.named(firstParser, "n")),
      Parser.repeat(firstParser),
      Parser.filter(firstParser, Boolean),
      Token.oneOf("xy"),
      Parser.not(firstParser)
    )
    expect(term(Parser.not(everything))).toEqual(
      comment('not followed by "a" or "b" optional n "a" (0 or more times) "a" (only Boolean) [xy] not followed by "a"')
    )
    expect(
      term(
        Parser.permutation(
          firstParser,
          Parser.make(() => 1)
        )
      )
    ).toEqual(comment('permutation, of: "a"; not described'))
  })
})

describe("Grammar.lint", () => {
  it("reports nothing on the bundled examples", () => {
    Record.toEntries<string, Any>(examples).forEach(([name, parser]) => expect(Grammar.lint(parser), name).toEqual([]))
    expect(Grammar.lint(Sexpr.program)).toEqual([])
    ;[Ascii.float, Ascii.decInt, Text.utf8.float, Ascii.lineEnding].forEach((parser: Any) =>
      expect(Grammar.lint(parser)).toEqual([])
    )
  })

  /** The alternatives shadowed in an `alt` of `parsers`, but not in an `alt` inside one. */
  const shadowed = (...parsers: ReadonlyArray<Any>) =>
    Grammar.lint(
      Parser.alt(...parsers.map((parser) => Parser.named(parser, "inner"))).pipe(Parser.named("outer"))
    ).flatMap((lint) =>
      Predicate.isTagged(lint, "ShadowedAlternative") && lint.rule === "outer" ? [[lint.index, lint.by]] : []
    )

  it("finds alternatives shadowed by an earlier one", () => {
    expect(Grammar.lint(Parser.alt(lit("="), lit("==")).pipe(Parser.named("op")))).toEqual([
      { _tag: "ShadowedAlternative", rule: "op", index: 1, by: 0 }
    ])
    expect(shadowed(lit("=="), lit("="))).toEqual([])
    expect(shadowed(firstParser, secondParser, lit("ab"), lit("ba"))).toEqual([
      [2, 0],
      [3, 1]
    ])
    // The tokens of an earlier set, a run that needs only its first, and one that can't fail
    expect(shadowed(Ascii.digit1, lit("0x"))).toEqual([[1, 0]])
    expect(shadowed(Ascii.caseless("in"), lit("Int"))).toEqual([[1, 0]])
    expect(shadowed(Parser.opt(firstParser), secondParser)).toEqual([[1, 0]])
    expect(
      shadowed(
        Ascii.digit0,
        Parser.make(() => 1)
      )
    ).toEqual([[1, 0]])
    expect(shadowed(lit([1]), lit([1, 2]), lit([2]))).toEqual([[1, 0]])
    // Through rules and an `alt` whose every branch is covered
    const word = Parser.rule("word", () => Ascii.alpha1)
    expect(shadowed(word, Parser.alt(firstParser, lit("bc")))).toEqual([[1, 0]])
    expect(shadowed(firstParser, Parser.alt(firstParser, secondParser))).toEqual([])
  })

  it("leaves alone what an earlier alternative may still reject", () => {
    expect(shadowed(Parser.filter(firstParser, Boolean), lit("ab"))).toEqual([])
    expect(shadowed(Parser.terminated(firstParser, Parser.not(secondParser)), lit("ab"))).toEqual([])
    expect(
      shadowed(
        Parser.flatMap(firstParser, () => secondParser),
        lit("ac")
      )
    ).toEqual([])
    expect(
      shadowed(
        Parser.make(() => 1),
        firstParser
      )
    ).toEqual([])
    expect(
      shadowed(
        Token.oneOf<ReadonlyArray<{ readonly kind: string }>>((target) => target.kind === "x"),
        Token.any
      )
    ).toEqual([])
  })

  it("is right about every pair of these parsers", () => {
    const parser = lit("c")
    const pool: ReadonlyArray<Any> = [
      firstParser,
      lit("ab"),
      Token.oneOf("ab"),
      Token.noneOf("a"),
      Token.any,
      Token.take(2),
      Token.takeWhile("ab", { min: 1 }),
      Token.takeWhile("a", { min: 1, max: 2 }),
      Token.takeWhile("a", 2),
      Token.rest,
      Parser.seq(Parser.opt(firstParser), Token.any),
      Parser.seq(Parser.alt(firstParser, lit("ab")), parser),
      Parser.seq(Parser.alt(lit("ab"), firstParser), Parser.opt(parser)),
      Parser.seq(Token.takeWhile("a", { min: 1 }), secondParser),
      Parser.seq(firstParser, Parser.repeat(secondParser)),
      Parser.repeat(lit("ab"), { min: 1 }),
      Parser.repeat(firstParser, 2),
      Parser.separated(firstParser, secondParser, { min: 1 }),
      Parser.separated(firstParser, secondParser, { min: 2 }),
      Parser.separatedFoldl1(Token.oneOf("ac"), secondParser, (line) => line),
      Parser.repeatTill(firstParser, secondParser),
      Parser.dispatch(Token.any, { a: secondParser, b: Parser.empty }),
      Parser.seq(Parser.peek(firstParser), Token.any),
      Parser.seq(Parser.not(firstParser), Token.any),
      Parser.seq(firstParser, Parser.eof),
      Parser.backtrack(Parser.seq(Parser.opt(Parser.cut(lit("ab"))), firstParser)),
      Parser.backtrack(Parser.opt(Parser.seq(firstParser, Parser.cut(secondParser)))),
      Ascii.takeEscaped(firstParser, "b", parser)
    ]
    const inputs = allStrings(["a", "b", "c"], 4)
    const matches = pool.map((part) => inputs.map((input) => Result.isSuccess(Parser.parsePeek(part, input))))
    const pairs = pool.flatMap((first, index) =>
      pool.flatMap((second, innerIndex) =>
        Array.isArrayEmpty(shadowed(first, second)) ? [] : [[index, innerIndex] as const]
      )
    )
    const wrong = pairs.flatMap(([index, innerIndex]) =>
      inputs
        .filter((_, position) => matches[innerIndex]?.[position] === true && matches[index]?.[position] !== true)
        .map((input) => `${index} before ${innerIndex} on ${input}`)
    )
    expect(wrong).toEqual([])
    expect(pairs.length).toBeGreaterThan(50)
  })

  const stalls = (parser: Any) => Grammar.lint(Parser.named(parser, "p")).filter(Predicate.isTagged("NullableRepeat"))
  const stalled = [{ _tag: "NullableRepeat", rule: "p" }]

  it("finds repetitions of what can match nothing", () => {
    expect(stalls(Parser.repeat(Ascii.digit0))).toEqual(stalled)
    expect(stalls(Parser.repeat(Parser.alt(firstParser, Parser.eof)))).toEqual(stalled)
    expect(stalls(Parser.repeatTill(Parser.opt(firstParser), secondParser))).toEqual(stalled)
    expect(stalls(Parser.separated(firstParser, Ascii.space0))).toEqual(stalled)
    expect(stalls(Parser.separatedFoldl1(firstParser, Ascii.space0, (line) => line))).toEqual(stalled)
    expect(stalls(Ascii.takeEscaped(Ascii.alpha0, "\\", firstParser))).toEqual(stalled)
  })

  it("leaves alone repetitions that make progress, or may", () => {
    expect(stalls(Parser.repeat(Ascii.digit1))).toEqual([])
    expect(stalls(Parser.separated(Ascii.digit0, lit(",")))).toEqual([])
    expect(stalls(Parser.separated(firstParser, Ascii.space0, 1))).toEqual([])
    expect(stalls(Parser.repeat(Parser.filter(Ascii.digit0, String.isNonEmpty)))).toEqual([])
    expect(stalls(Parser.repeat(Parser.make(() => 1)))).toEqual([])
    expect(stalls(Ascii.escaped(Ascii.alpha0, "\\", firstParser))).toEqual([])
  })

  it("finds left recursion that no rule stops", () => {
    const expr: Parser.Parser<string> = Parser.alt(
      Parser.taken(Parser.seq(Parser.suspend(() => expr), lit("-"), Ascii.digit1)), // prettier-ignore
      Ascii.digit1
    ).pipe(Parser.named("expr"))
    expect(Grammar.lint(expr)).toEqual([{ _tag: "LeftRecursion", rule: "expr", path: ["expr", "expr"] }])

    const rule: Parser.Parser<string> = Parser.rule("rule", () =>
      Parser.alt(Parser.taken(Parser.seq(inner, lit("-"))), Ascii.digit1)
    )
    const inner: Parser.Parser<string> = Parser.suspend(() => named)
    const named = Parser.taken(Parser.seq(rule, firstParser)).pipe(Parser.named("inner"))
    expect(Grammar.lint(rule)).toEqual([])
    expect(Parser.leftRecursion(rule).length).toBeGreaterThan(0)
  })

  it("finds recursive parsers with no name", () => {
    const list: Parser.Parser<string> = Parser.taken(
      Parser.seq(lit("("), Parser.repeat(Parser.suspend(() => list)), lit(")"))
    )
    const outer = Parser.named(Parser.seq(firstParser, list), "outer")
    expect(Grammar.lint(outer)).toEqual([{ _tag: "UnnamedRule", path: ["outer", "rule"] }])
    const labelled: Parser.Parser<string> = Parser.taken(
      Parser.seq(lit("("), Parser.repeat(Parser.suspend(() => labelled)), lit(")"))
    ).pipe(Parser.context("list"))
    expect(Grammar.lint(Parser.seq(firstParser, labelled))).toEqual([])
  })

  it.effect("agrees with what running the parsers does", () =>
    Effect.gen(function* () {
      const stall = yield* Effect.flip(Parser.parseEffect(Parser.repeat(Ascii.digit0), "x"))
      expect(stall.message).toContain("must always consume")
    })
  )
})

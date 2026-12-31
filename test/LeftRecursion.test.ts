/**
 * `Parser.rule`: left-recursive grammars against the same grammars
 * refactored by hand, in every backend, streamed and as syntax trees.
 */
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "@effect/vitest"

import { Ascii, Compiler, Input, ParseError, Parser, ParserStream, Syntax, Token } from "../src/index.js"
import { at as arrayAt } from "../src/internal/array.js"
import { allStrings, rng } from "./generators.js"
import { expectFailure, expectSuccess } from "./utils.js"

const backends = ["closure", "jit", "wasm"] as const
const lit = Token.literal

type Tree = string | readonly [left: Tree, op: string, right: Tree]
type Grammar<A> = Parser.Parser<A, unknown>

/** What a parse gives, with everything an error says. */
const outcome = (result: Result.Result<unknown, any>) =>
  Result.isSuccess(result)
    ? { value: result.success }
    : {
        offset: result.failure.offset,
        mode: result.failure.mode,
        message: result.failure.message,
        kind: result.failure.kind
      }

/** What a parse gives, whatever the grammar's shape: the order of an error's expectations depends on it. */
const comparable = (result: Result.Result<unknown, any>) =>
  Result.isSuccess(result)
    ? { value: result.success }
    : {
        offset: result.failure.offset,
        mode: result.failure.mode,
        expected: Array.sort(result.failure.expected, Order.String)
      }

/** Asserts that `rule` gives what `byHand` does, expectations included, on every input, and in every backend. */
const sameAsByHand = <A>(rule: Grammar<A>, byHand: Grammar<A>, inputs: ReadonlyArray<string>) => {
  const compiled = backends.map((backend) => Compiler[backend](rule))
  inputs.forEach((input) => {
    const result = Parser.parse(rule, input)
    expect(comparable(result), input).toEqual(comparable(Parser.parse(byHand, input)))
    compiled.forEach((parser) => {
      expect(outcome(Parser.parse(parser, input)), input).toEqual(outcome(result))
      expect(outcome(Parser.parsePartial(parser, input)), input).toEqual(outcome(Parser.parsePartial(rule, input)))
    })
  })
}

const digit = Ascii.digit1
const infix = (firstTree: Tree, op: string, secondTree: Tree): Tree => [firstTree, op, secondTree]
const triple = ([firstTree, op, secondTree]: readonly [Tree, string, Tree]): Tree => [firstTree, op, secondTree]

/** Sums of products, with parentheses: two directly left-recursive rules, and right recursion through both. */
const sum: Parser.Parser<Tree> = Parser.rule("sum", () =>
  Parser.alt(
    Parser.seq(sum, lit("+"), product).pipe(Parser.map(triple)),
    Parser.seq(sum, lit("-"), product).pipe(Parser.map(triple)),
    product
  )
)
const product: Parser.Parser<Tree> = Parser.rule("product", () =>
  Parser.alt(Parser.seq(product, lit("*"), atom).pipe(Parser.map(triple)), atom)
)
const atom: Parser.Parser<Tree> = Parser.alt(
  digit,
  Parser.delimited(
    lit("("),
    Parser.suspend(() => sum),
    lit(")")
  )
)

const sumByHand: Parser.Parser<Tree> = Parser.suspend(() =>
  Parser.separatedFoldl1(productByHand, Parser.alt(lit("+"), lit("-")), infix)
)
const atomByHand: Parser.Parser<Tree> = Parser.alt(digit, Parser.delimited(lit("("), sumByHand, lit(")")))
const productByHand = Parser.separatedFoldl1(atomByHand, lit("*"), infix)

/** `a.b[c]`: `member` and `index` are left-recursive only through `access`. */
const access: Parser.Parser<Tree> = Parser.rule("access", () => Parser.alt(member, index, Ascii.alpha1))
const member: Parser.Parser<Tree> = Parser.rule("member", () =>
  Parser.seq(access, lit("."), Ascii.alpha1).pipe(Parser.map(triple))
)
const index: Parser.Parser<Tree> = Parser.rule("index", () =>
  Parser.seq(access, lit("["), access, lit("]")).pipe(
    Parser.map(([firstTree, op, secondTree]): Tree => [firstTree, op, secondTree])
  )
)
const accessByHand: Parser.Parser<Tree> = Parser.suspend(() =>
  Parser.flatMap(Ascii.alpha1, (first) =>
    Parser.fold(
      Parser.alt(
        Parser.seq(lit("."), Ascii.alpha1),
        Parser.seq(lit("["), accessByHand, lit("]")).pipe(Parser.map(([op, tree]) => [op, tree] as const))
      ),
      { init: (): Tree => first, f: (firstTree, [op, secondTree]): Tree => [firstTree, op, secondTree] }
    )
  )
)

describe("Parser.rule", () => {
  it("groups a directly left-recursive rule to the left", () => {
    expectSuccess(sum, "1-2-3*4", [["1", "-", "2"], "-", ["3", "*", "4"]])
    expectSuccess(sum, "1-(2-3)", ["1", "-", ["2", "-", "3"]])
  })

  it("agrees with the grammars refactored by hand: arithmetic", () => {
    sameAsByHand(sum, sumByHand, allStrings(["1", "-", "*", "(", ")"], 5))
  })

  it("agrees with the grammars refactored by hand: indirect recursion", () => {
    expectSuccess(access, "a.b[c.d].e", [[["a", ".", "b"], "[", ["c", ".", "d"]], ".", "e"])
    sameAsByHand(access, accessByHand, allStrings(["a", ".", "[", "]"], 6))
  })

  it.prop(
    "agrees with the grammars refactored by hand: long inputs",
    { chars: Schema.Array(Schema.Literals(["1", "2", "+1", "-2", "*3", "(", "(4)", ")", "-(5"])) },
    ({ chars }) => sameAsByHand(sum, sumByHand, [chars.join("")]),
    { arbitrary: { runs: 150 } }
  )

  it("grows rules that are left-recursive only through each other", () => {
    // a = b "x" | "x"; b = a "y" | "y"
    const firstParser: Parser.Parser<string> = Parser.rule("a", () =>
      Parser.taken(Parser.alt(Parser.seq(secondParser, lit("x")), lit("x")))
    )
    const secondParser: Parser.Parser<string> = Parser.rule("b", () =>
      Parser.taken(Parser.alt(Parser.seq(firstParser, lit("y")), lit("y")))
    )
    const accepts = (text: string) => /^(x|yx)(yx)*$/.test(text)
    allStrings(["x", "y"], 8).forEach((text) => {
      expect(Result.isSuccess(Parser.parse(firstParser, text)), text).toBe(accepts(text))
      backends.forEach((backend) =>
        expect(Result.isSuccess(Parser.parse(Compiler[backend](firstParser), text)), text).toBe(accepts(text))
      )
    })
  })

  it("grows a rule from an empty match, and behind a parser that matched nothing", () => {
    const as: Parser.Parser<number> = Parser.rule("as", () =>
      Parser.alt(
        Parser.seq(Parser.opt(lit("!")), as, lit("a")).pipe(Parser.map(([, count]) => count + 1)),
        Parser.succeed(0)
      )
    )
    expectSuccess(as, "aaa", 3)
    expectSuccess(as, "", 0)
  })

  it("groups to the right when the rule is also its own right operand", () => {
    const parser: Parser.Parser<Tree> = Parser.rule("e", () =>
      Parser.alt(Parser.seq(parser, lit("-"), parser).pipe(Parser.map(triple)), digit)
    )
    expectSuccess(parser, "1-2-3", ["1", "-", ["2", "-", "3"]])
  })

  it("grows through parsers the analysis can't see into", () => {
    const parser: Parser.Parser<Tree> = Parser.rule("e", () =>
      Parser.alt(
        Parser.gen(function* () {
          const tree = yield* parser
          yield* lit("-")

          return infix(tree, "-", yield* digit)
        }),
        digit
      )
    )
    expect(Parser.leftRecursion(parser)).toEqual([])
    const byHand = Parser.separatedFoldl1<Tree, never, never, string, string, never, never, string>(
      digit,
      lit("-"),
      infix
    )
    sameAsByHand(parser, byHand, allStrings(["1", "-"], 6))
  })

  it("stops at a cut", () => {
    const parser: Parser.Parser<Tree> = Parser.rule("e", () =>
      Parser.alt(Parser.seq(parser, lit("-"), Parser.cut(digit)).pipe(Parser.map(triple)), digit)
    )
    expect(outcome(Parser.parsePeek(parser, "1-2-x"))).toMatchObject({ offset: 4, mode: "Cut" })
    expectSuccess(parser, "1-2", ["1", "-", "2"])
  })

  it("reports a rule with nothing to start from", () => {
    const parser: Parser.Parser<unknown> = Parser.rule("e", () => Parser.seq(parser, lit("-")))
    const error = expectFailure(parser, "1-")
    expect([error.kind, error.offset]).toEqual(["LeftRecursion", 0])
    expect(error.message).toContain('rule "e" has no alternative that doesn\'t start with itself')
  })

  it("builds each parameterised rule once per level", () => {
    // The thunk makes a new rule each time: the grammar is infinite
    const nested = (depth: number): Parser.Parser<number> =>
      Parser.rule(`level ${depth}`, () =>
        Parser.alt(Parser.delimited(lit("("), nested(depth + 1), lit(")")), Parser.succeed(depth))
      )
    expectSuccess(nested(0), "((()))", 3)
  })

  it("keeps each recovered error once", () => {
    const item = Parser.resumeAfter(digit, Token.takeTill("-", { min: 1 }))
    const parser: Parser.Parser<ReadonlyArray<Option.Option<string>>> = Parser.rule("e", () =>
      Parser.alt(
        Parser.separatedPair(parser, lit("-"), item).pipe(Parser.map(([options, option]) => [...options, option])),
        item.pipe(Parser.map((option) => [option]))
      )
    )
    const { errors, value } = Parser.parseRecoverable(parser, "x-1-y-2")
    expect(value).toEqual(Option.some([Option.none(), Option.some("1"), Option.none(), Option.some("2")]))
    expect(errors.map((err) => err.offset)).toEqual([0, 4])
  })
})

describe("Parser.rule on a stream", () => {
  // `run` repeats at the offset `e` grows from, so what it matches depends on how far `e` has grown
  const parser: Parser.Parser<string> = Parser.rule("e", () =>
    Parser.taken(Parser.alt(Parser.seq(run, lit("-"), digit), Parser.seq(digit, lit(";"))))
  )
  const run = Parser.repeat(
    Parser.suspend(() => parser),
    { min: 1 }
  )

  const chunksOf = (input: string, size: number) =>
    globalThis.Array.from({ length: Math.ceil(input.length / size) }, (_, position) =>
      input.slice(position * size, (position + 1) * size)
    )

  it.effect("gives the result of parsing the whole input, wherever it is split", () =>
    Effect.forEach(
      [
        [parser, "11;-22-333-4"],
        [sum, "11-22*(33-44-5)*6-77"],
        [sum, "11-22*(33-44-x)"]
      ] as const,
      ([part, input]) => {
        const expected = outcome(Parser.parse<unknown, never, string>(part, input))
        const parsers: ReadonlyArray<Grammar<unknown>> = [
          part,
          ...backends.map((backend) => Compiler[backend]<unknown, never, never, string>(part))
        ]
        return Effect.forEach(
          parsers.flatMap((grammar) => [1, 2, 3, 4, 5].map((size) => ({ q: grammar, size }))),
          ({ q: grammar, size }) =>
            Stream.fromIterable(chunksOf(input, size)).pipe(
              ParserStream.parseAll(grammar),
              Effect.result,
              Effect.map((result) => expect(outcome(result), `${input} by ${size}`).toEqual(expected))
            ),
          { concurrency: 1 }
        )
      },
      { concurrency: 1 }
    )
  )

  it.effect("keeps no checkpoint that depends on how far a rule has grown", () => {
    // `parseMany` has no second parse to fall back on when it resumes from a wrong one
    const line = Parser.terminated(parser, lit("\n"))
    const input = "11;-22-333-4\n5;-6-7\n"
    return Effect.forEach(
      [line, ...backends.map((backend) => Compiler[backend](Parser.terminated(parser, lit("\n"))))].flatMap((part) =>
        [1, 2, 3, 4, 5].map((size) => ({ p: part, size }))
      ),
      ({ p: part, size }) =>
        Stream.fromIterable(chunksOf(input, size)).pipe(
          ParserStream.parseMany(part),
          Stream.runCollect,
          Effect.map((values) => expect(values, `by ${size}`).toEqual(["11;-22-333-4", "5;-6-7"]))
        ),
      { concurrency: 1 }
    )
  })
})

describe("Parser.rule in a syntax tree", () => {
  const ws = Ascii.space0
  const number = Syntax.node(digit, "number")
  const parser: Parser.Parser<unknown> = Parser.rule("e", () =>
    Parser.alt(
      Syntax.node(
        Parser.seq(Syntax.field(parser, "left"), ws, Syntax.token(lit("-")), ws, Syntax.field(term, "right")),
        "difference"
      ),
      term
    )
  )
  const term = Parser.alt(number, Syntax.node(Parser.delimited(lit("("), parser, lit(")")), "group"))
  const statements = Parser.separated(Syntax.node(parser, "statement"), Parser.seq(lit(";"), ws))

  it("nests the nodes of each match in the next", () => {
    const tree = Syntax.parse(parser, "1-2 - 3")
    expect(String(tree)).toBe(
      "(document (difference left: (difference left: (number) right: (number)) right: (number)))"
    )
    expect(tree.root.namedChildren.map((namedChild) => [namedChild.start, namedChild.end])).toEqual([[0, 7]])
  })

  it("agrees with a fresh parse after an edit", () => {
    const show = (tree: Syntax.Tree<unknown, unknown, string>) => ({
      tree: String(tree),
      spans: [...tree.root.descendants()].map((syntaxNode) => [syntaxNode.kind, syntaxNode.start, syntaxNode.end]),
      value: tree.value,
      errors: tree.errors.map((err) => err.message)
    })
    // The space after a match is not part of it, but decides whether it grows
    const spaced = Syntax.parse(parser, "1-2-3   ;")
    expect(show(Syntax.replace(spaced, 8, 9, "-4"))).toEqual(show(Syntax.parse(parser, "1-2-3   -4")))
    const random = rng(7)
    const pick = (count: number) => Math.floor(random() * count)
    const pieces = ["1", "-", " - ", ";", "(", ")", " ", "", "-2", "(1-2)"]
    ;["1-2-3; 4 - 5; (6-7)-8", "1", "((1-2)-3)-4-(5-6)"].forEach((doc) => {
      let tree = Syntax.parse(statements, doc)
      globalThis.Array.from({ length: 300 }).forEach(() => {
        const start = pick(tree.input.length + 1)
        tree = Syntax.replace(tree, start, Math.min(tree.input.length, start + pick(3)), arrayAt(pieces, pick(10)))
        expect(show(tree), tree.input).toEqual(show(Syntax.parse(statements, tree.input)))
        if (tree.input.length > 60) tree = Syntax.parse(statements, doc)
      })
    })
  })

  it("reuses the statements an edit doesn't touch", () => {
    const tree = Syntax.parse(statements, "1-2-3; 4-5; 6-7-8")
    expect(Syntax.replace(tree, 7, 8, "9").reused).toBeGreaterThanOrEqual(2)
  })
})

describe("left recursion through suspend", () => {
  // digits separated by "-", written with suspend: `list` > `pair` > `list`
  const list: Parser.Parser<unknown> = Parser.named(
    Parser.alt(
      Parser.suspend(() => pair),
      digit
    ),
    "list"
  )
  const pair = Parser.named(
    Parser.seq(
      Parser.suspend(() => list),
      lit("-"),
      digit
    ),
    "pair"
  )

  it("is reported as LeftRecursion, with its path", () => {
    const error = expectFailure(Parser.preceded(lit("="), list), "=1-2")
    expect([error.kind, error.mode, error.offset]).toEqual(["LeftRecursion", "Cut", 1])
    expect(error.message).toContain('"pair" is left-recursive (pair > list > pair): define it with Parser.rule')
    backends.forEach((backend) =>
      expect(outcome(Parser.parse(Compiler[backend](Parser.preceded(lit("="), list)), "=1-2"))).toEqual(
        outcome(Parser.parse(Parser.preceded(lit("="), list), "=1-2"))
      )
    )
  })

  it("is found inside gen", () => {
    const parser: Parser.Parser<unknown> = Parser.gen(function* () {
      yield* Parser.suspend(() => parser)
      yield* lit("-")
    })
    expect(expectFailure(parser, "1-").kind).toBe("LeftRecursion")
  })

  it("leaves deep input to TooDeep, in a grammar that is left-recursive elsewhere", () => {
    const parser: Parser.Parser<unknown> = Parser.alt(
      Parser.delimited(
        lit("("),
        Parser.suspend(() => parser),
        lit(")")
      ),
      digit,
      Parser.preceded(lit("="), list)
    )
    const deep = expectFailure(parser, "(".repeat(100_000))
    expect(deep.kind).toBe("TooDeep")
    expect(deep.offset).toBeGreaterThan(100)
    expect(expectFailure(parser, "((=1").kind).toBe("LeftRecursion")
  })

  it("leaves the state usable after an overflow inside a growing rule", () => {
    const state = new Input.State(`${"(".repeat(100_000)}`)
    expect(Parser.run(sum, state)).toBe(Input.Fail)
    expect(state.failure.kind).toBe("TooDeep")
    expect(state.frames).toBeUndefined()
  })
})

describe("Parser.leftRecursion", () => {
  it("lists each left-recursive rule with its shortest path", () => {
    expect(Parser.leftRecursion(sum)).toEqual([
      { rule: "sum", path: ["sum", "sum"] },
      { rule: "product", path: ["product", "product"] }
    ])
    expect(Parser.leftRecursion(access)).toEqual([
      { rule: "access", path: ["access", "member", "access"] },
      { rule: "member", path: ["member", "access", "member"] },
      { rule: "index", path: ["index", "access", "index"] }
    ])
  })

  it("lists nothing for a grammar that consumes before it recurs", () => {
    expect(Parser.leftRecursion(sumByHand)).toEqual([])
    expect(Parser.leftRecursion(digit)).toEqual([])
  })

  it.each<[name: string, before: Parser.Parser<unknown>, leftRecursive: boolean]>([
    ["opt", Parser.opt(lit("a")), true],
    ["repeat", Parser.repeat(lit("a")), true],
    ["repeat of at least one", Parser.repeat(lit("a"), { min: 1 }), false],
    ["not", Parser.not(lit("a")), true],
    ["an alternative that can be empty", Parser.alt(lit("a"), Parser.succeed("")), true],
    ["an alternative that can't", Parser.alt(lit("a"), lit("b")), false],
    ["dispatch on a lookahead", Parser.dispatch(Parser.peek(Token.any), { a: Parser.succeed(1) }), true],
    ["dispatch on a token", Parser.dispatch(Token.any, { a: Parser.succeed(1) }), false],
    ["repeatTill that ends at once", Parser.repeatTill(lit("a"), Parser.succeed("")), true],
    ["repeatTill a token", Parser.repeatTill(lit("a"), lit("b")), false],
    ["an empty literal", lit(""), true],
    ["take of nothing", Token.take(0), true],
    ["take", Token.take(1), false],
    ["takeWhile", Token.takeWhile("a"), true],
    ["takeWhile of at least one", Token.takeWhile("a", { min: 1 }), false],
    ["separated by at least one", Parser.separated(lit("a"), lit(","), { min: 1 }), false],
    ["separatedFoldl1", Parser.separatedFoldl1(lit("a"), lit(","), (line) => line), false],
    ["escaped", Ascii.takeEscaped(Ascii.alpha1, "\\", Token.any), true],
    ["permutation", Parser.permutation(lit("a"), Parser.opt(lit("b"))), false],
    ["flatMap, which is taken to consume", Parser.flatMap(Parser.succeed(1), Parser.succeed), false],
    ["make, which is taken to consume", Parser.make(() => 1), false],
    [
      "a function's cases, one of which may match nothing",
      Parser.dispatch(Parser.peek(Token.any), () => lit("a")),
      true
    ]
  ])("sees whether %s can match nothing", (_, before, leftRecursive) => {
    const parser: Parser.Parser<unknown> = Parser.rule("p", () => Parser.alt(Parser.seq(before, parser), lit("z")))
    expect(Parser.leftRecursion(parser)).toEqual(leftRecursive ? [{ rule: "p", path: ["p", "p"] }] : [])
  })

  it("finds emptiness that depends on a cycle", () => {
    // `a` is empty only through `b`, which refers back to `a` first
    const firstParser: Parser.Parser<unknown> = Parser.rule("a", () =>
      Parser.alt(Parser.seq(lit("x"), secondParser), secondParser)
    )
    const secondParser: Parser.Parser<unknown> = Parser.rule("b", () =>
      Parser.alt(Parser.seq(lit("y"), firstParser), Parser.succeed(0))
    )
    const thirdParser: Parser.Parser<unknown> = Parser.rule("p", () =>
      Parser.alt(Parser.seq(firstParser, thirdParser), lit("z"))
    )
    expect(Parser.leftRecursion(thirdParser)).toEqual([{ rule: "p", path: ["p", "p"] }])
  })
})

it("a LeftRecursion failure survives encoding", () => {
  const parser: Parser.Parser<unknown> = Parser.rule("e", () => parser)
  const encoded = Schema.encodeSync(ParseError.ParseError)(expectFailure(parser, "1"))
  expect(encoded).toMatchObject({ _tag: "ParseError", kind: "LeftRecursion", offset: 0 })
})

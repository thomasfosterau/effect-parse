import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Result from "effect/Result"
import { describe, expect, it, layer } from "@effect/vitest"
import { Ascii, Compiler, Input, Parser, Token } from "../src/index.js"
import { eagerPermutation } from "./eager.js"
import { allStrings } from "./generators.js"
import { expectFailure, expectSuccess, peek } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
const firstParser = Token.literal("a")
const secondParser = Token.literal("b")
const ab = Token.literal("ab")

describe("Parser", () => {
  describe("constructors", () => {
    it("succeed / empty", () => {
      expectSuccess(Parser.succeed(1), "", 1)
      expectSuccess(Parser.empty, "", undefined)
    })

    it("fail carries a typed cause", () => {
      const err = expectFailure(Parser.fail({ code: 42 }), "")
      expect(err.cause).toEqual(Option.some({ code: 42 }))
      expect(err.kind).toBe("Fail")
    })

    describe("failAt", () => {
      const tag = (open: string) =>
        Parser.delimited(Token.literal(open), Token.takeWhile("abc", { min: 1 }), Token.literal(">"))
      const element = Parser.seq(tag("<"), Parser.location, tag("</")).pipe(
        Parser.flatMap(([start, at, end]) =>
          start === end ? Parser.succeed(start) : Parser.failAt(at, { start, end })
        )
      )

      it("reports a check's failure where it chooses", () => {
        expectSuccess(element, "<a></a>", "a")
        const err = expectFailure(element, "<ab></a>")
        expect(err.offset).toBe(4)
        expect(err.cause).toEqual(Option.some({ start: "ab", end: "a" }))
        expect(err.position).toEqual({ line: 1, column: 5 })
      })

      it("wins over alternatives that fail earlier", () => {
        const err = expectFailure(Parser.alt(element, Token.literal("<a>!")), "<a></b>")
        expect(err.offset).toBe(3)
      })

      it("backtracks, and is clamped to the input", () => {
        expectSuccess(Parser.alt(Parser.failAt(1, "e"), firstParser), "a", "a")
        expect(expectFailure(Parser.failAt(99, "e"), "ab").offset).toBe(2)
        expect(expectFailure(Parser.failAt(-1, "e"), "ab").offset).toBe(0)
      })
    })

    it("reject backtracks", () => {
      expect(peek(Parser.alt(Parser.reject, firstParser), "a")).toEqual(Result.succeed(["", "a"]))
    })

    it("seqWith passes one argument per parser", () => {
      const parser = Parser.seqWith(
        [firstParser, Parser.opt(secondParser), Token.literal("c")],
        (firstText, option, secondText) => `${firstText}${Option.getOrElse(option, () => "-")}${secondText}`
      )
      expectSuccess(parser, "abc", "abc")
      expectSuccess(parser, "ac", "a-c")
      expectFailure(parser, "ab")
      expectSuccess(
        Parser.seqWith([], () => 0),
        "",
        0
      )
      const four = Parser.seqWith([firstParser, firstParser, firstParser, firstParser], (...xs) => xs.length)
      expectSuccess(four, "aaaa", 4)
    })

    it("suspend allows recursion", () => {
      type Nested = ReadonlyArray<Nested>
      const nested: Parser.Parser<Nested> = Parser.delimited(
        Token.literal("["),
        Parser.repeat(Parser.suspend(() => nested)),
        Token.literal("]")
      )
      expectSuccess(nested, "[[][[]]]", [[], [[]]])
    })

    it("location", () => {
      expectSuccess(Parser.preceded(ab, Parser.location), "ab", 2)
    })

    it("todo is unrecoverable", () => {
      const err = expectFailure(Parser.alt(Parser.todo, firstParser), "a")
      expect(err.mode).toBe("Cut")
    })
  })

  describe("mapping", () => {
    it("map / as / asVoid", () => {
      expectSuccess(firstParser.pipe(Parser.map((text) => text.toUpperCase())), "a", "A")
      expectSuccess(
        Parser.map(firstParser, (text) => text.length),
        "a",
        1
      )
      expectSuccess(firstParser.pipe(Parser.as(true)), "a", true)
      expectSuccess(Parser.asVoid(firstParser), "a", undefined)
    })

    it("flatMap", () => {
      const parser = Token.oneOf("123").pipe(Parser.flatMap((name) => Token.take(Number(name))))
      expectSuccess(parser, "3abc", "abc")
      expectFailure(parser, "3ab")
    })

    it("tryMap backtracks with cause", () => {
      const parser = Token.take(2).pipe(
        Parser.tryMap((text) => (text === "ok" ? Result.succeed(1) : Result.fail(`bad: ${text}`)))
      )
      expectSuccess(parser, "ok", 1)
      const err = expectFailure(parser, "no")
      expect(err.cause).toEqual(Option.some("bad: no"))
      expect(err.offset).toBe(0)
      expect(err.message).toContain("bad: no")
    })

    it("mapOrFail rejects with the Fail sentinel", () => {
      const pair = Token.take(2)
      const parser = pair.pipe(
        Parser.mapOrFail(
          (text) => (text === "ok" ? 1 : Input.Fail),
          (text) => `bad: ${text}`
        )
      )
      expectSuccess(parser, "ok", 1)
      // `Fail` is not part of the output type
      const typed: Parser.Parser<number, string> = parser
      const err = expectFailure(typed, "no")
      expect(err.cause).toEqual(Option.some("bad: no"))
      expect(err.offset).toBe(0)
      expect(err.kind).toBe("Verify")
      // Without an error, like filterMap
      const mapOrFailResult = Parser.mapOrFail(pair, (text) => (text === "ok" ? text.length : Input.Fail))
      expectSuccess(mapOrFailResult, "ok", 2)
      const plain = expectFailure(mapOrFailResult, "no")
      expect(plain.cause).toEqual(Option.none())
      expect(plain.kind).toBe("Verify")
      // It backtracks
      expectSuccess(Parser.alt(mapOrFailResult, Parser.as(pair, 0)), "no", 0)
    })

    it("filter / filterMap / filterOrFail", () => {
      const digit = Token.oneOf("0123456789")
      const even = digit.pipe(Parser.filter((digits) => Number(digits) % 2 === 0))
      expectSuccess(even, "4", "4")
      expectFailure(even, "3")
      const small = digit.pipe(
        Parser.filterMap((digits) => (Number(digits) < 5 ? Option.some(Number(digits)) : Option.none()))
      )
      expectSuccess(small, "4", 4)
      expectFailure(small, "7")
      const typed = digit.pipe(
        Parser.filterOrFail(
          (digits) => digits !== "0",
          () => "zero" as const
        )
      )
      expect(expectFailure(typed, "0").cause).toEqual(Option.some("zero"))
    })

    it("mapParser", () => {
      const parser = Token.take(3).pipe(Parser.mapParser(Parser.allConsuming(Parser.repeat(firstParser))))
      expectSuccess(parser, "aaa", ["a", "a", "a"])
      const err = expectFailure(Parser.preceded(secondParser, parser), "baab")
      expect(err.offset).toBe(3)
    })
  })

  describe("consumed input", () => {
    it("taken / withTaken / span / withSpan", () => {
      const parser = Parser.seq(firstParser, secondParser)
      expectSuccess(Parser.taken(parser), "ab", "ab")
      expectSuccess(Parser.withTaken(parser), "ab", [["a", "b"], "ab"])
      expectSuccess(Parser.preceded(firstParser, Parser.span(secondParser)), "ab", { start: 1, end: 2 })
      expectSuccess(Parser.withSpan(ab), "ab", ["ab", { start: 0, end: 2 }])
    })

    it("mapSpan passes the output and its offsets", () => {
      const parser = Parser.preceded(
        firstParser,
        Parser.mapSpan(Parser.repeat(secondParser), (bs, start, end) => `${bs.length}@${start}-${end}`)
      )
      expectSuccess(parser, "abb", "2@1-3")
      expectSuccess(
        Parser.mapSpan(Parser.empty, (_, start, end) => [start, end]),
        "",
        [0, 0]
      )
      expectFailure(
        Parser.mapSpan(firstParser, () => 1),
        "b"
      )
    })
  })

  describe("control", () => {
    it("opt", () => {
      expectSuccess(Parser.opt(firstParser), "a", Option.some("a"))
      expect(peek(Parser.opt(firstParser), "b")).toEqual(Result.succeed(["b", Option.none()]))
      expectSuccess(Parser.optional(firstParser), "", undefined)
    })

    it("opt propagates cut", () => {
      const parser = Parser.opt(Parser.preceded(firstParser, Parser.cut(secondParser)))
      expect(expectFailure(parser, "ac").mode).toBe("Cut")
      expect(peek(parser, "c")).toEqual(Result.succeed(["c", Option.none()]))
    })

    it("cond", () => {
      expectSuccess(Parser.cond(true, firstParser), "a", Option.some("a"))
      expectSuccess(Parser.cond(false, firstParser), "", Option.none())
    })

    it("peek / not", () => {
      expect(peek(Parser.peek(ab), "abc")).toEqual(Result.succeed(["abc", "ab"]))
      expect(peek(Parser.not(firstParser), "b")).toEqual(Result.succeed(["b", undefined]))
      expectFailure(Parser.not(firstParser), "a")
    })

    it("eof / allConsuming", () => {
      expectSuccess(Parser.eof, "", undefined)
      expectFailure(Parser.eof, "x")
      expect(Result.isFailure(Parser.parsePeek(Parser.allConsuming(firstParser), "ab"))).toBe(true)
    })

    it("backtrack undoes cut", () => {
      const parser = Parser.alt(Parser.backtrack(Parser.preceded(firstParser, Parser.cut(secondParser))), ab)
      expectSuccess(parser, "ab", "b")
      expectSuccess(
        Parser.alt(Parser.backtrack(Parser.preceded(firstParser, Parser.cut(Token.literal("c")))), ab),
        "ab",
        "ab"
      )
    })
  })

  describe("sequencing", () => {
    it("seq / struct", () => {
      expectSuccess(Parser.seq(firstParser, secondParser, firstParser), "aba", ["a", "b", "a"])
      expectSuccess(Parser.struct({ x: firstParser, y: secondParser }), "ab", { x: "a", y: "b" })
    })

    it("preceded / terminated / delimited / separatedPair", () => {
      expectSuccess(Parser.preceded(firstParser, secondParser), "ab", "b")
      expectSuccess(Parser.terminated(firstParser, secondParser), "ab", "a")
      expectSuccess(Parser.delimited(firstParser, secondParser, firstParser), "aba", "b")
      expectSuccess(Parser.separatedPair(firstParser, Token.literal(","), secondParser), "a,b", ["a", "b"])
    })

    it("zip / zipWith / zipLeft / zipRight", () => {
      expectSuccess(firstParser.pipe(Parser.zip(secondParser)), "ab", ["a", "b"])
      expectSuccess(
        firstParser.pipe(Parser.zipWith(secondParser, (firstText, secondText) => secondText + firstText)),
        "ab",
        "ba"
      )
      expectSuccess(firstParser.pipe(Parser.zipLeft(secondParser)), "ab", "a")
      expectSuccess(firstParser.pipe(Parser.zipRight(secondParser)), "ab", "b")
    })

    it("gen", () => {
      const parser = Parser.gen(function* () {
        const text = yield* firstParser
        const option = yield* Parser.opt(secondParser)

        return { x: text, y: option }
      })
      expectSuccess(parser, "ab", { x: "a", y: Option.some("b") })
      expectSuccess(parser, "a", { x: "a", y: Option.none() })
      expectFailure(parser, "b")
    })

    it("gen passes undefined outputs on", () => {
      const nothing = Parser.succeed(undefined)
      const parser = Parser.gen(function* () {
        const firstCurrentNothing = yield* nothing
        const text = yield* firstParser
        const secondCurrentNothing = yield* nothing

        return [firstCurrentNothing, text, secondCurrentNothing]
      })
      expectSuccess(parser, "a", [undefined, "a", undefined])
    })

    it("gen runs finally blocks on failure", () => {
      let cleaned = false
      const parser = Parser.gen(function* () {
        try {
          yield* firstParser
          yield* secondParser
        } finally {
          cleaned = true
        }
      })
      expectFailure(parser, "aa")
      expect(cleaned).toBe(true)
    })

    it("Do notation", () => {
      const parser = Parser.Do.pipe(
        Parser.bind("x", () => firstParser),
        Parser.bind("y", ({ x: text }) => Token.literal(text === "a" ? "b" : "c")),
        Parser.let("z", ({ x: firstText, y: secondText }) => firstText + secondText)
      )
      expectSuccess(parser, "ab", { x: "a", y: "b", z: "ab" })
      expectSuccess(firstParser.pipe(Parser.bindTo("value")), "a", { value: "a" })
    })
  })

  describe("choice", () => {
    it("alt returns first success", () => {
      const parser = Parser.alt(ab, firstParser, secondParser)
      expectSuccess(parser, "ab", "ab")
      expect(peek(parser, "ac")).toEqual(Result.succeed(["c", "a"]))
      expectSuccess(parser, "b", "b")
    })

    it("alt merges expectations", () => {
      const parser = Parser.alt(Token.literal("true"), Token.literal("false"), Token.literal("null"))
      const err = expectFailure(parser, "nope")
      expect(err.expected).toEqual(['"true"', '"false"', '"null"'])
      expect(err.message).toContain('expected "true", "false" or "null", found "n"')
    })

    it("alt keeps the furthest failure", () => {
      const parser = Parser.alt(
        Parser.seq(firstParser, secondParser, firstParser),
        Parser.seq(secondParser, secondParser)
      )
      const err = expectFailure(parser, "abb")
      expect(err.offset).toBe(2)
      expect(err.expected).toEqual(['"a"'])
    })

    it("alt reports the failure that merging every tie as it happens would", () => {
      // `alt` leaves ties unmerged until they are read. `eagerAlt` is
      // the algorithm it replaced, merging every failure as it happens: both
      // must report the same failure, furthest failure and hint.
      type Alt = (...parsers: Array<Parser.Parser<unknown, unknown>>) => Parser.Parser<unknown, unknown>
      const eagerAlt = <A>(...ps: Array<Parser.Parser<A, unknown>>): Parser.Parser<A, unknown> =>
        Parser.make((state) => {
          const start = state.pos
          const attempt = (index: number, failure: Input.Failure | undefined): A | Input.Fail => {
            if (index === ps.length) return state.failWith("Backtrack", failure ?? state.failure)
            const stepResult = arrayAt(ps, index).step(state)
            if (stepResult !== Input.Fail) {
              if (failure !== undefined && failure.offset === state.pos) state.setHint(failure.offset, failure.expected)
              return stepResult
            }
            if (state.mode !== "Backtrack") return Input.Fail
            const merged = failure === undefined ? state.failure : Input.mergeFailures(failure, state.failure)
            state.rewind(start)
            return attempt(index + 1, merged)
          }
          return attempt(0, undefined)
        })
      const grammar = (alt: Alt) => {
        const parser = Token.literal("c")
        const leaves: ReadonlyArray<Parser.Parser<unknown, unknown>> = [
          firstParser,
          ab,
          Parser.context(secondParser, "b"),
          Parser.preceded(parser, Parser.failMessage("boom")),
          Parser.preceded(secondParser, Parser.fail({ code: 1 })),
          Parser.preceded(firstParser, Parser.cut(secondParser)),
          Parser.seq(secondParser, firstParser),
          Parser.opt(firstParser)
        ]
        return leaves.flatMap((leaf, index) =>
          leaves.map((other, innerIndex) => {
            const arrayAtResult = arrayAt(leaves, (index + innerIndex + 1) % leaves.length)
            return Parser.seq(
              // A swallowed failure further in than the reported one, reported instead of it
              Parser.opt(Parser.seq(Token.literal("x"), alt(leaf, alt(other, parser), arrayAtResult))),
              Parser.context(
                alt(
                  alt(leaf, other, parser),
                  alt(arrayAtResult, parser, secondParser),
                  alt(secondParser, alt(other, firstParser), parser, ab),
                  arrayAtResult
                ),
                "outer"
              ),
              Parser.opt(alt(alt(leaf, secondParser), parser))
            )
          })
        )
      }
      const lazy = grammar(Parser.alt)
      const eager = grammar(eagerAlt)
      // Every input of up to 3 characters
      const alphabet = ["a", "b", "c", "x"]
      const extend = (strings: ReadonlyArray<string>) => strings.flatMap((text) => alphabet.map((ch) => text + ch))
      const one = extend([""])
      const two = extend(one)
      const inputs = ["", ...one, ...two, ...extend(two)]
      lazy.forEach((parser, index) =>
        inputs.forEach((input) =>
          expect(Parser.parse(parser, input), `grammar ${index} on "${input}"`).toEqual(
            Parser.parse(arrayAt(eager, index), input)
          )
        )
      )
      // Well under a second on an idle machine; vitest's 5 s default is too tight under load
    }, 30_000)

    it("State keeps an alt's tied failures unmerged until they are read", () => {
      const parser = Parser.alt(Parser.alt(firstParser, secondParser, Token.literal("c")), Token.literal("d"))
      const state = new Input.State("x")
      expect(parser.step(state)).toBe(Input.Fail)
      expect(state.failureTie1).toBeDefined()
      expect(state.deepest?.expected).toEqual(['"a"', '"b"', '"c"', '"d"'])
      expect(state.failureTie1).toBeUndefined()
      expect(state.deepest).toBe(state.failure)
      expect(state.reportedFailure().expected).toEqual(['"a"', '"b"', '"c"', '"d"'])
      state.reset()
      expect(state.failure.expected).toEqual([])
      expect(state.deepest).toBeUndefined()
    })

    it("alt stops at cut", () => {
      const parser = Parser.alt(Parser.preceded(firstParser, Parser.cut(secondParser)), ab)
      expect(expectFailure(parser, "ac").mode).toBe("Cut")
    })

    it("dispatch", () => {
      const parser = Parser.dispatch(Token.any, {
        a: Parser.succeed(1),
        b: Token.literal("!").pipe(Parser.as(2))
      })
      expectSuccess(parser, "a", 1)
      expectSuccess(parser, "b!", 2)
      expect(expectFailure(parser, "c").offset).toBe(0)
      const withDefault = Parser.dispatch(Token.any, { a: Parser.succeed(1) }, Parser.succeed(0))
      expectSuccess(withDefault, "z", 0)
      const dispatchResult = Parser.dispatch(Token.any, (character) =>
        character === "x" ? Parser.succeed("x!") : undefined
      )
      expectSuccess(dispatchResult, "x", "x!")
      expectFailure(dispatchResult, "y")
    })

    it("permutation", () => {
      const parser = Parser.permutation(firstParser, secondParser, Token.literal("c"))
      expectSuccess(parser, "cab", ["a", "b", "c"])
      expectSuccess(parser, "abc", ["a", "b", "c"])
      expectFailure(parser, "aac")
    })

    it("permutation reports the failure that merging every tie as it happens would", () => {
      // `permutation` leaves a round's ties unmerged until they are read,
      // as `alt` does; `eagerPermutation` is the algorithm it replaced.
      type Permutation = (...parsers: Array<Parser.Parser<unknown, unknown>>) => Parser.Parser<unknown, unknown>
      const parser = Token.literal("c")
      const leaves: ReadonlyArray<Parser.Parser<unknown, unknown>> = [
        firstParser,
        ab,
        Parser.context(secondParser, "b"),
        Parser.alt(Parser.alt(firstParser, secondParser), parser),
        Parser.preceded(parser, Parser.failMessage("boom")),
        Parser.preceded(secondParser, Parser.fail({ code: 1 })),
        Parser.preceded(firstParser, Parser.cut(secondParser)),
        Parser.opt(parser)
      ]
      const grammar = (permutation: Permutation) =>
        leaves.flatMap((leaf, index) =>
          leaves.map((other, innerIndex) => {
            const arrayAtResult = arrayAt(leaves, (index + innerIndex + 1) % leaves.length)
            return Parser.seq(
              // A swallowed failure further in than the reported one, reported instead of it
              Parser.opt(Parser.seq(Token.literal("x"), permutation(leaf, other))),
              Parser.context(permutation(leaf, Parser.alt(other, parser), arrayAtResult), "outer"),
              Parser.opt(permutation(arrayAtResult, secondParser))
            )
          })
        )
      const lazy = grammar(Parser.permutation)
      const eager = grammar(eagerPermutation)
      const inputs = allStrings(["a", "b", "c", "x"], 4)
      lazy.forEach((part, index) =>
        inputs.forEach((input) =>
          expect(Parser.parse(part, input), `grammar ${index} on "${input}"`).toEqual(
            Parser.parse(arrayAt(eager, index), input)
          )
        )
      )
    }, 60_000)
  })

  describe("repetition", () => {
    it("repeat", () => {
      expectSuccess(Parser.repeat(ab), "ababab", ["ab", "ab", "ab"])
      expectSuccess(Parser.repeat(ab), "", [])
      expect(peek(Parser.repeat(ab), "abac")).toEqual(Result.succeed(["ac", ["ab"]]))
    })

    it("repeat with ranges (winnow repeat tests)", () => {
      const parser = Parser.repeat(ab, { min: 2, max: 4 })
      expectFailure(parser, "ab")
      expect(peek(parser, "ababc")).toEqual(Result.succeed(["c", ["ab", "ab"]]))
      expect(peek(parser, "abababababab")).toEqual(Result.succeed(["abab", ["ab", "ab", "ab", "ab"]]))
      const exact = Parser.repeat(ab, 2)
      expect(peek(exact, "ababab")).toEqual(Result.succeed(["ab", ["ab", "ab"]]))
      expectFailure(exact, "abc")
    })

    it("repeat requires progress", () => {
      const err = expectFailure(Parser.repeat(Parser.opt(firstParser)), "aab")
      expect(err.kind).toBe("Assert")
      expect(err.mode).toBe("Cut")
    })

    it("repeat propagates cut", () => {
      const parser = Parser.repeat(Parser.preceded(firstParser, Parser.cut(secondParser)))
      expect(expectFailure(parser, "abac").mode).toBe("Cut")
    })

    it("fold", () => {
      const parser = Token.oneOf("0123456789").pipe(
        Parser.fold({ init: () => 0, f: (acc, digits) => acc * 10 + Number(digits), range: { min: 1 } })
      )
      expectSuccess(parser, "1234", 1234)
      expectFailure(parser, "")
    })

    it("fold with while", () => {
      const digit = Token.oneOf("0123456789")
      const kept = Parser.fold(Parser.alt(digit, Token.literal("-")), {
        init: (): Array<string> => [],

        f: (acc, text) => {
          if (text !== "-") acc.push(text)
          return acc
        },
        while: (acc) => acc.length < 2
      })
      // Stops after the second kept item, without consuming more
      expect(peek(kept, "1-2-34")).toEqual(Result.succeed(["-34", ["1", "2"]]))
      expect(peek(kept, "--1")).toEqual(Result.succeed(["", ["1"]]))
      // Checked before the first element too
      const none = Parser.fold(digit, { init: () => 0, f: (count) => count + 1, while: () => false })
      expect(peek(none, "12")).toEqual(Result.succeed(["12", 0]))
      // `min` elements are always folded
      const atLeast = Parser.fold(digit, {
        init: () => 0,
        f: (count) => count + 1,
        range: { min: 2 },
        while: () => false
      })
      expect(peek(atLeast, "123")).toEqual(Result.succeed(["3", 2]))
      expectFailure(atLeast, "1")
      // `max` still bounds the repetition
      const capped = Parser.fold(digit, {
        init: () => 0,
        f: (count) => count + 1,
        range: { max: 2 },
        while: (count) => count < 5
      })
      expect(peek(capped, "1234")).toEqual(Result.succeed(["34", 2]))
    })

    it("repeatTill", () => {
      const parser = Parser.repeatTill(ab, Token.literal("ef"))
      expect(peek(parser, "ababefg")).toEqual(Result.succeed(["g", [["ab", "ab"], "ef"]]))
      expectSuccess(parser, "ef", [[], "ef"])
      const err = expectFailure(parser, "abx")
      expect(err.expected).toEqual(['"ef"', '"ab"'])
      expectFailure(Parser.repeatTill(ab, Token.literal("ef"), { min: 1 }), "ef")
      expectFailure(Parser.repeatTill(ab, Token.literal("ef"), { max: 1 }), "ababef")
    })

    it("separated", () => {
      const parser = Parser.separated(ab, Token.literal(","))
      expectSuccess(parser, "ab,ab,ab", ["ab", "ab", "ab"])
      expectSuccess(parser, "", [])
      expect(peek(parser, "ab,ab,c")).toEqual(Result.succeed([",c", ["ab", "ab"]]))
      const p1 = Parser.separated(ab, Token.literal(","), { min: 1, max: 2 })
      expectFailure(p1, "")
      expect(peek(p1, "ab,ab,ab")).toEqual(Result.succeed([",ab", ["ab", "ab"]]))
    })

    it("separatedFoldl1 / separatedFoldr1", () => {
      const num = Token.oneOf("0123456789").pipe(Parser.map(Number))
      const minus = Token.literal("-")
      expectSuccess(
        Parser.separatedFoldl1(num, minus, (length, _, right) => length - right),
        "9-3-2",
        4
      )
      expectSuccess(
        Parser.separatedFoldr1(num, Token.literal("^"), (length, _, right) => length ** right),
        "2^3^2",
        512
      )
      expectSuccess(
        Parser.separatedFoldr1(num, minus, (length, _, right) => length - right),
        "9",
        9
      )
      const undefinedValue = Token.literal("a").pipe(Parser.map(() => undefined))
      const undefinedSeparator = Token.literal(",").pipe(Parser.map(() => undefined))
      expectSuccess(
        Parser.separatedFoldr1(undefinedValue, undefinedSeparator, () => undefined),
        "a,a",
        undefined
      )
    })
  })

  describe("errors", () => {
    it("context labels", () => {
      const parser = Parser.preceded(firstParser, secondParser).pipe(Parser.context("pair"), Parser.context("document"))
      const err = expectFailure(parser, "ax")
      expect(err.context).toEqual(["pair", "document"])
      expect(err.message).toContain("while parsing document\nwhile parsing pair")
    })

    it("expected replaces expectations when nothing was consumed", () => {
      const parser = Parser.alt(firstParser, secondParser).pipe(Parser.expected("letter"))
      expect(expectFailure(parser, "c").expected).toEqual(["letter"])
      const query = Parser.seq(firstParser, secondParser).pipe(Parser.expected("pair"))
      expect(expectFailure(query, "ac").expected).toEqual(['"b"'])
    })

    it("hints merge expectations of optional parsers", () => {
      const digit = Token.oneOf("0123456789").pipe(Parser.expected("digit"))
      const parser = Parser.delimited(Token.literal("("), Parser.repeat(digit), Token.literal(")"))
      const err = expectFailure(parser, "(12x")
      expect(err.expected).toEqual(["digit", '")"'])
      const trailing = expectFailure(Parser.repeat(digit), "12x")
      expect(trailing.expected).toEqual(["digit", "end of input"])
    })

    describe("quiet", () => {
      const digit = Token.oneOf("0123456789").pipe(Parser.expected("digit"))
      const comment = Parser.preceded(
        Token.literal("(:"),
        Parser.cut(Parser.terminated(Token.takeTill(":"), Token.literal(":)")))
      )
      const skip = Parser.repeat(Parser.alt(Token.takeWhile(" ", { min: 1 }), comment))

      it("a skipper's hints do not reach later errors", () => {
        const parser = Parser.preceded(Parser.quiet(skip), digit)
        expect(expectFailure(parser, " (: c :) x").expected).toEqual(["digit"])
        expect(expectFailure(Parser.preceded(skip, digit), " (: c :) x").expected).toEqual(['" "', '"(:"', "digit"])
      })

      it("hints recorded before it are kept", () => {
        const parser = Parser.seq(
          Parser.repeat(digit),
          Parser.quiet(Parser.opt(Token.literal("!"))),
          Token.literal(";")
        )
        expect(expectFailure(parser, "1x").expected).toEqual(["digit", '";"'])
      })

      it("a failure without consuming expects nothing", () => {
        const parser = Parser.alt(Parser.quiet(Token.literal("a")), digit)
        expect(expectFailure(parser, "x").expected).toEqual(["digit"])
        expect(expectFailure(Parser.quiet(Token.literal("a")), "x").expected).toEqual([])
      })

      it("a failure after consuming input is kept", () => {
        const err = expectFailure(Parser.preceded(Parser.quiet(skip), digit), " (: unterminated")
        expect(err.expected).toEqual(['":)"'])
      })

      it("forgets the furthest failure of a run that succeeded", () => {
        // `opt(seq(a, b))` fails after `a`: without `quiet` that failure is reported as the furthest
        const ab = Parser.opt(Parser.seq(Token.literal("a"), Token.literal("b")))
        const parser = Parser.alt(Parser.seq(Token.literal("x"), ab, Token.literal("!")), Token.literal("xa?"))
        expect(expectFailure(parser, "xa;").offset).toBe(2)
        const altResult = Parser.alt(
          Parser.seq(Token.literal("x"), Parser.quiet(ab), Token.literal("!")),
          Token.literal("xa?")
        )
        expect(expectFailure(altResult, "xa;").offset).toBe(1)
      })

      it("keeps values and positions", () => {
        expectSuccess(Parser.seq(Parser.quiet(Token.literal("a")), digit), "a1", ["a", "1"])
      })
    })

    it("mapError / orFail", () => {
      const parser = Parser.fail("x").pipe(Parser.mapError((entry) => entry.length))
      expect(expectFailure(parser, "").cause).toEqual(Option.some(1))
      const query = firstParser.pipe(Parser.orFail(() => "custom"))
      expect(expectFailure(query, "b").cause).toEqual(Option.some("custom"))
    })

    it("orElse / orElseSucceed", () => {
      expectSuccess(firstParser.pipe(Parser.orElse(() => secondParser)), "b", "b")
      expectSuccess(firstParser.pipe(Parser.orElseSucceed(() => "default")), "", "default")
    })

    it("renders a caret", () => {
      const parser = Parser.separated(Token.literal("x"), Token.literal("\n"))
      const err = expectFailure(Parser.allConsuming(parser), "x\nx\nxy")
      expect(err.position).toEqual({ line: 3, column: 2 })
      expect(err.message).toBe(
        ["Parse error at line 3, column 2:", "3 | xy", "  |  ^", 'expected "\\n" or end of input, found "y"'].join("\n")
      )
    })
  })

  describe("services", () => {
    class Radix extends Context.Service<Radix, number>()("Radix") {}
    const number = Parser.service(Radix).pipe(
      Parser.flatMap((radix) =>
        Token.takeWhile(Token.range("0", "z"), { min: 1 }).pipe(Parser.map((digits) => parseInt(digits, radix)))
      )
    )

    it("provideService", () => {
      expectSuccess(Parser.provideService(number, Radix, 16), "ff", 255)
    })

    it("context option", () => {
      expect(Parser.parse(number, "11", { context: Context.make(Radix, 2) })).toEqual(Result.succeed(3))
    })

    layer(Layer.succeed(Radix, 8))((it) => {
      it.effect("parseEffect takes services from the Effect context", () =>
        Effect.gen(function* () {
          expect(yield* Parser.parseEffect(number, "777")).toBe(511)
        })
      )
    })

    it.effect("ParseError is yieldable", () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(Effect.flip(Parser.parseEffect(Token.literal("x"), "y")))
        expect(exit._tag).toBe("Success")
      })
    )
  })

  describe("running", () => {
    it("parse requires full consumption", () => {
      const err = expectFailure(firstParser, "ab")
      expect(err.offset).toBe(1)
      expect(err.kind).toBe("Eof")
    })

    it("parseSync throws", () => {
      expect(Parser.parseSync(firstParser, "a")).toBe("a")
      expect(() => Parser.parseSync(firstParser, "b")).toThrow(/expected "a"/)
    })

    it("parsePartial", () => {
      const parser = Token.literal("hello")
      expect(Parser.parsePartial(parser, "hel")).toEqual(Result.succeed({ _tag: "Incomplete", needed: Option.some(2) }))
      expect(Parser.parsePartial(parser, "hello!")).toEqual(Result.succeed({ _tag: "Done", value: "hello", offset: 5 }))
      expect(Result.isFailure(Parser.parsePartial(parser, "help"))).toBe(true)
    })

    it("trace", () => {
      const events: Array<string> = []
      const parser = Parser.trace(Parser.alt(Parser.trace(firstParser, "a"), Parser.trace(secondParser, "b")), "alt")
      Parser.parse(parser, "b", {
        trace: (traceEvent) =>
          events.push(`${traceEvent._tag}:${traceEvent.name}:${"result" in traceEvent ? traceEvent.result : ""}`)
      })
      expect(events).toEqual(["Enter:alt:", "Enter:a:", "Exit:a:Backtrack", "Enter:b:", "Exit:b:Ok", "Exit:alt:Ok"])
    })

    it.effect("collectingTracer logs the trace through Logger after the run", () =>
      Effect.gen(function* () {
        const parser = Parser.trace(Parser.alt(Parser.trace(firstParser, "a"), Parser.trace(secondParser, "b")), "alt")
        const collector = Parser.collectingTracer()
        Parser.parse(parser, "b", { trace: collector.tracer })
        expect(collector.events.map((event) => `${event._tag}:${event.name}`)).toEqual([
          "Enter:alt",
          "Enter:a",
          "Exit:a",
          "Enter:b",
          "Exit:b",
          "Exit:alt"
        ])
        const logged: Array<string> = []
        const capture = Logger.make<unknown, void>(({ logLevel, message }) => {
          logged.push(`${logLevel}: ${Array.isArray(message) ? message.join(" ") : String(message)}`)
        })
        yield* collector.log.pipe(
          Effect.provide(Logger.layer([capture])),
          Effect.provideService(References.MinimumLogLevel, "Debug")
        )
        expect(logged).toEqual([
          'Debug: > alt @0 | "b"∅',
          'Debug:   > a @0 | "b"∅',
          "Debug:   < a | Backtrack",
          'Debug:   > b @0 | "b"∅',
          "Debug:   < b | +1",
          "Debug: < alt | +1"
        ])
      })
    )

    it.effect("collectingTracer's log is filtered below the minimum log level", () =>
      Effect.gen(function* () {
        const collector = Parser.collectingTracer()
        Parser.parse(Parser.trace(firstParser, "a"), "a", { trace: collector.tracer })
        const logged: Array<unknown> = []
        yield* collector.log.pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(message))])))
        expect(collector.events).toHaveLength(2)
        expect(logged).toEqual([])
      })
    )
  })

  describe("recovery", () => {
    const stmt = Parser.terminated(Token.takeWhile(Token.range("a", "z"), { min: 1 }), Token.literal(";"))
    const skip = Parser.terminated(Token.takeTill(";"), Token.literal(";"))

    it("resumeAfter collects errors", () => {
      const program = Parser.repeat(Parser.resumeAfter(stmt, skip))
      const result = Parser.parseRecoverable(program, "ab;12;cd;")
      expect(result.value).toEqual(Option.some([Option.some("ab"), Option.none(), Option.some("cd")]))
      expect(result.errors.map((error) => error.offset)).toEqual([3])
    })

    it("resumeAfter is inert outside parseRecoverable", () => {
      const program = Parser.repeat(Parser.resumeAfter(stmt, skip))
      expectFailure(Parser.allConsuming(program), "ab;12;cd;")
    })

    it("retryAfter", () => {
      const word = Token.takeWhile(Token.range("a", "z"), { min: 1 })
      const junk = Token.takeWhile(Token.range("0", "9"), { min: 1 })
      const parser = Parser.retryAfter(word, junk)
      const result = Parser.parseRecoverable(parser, "12abc")
      expect(result.value).toEqual(Option.some("abc"))
      expect(result.errors).toHaveLength(1)
    })
  })
})

describe("combinator", () => {
  // The doc comment's example, with its loop written as recursion
  const count = <A, B>(item: Parser.Parser<A>, sep: Parser.Parser<B>) =>
    Parser.combinator([item, sep], ([itemStep, sepStep]) => {
      const more = (state: Input.State<string>, total: number): number | Input.Fail => {
        const start = state.pos
        if (sepStep(state) === Input.Fail || itemStep(state) === Input.Fail) {
          if (state.mode !== "Backtrack") return Input.Fail
          state.rewind(start)
          return total
        }
        return more(state, total + 1)
      }
      return (state) => (itemStep(state) === Input.Fail ? Input.Fail : more(state, 1))
    })

  it("runs interpreted and compiled", () => {
    const parser = Parser.terminated(count(Ascii.digit1, Token.literal(",")), Parser.eof)
    ;[parser, Compiler.closure(Parser.named(parser, "closure")), Compiler.jit(Parser.named(parser, "jit"))].forEach(
      (value) => {
        expectSuccess(value, "1,22,333", 3)
        expectSuccess(value, "7", 1)
        expect(expectFailure(value, "").offset).toBe(0)
        expect(expectFailure(value, "1,22,").offset).toBe(5)
      }
    )
  })
})

import { describe, expect, it } from "@effect/vitest"
import * as Arithmetic from "../examples/arithmetic.js"
import * as Json from "../examples/json.js"
import { jsonGrammar } from "../examples/json-text.js"
import { Ascii, Encoding, Parser, Text, Token } from "../src/index.js"
import type { Node, ParserLike } from "../src/internal/node.js"
import { children, nodeOf } from "../src/internal/node.js"

/** Counts the description nodes reachable from a parser, by tag. */
const tags = (root: ParserLike): Partial<Record<Node["_tag"], number>> => {
  const seen = new WeakSet<ParserLike>()

  const out: Partial<Record<Node["_tag"], number>> = {}
  const visit = (parserLike: ParserLike) => {
    if (seen.has(parserLike)) return
    seen.add(parserLike)
    const node = nodeOf(parserLike)
    out[node._tag] = (out[node._tag] ?? 0) + 1
    children(node).forEach((current) => visit(current))
  }
  visit(root)
  return out
}

const tagOf = (parserLike: ParserLike): Node["_tag"] => nodeOf(parserLike)._tag

describe("parser descriptions", () => {
  it("describes the JSON grammars completely", () => {
    ;[Json.json, jsonGrammar(Text.string), jsonGrammar(Text.utf8)].forEach((root) => {
      const tagsResult = tags(root)
      expect(tagsResult.Opaque).toBeUndefined()
      expect(tagsResult.Dispatch).toBe(2)
      expect(tagsResult.Suspend).toBeGreaterThan(0)
    })
  })

  it("marks undescribable parsers as opaque", () => {
    expect(tagOf(Parser.make(() => 1))).toBe("Opaque")
    expect(
      tagOf(
        Parser.gen(function* () {
          return yield* Token.any
        })
      )
    ).toBe("Opaque")
    // The Pratt loop is described as a combinator, so the parsers inside it compile
    expect(tags(Arithmetic.ast).Opaque).toBeUndefined()
    expect(tags(Arithmetic.ast).Combinator).toBe(1)
  })

  it("keeps the description through named and pipe", () => {
    const parser = Token.literal("a").pipe(Parser.named("a"))
    expect(nodeOf(parser)).toEqual({ _tag: "Literal", literal: "a", caseless: false, encoding: undefined })
    expect(tagOf(Ascii.decUint)).toBe("MapOrFail")
  })

  it("records sequencing outputs", () => {
    const firstParser = Token.literal("a")
    const secondParser = Token.literal("b")
    expect(nodeOf(Parser.preceded(firstParser, secondParser))).toMatchObject({ _tag: "Seq", output: 1 })
    expect(nodeOf(Parser.terminated(firstParser, secondParser))).toMatchObject({ _tag: "Seq", output: 0 })
    expect(nodeOf(Parser.separatedPair(firstParser, secondParser, firstParser))).toMatchObject({
      _tag: "Seq",
      output: [0, 2]
    })
    expect(nodeOf(Parser.repeat(firstParser, { min: 1 }))).toMatchObject({ _tag: "Repeat", min: 1, max: Infinity })
  })

  it("records the encoding of Text parsers", () => {
    expect(nodeOf(Text.utf8.literal("x"))).toMatchObject({ _tag: "Literal", encoding: Encoding.utf8 })
    expect(nodeOf(Text.utf16le.alpha1)).toMatchObject({ _tag: "TakeWhile", min: 1, encoding: Encoding.utf16le })
    expect(nodeOf(Text.string.taken(Text.string.any))).toMatchObject({ _tag: "Taken", encoding: Encoding.string })
    expect(nodeOf(Ascii.alpha1)).toMatchObject({ _tag: "TakeWhile", min: 1, encoding: undefined })
  })
})

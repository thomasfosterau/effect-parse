import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { assert, describe, expect, it } from "@effect/vitest"
import * as Json from "../examples/json-syntax.js"
import type { Input } from "../src/index.js"
import { Encoding, Parser, Syntax, Text, Token } from "../src/index.js"
import { JsonDocument, jsonText } from "./generators.js"

type Node = Syntax.SyntaxNode

const compile = (source: string) =>
  Result.match(Syntax.query(source), { onFailure: (error) => assert.fail(error.message), onSuccess: (query) => query })

/** Each match as `name=text` captures. */
const found = <I extends Input.Input>(
  source: string,
  tree: Syntax.Tree<unknown, unknown, I>,
  options?: Syntax.QueryOptions
) =>
  globalThis.Array.from(Syntax.matches(compile(source), tree, options), (queryMatch) =>
    queryMatch.captures.map((capture) => `${capture.name}=${String(capture.node.text)}`).join(" ")
  )

const json = (text: string) => Syntax.parse(Json.json, text)

const errorOf = (source: string) => {
  const result = Syntax.query(source)
  if (Result.isSuccess(result)) return assert.fail(`expected an error in ${source}`)
  return result.failure
}

describe("Syntax.query", () => {
  describe("patterns", () => {
    it("matches kinds, fields, anonymous nodes and wildcards", () => {
      const tree = json('{"a": 1, "b": [2]}')
      expect(found("(number) @n", tree)).toEqual(["n=1", "n=2"])
      expect(found("(pair key: (string) @k value: (number) @v)", tree)).toEqual(['k="a" v=1'])
      expect(found("(pair value: (string) @v)", tree)).toEqual([])
      expect(found('(pair ":" @colon)', tree)).toEqual(["colon=:", "colon=:"])
      expect(found("(pair value: (_) @v)", tree)).toEqual(["v=1", "v=[2]"])
      expect(found("(array _ @any)", tree)).toEqual(["any=[", "any=2", "any=]"])
      expect(found("(array (_) @named)", tree)).toEqual(["named=2"])
      expect(found("key: _ @k", tree)).toEqual(['k="a"', 'k="b"'])
    })

    it("does not match a token's text as a named kind, or a kind as a token", () => {
      const tree = json("[true]")
      expect(found('"true" @t', tree)).toEqual([])
      expect(found("(true) @t", tree)).toEqual(["t=true"])
    })

    it("matches children in order, with others between them", () => {
      const tree = json('[1, "a", 2, "b"]')
      expect(found("(array (number) @n (string) @s)", tree)).toEqual(['n=1 s="a"', 'n=1 s="b"', 'n=2 s="b"'])
    })

    it("finds one match for each set of captures", () => {
      const tree = json('[1, "a", 2, "b"]')
      expect(found("(array (number)) @a", tree)).toHaveLength(1)
      expect(found("(array (number) (string) @s)", tree)).toEqual(['s="a"', 's="b"'])
      expect(found("(array [(number) @n (string)])", tree)).toEqual(["n=1", "", "n=2"])
    })

    it("matches errors", () => {
      const tree = json('{"a": [1, x, 2]}')
      expect(found("(pair key: (_) @k value: (array (ERROR) @e))", tree)).toEqual(['k="a" e=x'])
    })

    it("takes the first alternative that matches", () => {
      const tree = json("[1, [2], {}]")
      expect(found("[(array (number) @inner) (array) @outer (object) @o]", tree)).toEqual([
        "inner=1",
        "inner=2",
        "o={}"
      ])
      expect(found("[(array (object) @inner) (array) @outer] @all", tree)).toEqual([
        "all=[1, [2], {}] inner={}",
        "all=[2] outer=[2]"
      ])
      expect(found('(array ["[" "]"] @bracket)', json("[]"))).toEqual(["bracket=[", "bracket=]"])
    })

    it("fills quantified patterns greedily before the next required one", () => {
      const tree = json('[1, 2, "a", 3, "b"]')
      expect(found("(array (number)* @n)", tree)).toEqual(["n=1 n=2 n=3"])
      expect(found("(array (number)* @n (string) @s)", tree)).toEqual(['n=1 n=2 s="a"', 'n=1 n=2 n=3 s="b"'])
      expect(found("(array (number)? @n (string) @s)", tree)).toEqual(['n=1 s="a"', 'n=1 s="b"'])
      expect(found("(array (string)+ @s (number) @n)", tree)).toEqual(['s="a" n=3'])
      expect(found("(array (true)* @t (string)* @s)", tree)).toEqual(['s="a" s="b"'])
      expect(found("(array (true)+ @t)", tree)).toEqual([])
      expect(found("(array (true)? @t) @a", json("[]"))).toEqual(["a=[]"])
    })

    it("leaves a later `+` a child, and not more", () => {
      const tree = json("[1, 2, 3]")
      expect(found("(array (number)* @a (number)+ @b)", tree)).toEqual(["a=1 a=2 b=3"])
      expect(found("(array (number)+ @a (number)+ @b (number)+ @c)", tree)).toEqual(["a=1 b=2 c=3"])
      expect(found("(array (number)+ @a (number)+ @b (number)+ @c (number)+ @d)", tree)).toEqual([])
    })

    it("combines the matches inside several children", () => {
      const tree = json('{"a": [1, 2], "b": [3]}')
      expect(found("(object (pair value: (array (number) @x)) (pair value: (array (number) @y)))", tree)).toEqual([
        "x=1 y=3",
        "x=2 y=3"
      ])
    })

    it("gives a node several names", () => {
      expect(found("(number) @a @b", json("1"))).toEqual(["a=1 b=1"])
    })

    it("orders matches by node, then pattern", () => {
      const query = compile("(number) @n (_) @any")
      expect(
        globalThis.Array.from(Syntax.matches(query, json("[1]")), (queryMatch) => [
          queryMatch.pattern,
          queryMatch.captures[0]?.node.kind
        ])
      ).toEqual([
        [1, "document"],
        [1, "array"],
        [0, "number"],
        [1, "number"]
      ])
      expect(query.captureNames).toEqual(["n", "any"])
    })

    it("ignores comments and accepts an empty query", () => {
      expect(found("; all (string) @s\n(number) ; here\n @n ; end", json('["a", 1]'))).toEqual(["n=1"])
      expect(found(" ; nothing", json("1"))).toEqual([])
    })

    it("searches a long list without revisiting it for each match", () => {
      // Quadratic work on 20 000 elements would take far longer than the test's time limit
      const tree = json(`[${"1,".repeat(20_000)}"end"]`)
      expect(found("(array (number) @a (string) @b)", tree)).toHaveLength(20_000)
      expect(found("(array (number)* (string)+ (number) @a)", tree)).toEqual([])
    })
  })

  describe("predicates", () => {
    const tree = json('{"width": 1, "height": 2, "x": "x"}')
    const keys = (predicate: string) => found(`(pair key: (_) @k value: (_) @v ${predicate})`, tree)

    it("filters by text", () => {
      expect(keys(String.raw`(#eq? @k "\"width\"")`)).toEqual(['k="width" v=1'])
      expect(keys(String.raw`(#not-eq? @k "\"width\"")`)).toEqual(['k="height" v=2', 'k="x" v="x"'])
      expect(keys("(#eq? @k @v)")).toEqual(['k="x" v="x"'])
      expect(keys("(#not-eq? @k @v)")).toHaveLength(2)
      expect(keys('(#match? @k "t")')).toEqual(['k="width" v=1', 'k="height" v=2'])
      expect(keys('(#not-match? @k "t")')).toEqual(['k="x" v="x"'])
      expect(keys('(#any-of? @v "2" "3" "1")')).toHaveLength(2)
      expect(keys('(#match? @k "t") (#eq? @v "2")')).toEqual(['k="height" v=2'])
    })

    it("applies wherever it is written in the pattern", () => {
      expect(found('((number) @n (#eq? @n "2"))', tree)).toEqual(["n=2"])
      expect(found('(object (pair value: (number) @n (#eq? @n "2")))', tree)).toEqual(["n=2"])
      expect(found('(object (pair (number) @n (#eq? @n "2")))', tree)).toEqual(["n=2"])
      expect(found('(value: (number) @n (#eq? @n "2"))', tree)).toEqual(["n=2"])
    })

    it("requires every node under a name to pass, and holds for none", () => {
      const query = '(array (number)* @n (#eq? @n "1")) @a'
      expect(found(query, json("[1, 1]"))).toEqual(["a=[1, 1] n=1 n=1"])
      expect(found(query, json("[1, 2]"))).toEqual([])
      expect(found(query, json("[]"))).toEqual(["a=[]"])
    })

    it("reads bytes in the tree's encoding", () => {
      const word = <I extends Input.Input>(parser: Parser.Parser<string, never, never, I>) =>
        Syntax.node(parser, "word")
      const utf8 = Syntax.parse(word(Text.utf8.takeTill(" ")), new TextEncoder().encode("é"))
      expect(globalThis.Array.from(Syntax.matches(compile('((word) @w (#eq? @w "é"))'), utf8))).toHaveLength(1)
      const bytes = Uint8Array.of(0x61, 0, 0x62, 0)
      const utf16 = Syntax.parse(word(Text.utf16le.takeTill(" ")), bytes)
      const query = compile('((word) @w (#eq? @w "ab"))')
      expect(globalThis.Array.from(Syntax.matches(query, utf16, { encoding: Encoding.utf16le }))).toHaveLength(1)
    })

    it("joins the elements of a token array", () => {
      const tokens = Syntax.parse(Syntax.node(Parser.repeat(Token.anyToken<ReadonlyArray<string>>()), "all"), [
        "a",
        "b"
      ])
      expect(globalThis.Array.from(Syntax.matches(compile('((all) @t (#eq? @t "ab"))'), tokens))).toHaveLength(1)
    })
  })

  describe("errors", () => {
    it.each([
      ["(pair", 5],
      ["(pair key: )", 11],
      ["(a) )", 4],
      ["(a [])", 4],
      ['(a "b', 5],
      ["(a) @", 5],
      ["(a . (b))", 3],
      ["(a !b)", 3],
      ["(a)+", 3],
      ["(a [(b)* (c)])", 7],
      ["((a) (b))", 5],
      ["()", 0],
      ['((a) @x (#set! @x "y"))', 9],
      ['((a) @x (#eq? @y "y"))', 14],
      ['((a) @x (#eq? "y" @x))', 14],
      ["((a) @x (#eq? @x))", 9],
      ["((a) @x (#any-of? @x))", 9],
      ["((a) @x (#any-of? @x @x))", 21],
      ["((a) @x (#match? @x @x))", 20],
      ['((a) @x (#match? @x "("))', 20],
      ["(b) @y ((a) (#eq? @y @y))", 18]
    ])("reports what is wrong with %s", (source, offset) => {
      expect([source, errorOf(source).offset]).toEqual([source, offset])
    })

    it("shows the error in the query", () => {
      const error = errorOf('(a) @x\n((a) @x (#eq? @y "y"))')
      expect(error._tag).toBe("QueryError")
      expect(error.position).toEqual({ line: 2, column: 15 })
      expect(error.message).toContain("the pattern has no capture @y")
      expect(error.message).toContain('2 | ((a) @x (#eq? @y "y"))')
    })
  })

  describe("captures", () => {
    it("lists captures in document order, outer nodes first", () => {
      const query = compile("(array (number) @n (string) @s) (pair) @p (object) @o (document) @d")
      const captures = Syntax.captures(query, json('{"a": [1, 2, "b"]}'))
      expect(captures.map((capture) => capture.name)).toEqual(["d", "o", "p", "n", "n", "s", "s"])
      expect(Syntax.captures(compile("(array) @a (document) @d"), json("[]")).map((capture) => capture.name)).toEqual([
        "d",
        "a"
      ])
    })
  })

  describe("ranges", () => {
    it("finds the matches whose outermost node overlaps the range", () => {
      const tree = json("[10, 20, 30]")
      expect(found("(number) @n", tree, { range: [5, 7] })).toEqual(["n=20"])
      expect(found("(number) @n", tree, { range: [6, 10] })).toEqual(["n=20", "n=30"])
      expect(found("(number) @n", tree, { range: [3, 5] })).toEqual([])
      expect(found("(array (number) @n)", tree, { range: [5, 7] })).toEqual(["n=10", "n=20", "n=30"])
      // Empty ranges find the nodes they touch
      expect(found("(number) @n", tree, { range: [7, 7] })).toEqual(["n=20"])
      expect(found("(number) @n", tree, { range: [8, 8] })).toEqual([])
    })

    it("rejects an invalid range at once", () => {
      const query = compile("(number) @n")
      expect(() => Syntax.matches(query, json("1"), { range: [1, 0] })).toThrow(RangeError)
      expect(() => Syntax.matches(query, json("1"), { range: [-1, 0] })).toThrow(RangeError)
    })

    it("looks only at the nodes around an edit", () => {
      const tree = json(`[${globalThis.Array.from({ length: 200 }, (_, index) => `{"k": ${index + 100}}`).join(", ")}]`)
      const start = tree.input.indexOf("150")
      const edited = Syntax.replace(tree, start, start + 3, "7")
      const range = [start, start + 1] as const
      // Reading the kind of any node outside the range throws
      const outside = [...edited.root.descendants()].filter(
        (syntaxNode) => syntaxNode.start >= range[1] || syntaxNode.end <= range[0]
      )
      outside.forEach((node) =>
        Object.defineProperty(node.green, "kind", {
          get: () => assert.fail(`looked at [${node.start}, ${node.end})`)
        })
      )
      expect(outside.length).toBeGreaterThan(1000)
      expect(found("(number) @n", edited, { range })).toEqual(["n=7"])
      expect(() => found("(number) @n", edited)).toThrow("looked at")
    })
  })

  describe("agreement with reference walks", () => {
    const kinds = (nodes: ReadonlyArray<Node>, kind: string) => nodes.filter((node) => node.kind === kind)
    const all = (tree: Syntax.Tree<unknown>, kind: string) => [...tree.root.descendantsOfKind(kind)]
    const field = (node: Node, name: string) => Option.toArray(node.childByField(name))

    /** Queries, each with a walk that lists the nodes captured by each match. */
    const references: ReadonlyArray<readonly [string, (tree: Syntax.Tree<unknown>) => Array<ReadonlyArray<Node>>]> = [
      ["(number) @n", (tree) => all(tree, "number").map((syntaxNode) => [syntaxNode])],
      [
        "(pair key: (string) @k value: (number) @v) @p",
        (tree) =>
          all(tree, "pair").flatMap((syntaxNode) =>
            field(syntaxNode, "key").flatMap((key) =>
              kinds(field(syntaxNode, "value"), "number").map((kind) => [syntaxNode, key, kind])
            )
          )
      ],
      [
        "(array (number) @a (string) @b)",
        (tree) =>
          all(tree, "array").flatMap((syntaxNode) =>
            kinds(syntaxNode.children, "number").flatMap((kind) =>
              kinds(syntaxNode.children, "string")
                .filter((node) => node.index > kind.index)
                .map((node) => [kind, node])
            )
          )
      ],
      [
        '(array "[" @open (_)* @items "]" @close)',
        (tree) =>
          all(tree, "array").flatMap((syntaxNode) =>
            kinds(syntaxNode.children, "[").flatMap((open) =>
              kinds(syntaxNode.children, "]").map((close) => [open, ...syntaxNode.namedChildren, close])
            )
          )
      ],
      [
        "(array [(number) (string)]+ @atom) @a",
        (tree) =>
          all(tree, "array").flatMap((syntaxNode) => {
            const atoms = syntaxNode.children.filter((child) => child.kind === "number" || child.kind === "string")
            return Array.match(atoms, { onEmpty: () => [], onNonEmpty: (some) => [[syntaxNode, ...some]] })
          })
      ],
      [
        "(pair value: (_ (ERROR) @e))",
        (tree) =>
          all(tree, "pair").flatMap((syntaxNode) =>
            field(syntaxNode, "value").flatMap((value) => kinds(value.children, "ERROR").map((kind) => [kind]))
          )
      ],
      [
        '((number) @n (#match? @n "^-"))',
        (tree) =>
          all(tree, "number")
            .filter((syntaxNode) => syntaxNode.text.startsWith("-"))
            .map((syntaxNode) => [syntaxNode])
      ],
      [
        "(object (pair value: (_) @v) (pair value: (_) @w) (#eq? @v @w))",
        (tree) =>
          all(tree, "object").flatMap((syntaxNode) => {
            const values = kinds(syntaxNode.children, "pair").flatMap((kind) =>
              field(kind, "value").filter((value) => value.named)
            )
            return values.flatMap((value, index) =>
              values
                .slice(index + 1)
                .filter((writer) => value.text === writer.text)
                .map((writer) => [value, writer])
            )
          })
      ]
    ]
    const queries = references.map(([source, walk]) => [compile(source), walk] as const)
    const describeNodes = (nodes: ReadonlyArray<Node>) => nodes.map((node) => `${node.kind}[${node.start},${node.end})`)
    const matched = (query: Syntax.Query, tree: Syntax.Tree<unknown>, options?: Syntax.QueryOptions) =>
      globalThis.Array.from(Syntax.matches(query, tree, options), (queryMatch) =>
        describeNodes(queryMatch.captures.map((capture) => capture.node))
      )
    const offset = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 << 16 }))
    const alphabet = '[]{},:"1a \n-'

    it.prop(
      "generated JSON",
      { doc: JsonDocument },
      ({ doc }) => {
        const tree = json(jsonText(doc, alphabet))
        queries.forEach(([query, walk]) => assert.deepStrictEqual(matched(query, tree), walk(tree).map(describeNodes)))
      },
      { arbitrary: { runs: 200 } }
    )

    it.prop(
      "ranges of edited JSON",
      { doc: JsonDocument, at: offset, length: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })) },
      ({ at, doc, length }) => {
        const tree = json(jsonText(doc, alphabet))
        const start = at % (tree.input.length + 1)
        const edited = Syntax.replace(tree, start, Math.min(tree.input.length, start + length), "1,")
        const range = [start, start + 2] as const
        const query = compile("(_) @n")
        const inRange = (node: Node) =>
          node.start === node.end
            ? node.start <= range[1] && node.end >= start
            : node.start < range[1] && node.end > start
        assert.deepStrictEqual(
          matched(query, edited, { range }),
          [...edited.root.descendants()]
            .filter((syntaxNode) => syntaxNode.named && inRange(syntaxNode))
            .map((syntaxNode) => describeNodes([syntaxNode]))
        )
      },
      { arbitrary: { runs: 150 } }
    )
  })
})

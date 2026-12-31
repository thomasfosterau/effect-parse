import * as Formatter from "effect/Formatter"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { assert, describe, expect, it } from "@effect/vitest"
import * as Json from "../examples/json-syntax.js"

import type { Input } from "../src/index.js"
import { Ascii, Compiler, Expression, Lexer, Parser, Syntax, Text, Token } from "../src/index.js"
import { JsonDocument, jsonText, randomJson, rng } from "./generators.js"
import { layouts } from "./layouts.js"
import { some } from "./utils.js"

import { at as arrayAt } from "../src/internal/array.js"
const ws = Ascii.multispace0
const number = Syntax.node(Ascii.decInt, "number")
const name = Syntax.node(Ascii.alpha1, "name")
const list = Syntax.node(
  Parser.delimited(
    Syntax.token(Token.literal("[")),
    Parser.separated(Parser.delimited(ws, number, ws), Syntax.token(Token.literal(","))),
    Syntax.token(Token.literal("]"))
  ),
  "list"
)

/** Everything observable about a node and its descendants. */
interface Outline {
  readonly kind: string
  readonly named: boolean
  readonly field: Syntax.SyntaxNode<Input.Input>["field"]
  readonly start: number
  readonly end: number
  readonly value: unknown
  readonly children: ReadonlyArray<Outline>
}

/** Everything observable about a tree, for comparisons. */
const snapshot = <I extends Input.Input>(tree: Syntax.Tree<unknown, unknown, I>) => {
  const outline = (syntaxNode: Syntax.SyntaxNode<I>): Outline => ({
    kind: syntaxNode.kind,
    named: syntaxNode.named,
    field: syntaxNode.field,
    start: syntaxNode.start,
    end: syntaxNode.end,
    value: syntaxNode.value,
    children: syntaxNode.children.map(outline)
  })
  return {
    value: tree.value,
    errors: tree.errors.map((error) => ({ offset: error.offset, mode: error.mode, message: error.message })),
    root: outline(tree.root)
  }
}

describe("Syntax", () => {
  describe("trees", () => {
    it("builds nodes with spans, values and children", () => {
      const tree = Syntax.parse(list, "[1, 22,3]")
      expect(tree.value).toEqual(Option.some([1, 22, 3]))
      expect(tree.hasErrors).toBe(false)
      const root = tree.root
      expect([root.kind, root.start, root.end]).toEqual(["list", 0, 9])
      expect(root.children.map((child) => [child.kind, child.named, child.text])).toEqual([
        ["[", false, "["],
        ["number", true, "1"],
        [",", false, ","],
        ["number", true, "22"],
        [",", false, ","],
        ["number", true, "3"],
        ["]", false, "]"]
      ])
      expect(root.namedChildren.map((namedChild) => namedChild.value)).toEqual([1, 22, 3])
      expect(String(tree)).toBe("(list (number) (number) (number))")
    })

    it("wraps a grammar that is not a node in a root", () => {
      const tree = Syntax.parse(Parser.preceded(ws, list), "  [1]")
      expect(String(tree)).toBe("(document (list (number)))")
      expect(Syntax.parse(Parser.preceded(ws, list), "[1]", { kind: "file" }).root.kind).toBe("file")
      expect(tree.root.value).toEqual([1])
    })

    it("names fields", () => {
      const pair = Syntax.node(
        Parser.separatedPair(Syntax.field(name, "key"), Token.literal("="), Syntax.field(number, "value")),
        "pair"
      )
      const tree = Syntax.parse(Parser.separated(pair, Token.literal(";")), "a=1;b=2")
      expect(String(tree)).toBe("(document (pair key: (name) value: (number)) (pair key: (name) value: (number)))")
      const second = some(tree.root.child(1))
      expect(some(second.childByField("key")).text).toBe("b")
      expect(some(second.childByField("value")).value).toBe(2)
      expect(second.childByField("other")).toEqual(Option.none())
      expect(second.childrenByField("key").map((syntaxNode) => syntaxNode.text)).toEqual(["b"])
      expect(second.child(0).pipe(Option.flatMap((syntaxNode) => syntaxNode.field))).toEqual(Option.some("key"))
    })

    it("navigates parents and siblings", () => {
      const tree = Syntax.parse(list, "[1,2,3]")
      const two = tree.descendantAt(3)
      expect([two.kind, two.text]).toEqual(["number", "2"])
      expect(Option.map(two.parent, (syntaxNode) => syntaxNode.kind)).toEqual(Option.some("list"))
      expect(Option.map(two.nextSibling, (syntaxNode) => syntaxNode.kind)).toEqual(Option.some(","))
      expect(Option.map(two.nextNamedSibling, (syntaxNode) => syntaxNode.text)).toEqual(Option.some("3"))
      expect(Option.map(two.previousNamedSibling, (syntaxNode) => syntaxNode.text)).toEqual(Option.some("1"))
      expect(Option.map(two.previousSibling, (syntaxNode) => syntaxNode.text)).toEqual(Option.some(","))
      expect(Option.map(tree.root.child(-1), (syntaxNode) => syntaxNode.kind)).toEqual(Option.some("]"))
      expect(tree.root.child(99)).toEqual(Option.none())
      expect(tree.root.parent).toEqual(Option.none())
    })

    it("finds the smallest node containing a range", () => {
      const tree = Syntax.parse(list, "[10,20]")
      expect(tree.descendantAt(4).text).toBe("20")
      expect(tree.descendantAt(4, 6).text).toBe("20")
      expect(tree.descendantAt(2, 5).kind).toBe("list")
      expect(tree.descendantAt(3).kind).toBe(",")
      expect(tree.root.namedDescendantAt(3).kind).toBe("list")
      expect(tree.descendantAt(7).kind).toBe("list")
      expect(Option.map(tree.root.childAt(3), (syntaxNode) => syntaxNode.kind)).toEqual(Option.some(","))
      expect(tree.root.childIndexAt(100)).toBe(-1)
    })

    it("walks with a cursor and iterates descendants", () => {
      const tree = Syntax.parse(list, "[1,2]")
      const cursor = tree.walk()
      expect(cursor.gotoFirstChild()).toBe(true)
      expect(cursor.node.kind).toBe("[")
      expect(cursor.gotoNextSibling()).toBe(true)
      expect(cursor.node.text).toBe("1")
      expect(cursor.gotoFirstChild()).toBe(false)
      expect(cursor.gotoPreviousSibling()).toBe(true)
      expect(cursor.gotoParent()).toBe(true)
      expect(cursor.gotoParent()).toBe(false)
      expect(cursor.gotoLastChild()).toBe(true)
      expect(cursor.node.kind).toBe("]")
      cursor.reset(tree.root)
      cursor.gotoDescendantAt(3)
      expect(cursor.node.text).toBe("2")
      expect([...tree.root.descendants()].map((syntaxNode) => syntaxNode.kind)).toEqual([
        "list",
        "[",
        "number",
        ",",
        "number",
        "]"
      ])
      expect([...tree.root.descendantsOfKind("number")].map((syntaxNode) => syntaxNode.value)).toEqual([1, 2])
      // A cursor started at a node stays inside it
      const sub = some(tree.root.child(1)).walk()
      expect(sub.gotoNextSibling()).toBe(false)
      expect(sub.gotoParent()).toBe(false)
    })

    it("reports line and column positions", () => {
      const tree = Syntax.parse(Parser.preceded(ws, list), "\n\n  [1,\n 😀2]".replace("😀", ""))
      expect(tree.lineColumn(0)).toEqual({ line: 1, column: 1 })
      expect(tree.lineColumn(4)).toEqual({ line: 3, column: 3 })
      expect(tree.lineColumn(9)).toEqual({ line: 4, column: 2 })
      const text = "a\n😀b"
      const t2 = Syntax.parse(
        Parser.preceded(
          Token.takeWhile((character: string) => character !== "b"),
          Syntax.node(Token.literal("b"), "b")
        ),
        text
      )
      expect(t2.lineColumn(4)).toEqual({ line: 2, column: 2 })
    })

    it("parses byte and array inputs", () => {
      const bytes = Syntax.node(Text.utf8.literal("é"), "e")
      const tree = Syntax.parse(Parser.repeat(bytes), new TextEncoder().encode("éé"))
      expect(tree.root.children.map((child) => [child.start, child.end])).toEqual([
        [0, 2],
        [2, 4]
      ])
      expect(some(tree.root.child(0)).text).toEqual(new Uint8Array([0xc3, 0xa9]))
      const tokens = Syntax.node(Token.anyToken<ReadonlyArray<number>>(), "t")
      expect(
        Syntax.parse(Parser.repeat(tokens), [1, 2, 3]).root.namedChildren.map((namedChild) => namedChild.value)
      ).toEqual([1, 2, 3])
    })
  })

  describe("backtracking", () => {
    it("drops the nodes of abandoned alternatives", () => {
      const call = Syntax.node(Parser.seq(name, Token.literal("(")), "call")
      const firstParser = Parser.alt(call, Parser.seq(name, Token.literal("!")))
      expect(String(Syntax.parse(firstParser, "ab!"))).toBe("(document (name))")
      // An alternative that consumed the same input without nodes
      const secondParser = Parser.alt(
        Parser.seq(name, Token.literal("(")),
        Parser.seq(Ascii.alpha1, Token.literal("!"))
      )
      expect(String(Syntax.parse(secondParser, "ab!"))).toBe("(document)")
    })

    it("drops the nodes built by lookahead", () => {
      const firstParser = Parser.preceded(Parser.peek(name), Ascii.alpha1)
      expect(String(Syntax.parse(firstParser, "ab"))).toBe("(document)")
      const secondParser = Parser.preceded(Parser.not(number), name)
      expect(String(Syntax.parse(secondParser, "ab"))).toBe("(document (name))")
    })

    it("drops the nodes of a repetition's failed last attempt", () => {
      const item = Syntax.node(Parser.seq(number, Token.literal(";")), "item")
      const parser = Parser.terminated(Parser.repeat(item), Parser.seq(Ascii.digit1, Token.literal(".")))
      expect(String(Syntax.parse(parser, "1;2;3."))).toBe("(document (item (number)) (item (number)))")
    })

    it("adds no node for an empty match", () => {
      const empty = Syntax.node(Ascii.digit0, "digits")
      expect(String(Syntax.parse(Parser.seq(empty, name), "ab"))).toBe("(document (name))")
    })
  })

  describe("errors", () => {
    it("turns recovered failures into ERROR nodes", () => {
      const tree = Syntax.parse(Json.json, '[1, tru, 3, {"a" 1, "b": 2}]')
      expect(String(tree)).toBe(
        "(document (array (number) (ERROR) (number) (object (ERROR) (pair key: (string) value: (number)))))"
      )
      expect(tree.value).toEqual(Option.some([1, 3, { b: 2 }]))
      expect(tree.errors.map((error) => error.offset)).toEqual([4, 17])
      const errorNode = tree.root.descendantAt(5)
      expect([errorNode.kind, errorNode.isError, errorNode.text]).toEqual([Syntax.ERROR, true, "tru"])
      expect(some(errorNode.error).message).toContain("expected")
      expect(tree.root.hasError).toBe(true)
      expect(some(some(tree.root.child(0)).child(1)).hasError).toBe(false)
    })

    it("covers the rest of the input after a fatal failure", () => {
      const tree = Syntax.parse(list, "[1,2;3]")
      expect(tree.value).toEqual(Option.none())
      expect(String(tree)).toBe("(list (number) (number) (ERROR))")
      const error = some(tree.root.child(-1))
      expect([error.start, error.end]).toEqual([4, 7])
      expect(tree.errors).toHaveLength(1)
      const fresh = Parser.parse(list, "[1,2;3]")
      expect(Result.isFailure(fresh) && fresh.failure.message).toBe(arrayAt(tree.errors, 0).message)
    })

    it("covers trailing input", () => {
      const tree = Syntax.parse(list, "[1] x")
      expect(String(tree)).toBe("(list (number) (ERROR))")
      expect(tree.errors[0]?.offset).toBe(3)
      expect(tree.value).toEqual(Option.none())
    })
  })

  describe("annotations outside Syntax", () => {
    it("change nothing, interpreted or compiled", () => {
      const docs = ["[1, tru, 3]", '{"a": [1, {"b": null}], "c": "x"}', "[1,,2]", "[", " 12 "]
      ;(["closure", "jit", "wasm"] as const).forEach((backend) => {
        const compiled = Compiler[backend](Parser.named(Json.json, "json"))
        docs.forEach((doc) => {
          const interpreted = Parser.parse(Json.json, doc)
          const fast = Parser.parse(compiled, doc)
          const message = (entry: { readonly message: string }) => entry.message
          expect(Result.mapError(fast, message)).toEqual(Result.mapError(interpreted, message))
        })
      })
      expect(Parser.parse(list, "[1,2]")).toEqual(Result.succeed([1, 2]))
    })
  })

  describe("incremental parsing", () => {
    it("reuses the nodes an edit doesn't touch", () => {
      let parsed = 0
      const counted = Syntax.node(Ascii.decInt.pipe(Parser.tap(() => parsed++)), "number")
      const items = Syntax.node(Parser.separated(counted, Token.literal(",")), "items")
      const text = Array.from({ length: 1000 }, (_, index) => String(index)).join(",")
      const tree = Syntax.parse(items, text)
      expect(parsed).toBe(1000)
      parsed = 0
      const at = text.indexOf(",500,") + 1
      const edited = Syntax.replace(tree, at, at + 3, "-5")
      expect(parsed).toBe(1)
      expect(edited.reused).toBe(999)
      expect(Option.map(edited.value, (values) => values[500])).toEqual(Option.some(-5))
      expect(snapshot(edited)).toEqual(snapshot(Syntax.parse(items, edited.input)))
    })

    it("keeps the values of reused nodes", () => {
      const tree = Syntax.parse(Json.json, '[{"a": 1}, {"b": 2}]')
      const edited = Syntax.reparse(tree, '[{"a": 1}, {"b": 3}]')
      const at = (target: typeof tree, index: number, innerIndex: number) =>
        some(some(target.root.child(index)).child(innerIndex)).value
      expect(at(edited, 0, 1)).toBe(at(tree, 0, 1))
      expect(at(edited, 0, 3)).toEqual({ b: 3 })
    })

    it("re-parses nodes whose lookahead reached the edit", () => {
      // `alpha1` read the "c" after "ab" to know that the name ended
      const names = Parser.separated(name, Token.literal(" "))
      const tree = Syntax.parse(names, "ab cd")
      const joined = Syntax.reparse(tree, "abcd", { start: 2, oldEnd: 3, newEnd: 2 })
      expect(joined.root.children.map((child) => child.text)).toEqual(["abcd"])
      const appended = Syntax.replace(Syntax.parse(names, "ab"), 2, 2, "c")
      expect(appended.root.children.map((child) => child.text)).toEqual(["abc"])
      expect(appended.reused).toBe(0)
    })

    it("re-parses nodes whose lookahead peeked past their end", () => {
      // `a` is only a node before "bc": the peek reads two units further than the node ends,
      // and records no failure, so only where the cursor went says how far the node looked
      const parser = Syntax.node(Parser.terminated(Token.literal("a"), Parser.peek(Token.literal("bc"))), "a")
      const doc = Parser.seq(
        Parser.alt(parser, Token.literal("a")),
        Token.takeWhile(() => true)
      )
      const tree = Syntax.parse(doc, "abc")
      expect(tree.root.children.map((child) => child.kind)).toEqual(["a"])
      const edited = Syntax.replace(tree, 2, 3, "x")
      expect(edited.reused).toBe(0)
      expect(snapshot(edited)).toEqual(snapshot(Syntax.parse(doc, "abx")))
    })

    it("re-parses nodes whose tokens read past where they stopped", () => {
      const textString = Text.string
      // [grammar, input, edit start, replacement]: each node's parse read the edited unit without consuming it
      const cases: ReadonlyArray<readonly [Parser.Parser<unknown>, string, number, string]> = [
        // A literal that failed part way, before a shorter alternative matched
        [Parser.alt(Token.literal("abcd"), Token.literal("ab")), "abcz", 3, "d"],
        [Parser.alt(textString.literal("abcd"), textString.literal("ab")), "abcz", 3, "d"],
        [Parser.alt(Ascii.caseless("abcd"), Token.literal("ab")), "abcz", 3, "D"],
        [Parser.alt(textString.caseless("abcd"), textString.literal("ab")), "abcz", 3, "D"],
        // `takeUntil` reads the delimiter it stops at
        [Token.takeUntil("ab"), "xxab", 3, "c"],
        [textString.takeUntil("ab"), "xxab", 3, "c"],
        // `tillLineEnding` reads the line feed after a carriage return
        [Ascii.tillLineEnding, "ab\r\n", 3, "x"],
        [textString.tillLineEnding, "ab\r\n", 3, "x"]
      ]
      cases.forEach(([parser, input, at, text]) => {
        const grammar = Parser.seq(Syntax.node(parser, "x"), Token.rest)
        const edited = Syntax.replace(Syntax.parse(grammar, input), at, at + 1, text)
        expect(
          snapshot(edited),
          `${Option.getOrElse(parser.name, () => "parser")} on ${Formatter.formatJson(input)}`
        ).toEqual(snapshot(Syntax.parse(grammar, edited.input)))
        expect(edited.reused).toBe(0)
      })
    })

    it("applies several edits in order", () => {
      const tree = Syntax.parse(list, "[1,2,3]")
      // "[1,2,3]" -> "[1,2,3,4]" -> "[0,1,2,3,4]"
      const edited = Syntax.reparse(tree, "[0,1,2,3,4]", [
        { start: 6, oldEnd: 6, newEnd: 8 },
        { start: 1, oldEnd: 1, newEnd: 3 }
      ])
      expect(edited.value).toEqual(Option.some([0, 1, 2, 3, 4]))
      // "1", ",", "2", "," and "]"; not "[", whose lookahead reached the second edit, nor "3"
      expect(edited.reused).toBe(5)
      expect(snapshot(edited)).toEqual(snapshot(Syntax.parse(list, "[0,1,2,3,4]")))
    })

    it("finds nodes near and far from the last one reused in a long list", () => {
      const text = `[${Array.from({ length: 60 }, (_, index) => index).join(",")}]`
      const tree = Syntax.parse(list, text)
      const at = (count: number) => text.indexOf(`,${count},`) + 1
      const edits = [
        // Drops elements, so the next node reused is far along the list
        { start: at(10), oldEnd: at(40), newEnd: at(10) },
        { start: 1, oldEnd: 1, newEnd: 3 }
      ]
      const edited = `[7,${text.slice(1, at(10))}${text.slice(at(40))}`
      const reparsed = Syntax.reparse(tree, edited, edits)
      const fresh = Syntax.parse(list, edited)
      expect(reparsed.root.value).toEqual(fresh.root.value)
      expect(reparsed.root.toString()).toBe(fresh.root.toString())
      expect(reparsed.reused).toBeGreaterThan(50)
    })

    it("finds the edit by comparing inputs", () => {
      expect(Syntax.diff("abcdef", "abXYef")).toEqual(Option.some({ start: 2, oldEnd: 4, newEnd: 4 }))
      expect(Syntax.diff("aaa", "aaaa")).toEqual(Option.some({ start: 3, oldEnd: 3, newEnd: 4 }))
      expect(Syntax.diff("abc", "abc")).toEqual(Option.none())
      expect(Syntax.diff(new Uint8Array([1, 2, 3]), new Uint8Array([1, 3]))).toEqual(
        Option.some({ start: 1, oldEnd: 2, newEnd: 1 })
      )
      const tree = Syntax.parse(list, "[1,2]")
      expect(Syntax.reparse(tree, "[1,2]").reused).toBe(5)
    })

    it("rejects edits that don't match the inputs", () => {
      const tree = Syntax.parse(list, "[1,2]")
      expect(() => Syntax.reparse(tree, "[1,2,3]", { start: 4, oldEnd: 4, newEnd: 5 })).toThrow(RangeError)
      expect(() => Syntax.reparse(tree, "[1]", { start: 4, oldEnd: 9, newEnd: 4 })).toThrow(RangeError)
      expect(() => Syntax.replace(tree, 3, 1, "")).toThrow(RangeError)
    })

    it("rejects fractional edit offsets", () => {
      const tree = Syntax.parse(list, "[1,2]")
      const edits = [
        [{ start: 1.5, oldEnd: 2, newEnd: 2 }, "invalid edit: start"],
        [{ start: 1, oldEnd: 1.5, newEnd: 2 }, "invalid edit: oldEnd"],
        [{ start: 1, oldEnd: 1, newEnd: 1.5 }, "invalid edit: newEnd"]
      ] as const
      edits.forEach(([edit, message]) => {
        expect(() => Syntax.reparse(tree, "[1,2]", edit)).toThrow(message)
      })
      expect(() => Syntax.replace(tree, 1.5, 2, "x")).toThrow("invalid start")
      expect(() => Syntax.replace(tree, 1, 2.5, "x")).toThrow("invalid end")
    })

    it("re-parses ERROR nodes and the errors they hold", () => {
      const tree = Syntax.parse(Json.json, "[1, tru, 3]")
      const fixed = Syntax.replace(tree, 7, 7, "e")
      expect(fixed.hasErrors).toBe(false)
      expect(fixed.value).toEqual(Option.some([1, true, 3]))
      const broken = Syntax.replace(fixed, 1, 2, "x")
      expect(broken.errors.map((error) => error.offset)).toEqual([1])
      expect(snapshot(broken)).toEqual(snapshot(Syntax.parse(Json.json, broken.input)))
    })

    it("respects the lookahead option", () => {
      // "[", "1", ",", "2" and "]"; the "," after "2" was followed by the edit
      expect(Syntax.replace(Syntax.parse(list, "[1,2,3]"), 5, 6, "4").reused).toBe(5)
      // Only "]", after the edit
      expect(Syntax.replace(Syntax.parse(list, "[1,2,3]", { lookahead: 100 }), 5, 6, "4").reused).toBe(1)
    })

    /** Random edits of random documents: every reparse must equal a fresh parse. */
    const differential = <A, E>(
      grammar: Parser.Parser<A, E>,
      docs: ReadonlyArray<string>,
      alphabet: ReadonlyArray<string>,
      seed: number
    ) => {
      const random = rng(seed)
      let reused = 0
      docs.forEach((doc) => {
        let tree = Syntax.parse(grammar, doc)
        expect(snapshot(tree)).toEqual(snapshot(Syntax.parse(grammar, doc)))
        Array.from({ length: 12 }).forEach((_, index) => {
          const text = tree.input
          const start = Math.floor(random() * (text.length + 1))
          const end = Math.min(text.length, start + Math.floor(random() * 4) * Math.floor(random() * 2))
          const insert = Array.from(
            { length: Math.floor(random() * 3) },
            () => alphabet[Math.floor(random() * alphabet.length)]
          ).join("")
          // Alternate between explicit edits and edits found by comparing the inputs
          const next =
            index % 2 === 0
              ? Syntax.replace(tree, start, end, insert)
              : Syntax.reparse(tree, text.slice(0, start) + insert + text.slice(end))
          const fresh = Syntax.parse(grammar, next.input)
          expect(snapshot(next), Formatter.formatJson({ before: text, after: next.input })).toEqual(snapshot(fresh))
          // Parse the old text again from the edited tree, too
          // (every third edit)
          const again =
            index % 3 === 0
              ? { reparsed: snapshot(Syntax.reparse(next, text)), parsed: snapshot(Syntax.parse(grammar, text)) }
              : undefined
          expect(again?.reparsed).toEqual(again?.parsed)
          reused += next.reused
          tree = next
        })
      })
      return reused
    }

    it("agrees with fresh parses: JSON", () => {
      const random = rng(7)
      const docs = Array.from({ length: 60 }, () => randomJson(random))
      const reused = differential(
        Json.json,
        docs,
        ["[", "]", "{", "}", ",", ":", '"', "1", "a", " ", "\n", "t", "-", "e", "."],
        11
      )
      expect(reused).toBeGreaterThan(500)
    })

    const offset = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 << 16 }))

    it.prop(
      "agrees with fresh parses: generated JSON and edits",
      {
        doc: JsonDocument,
        start: offset,
        length: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
        insert: Schema.String.check(Schema.isMaxLength(3))
      },
      ({ doc, start: value, length, insert }) => {
        const text = jsonText(doc, '[]{},:"1a \nt-e.')
        const tree = Syntax.parse(Json.json, text)
        const start = value % (text.length + 1)
        const next = Syntax.replace(tree, start, Math.min(text.length, start + length), insert)
        assert.deepStrictEqual(snapshot(next), snapshot(Syntax.parse(Json.json, next.input)))
        assert.deepStrictEqual(snapshot(Syntax.reparse(next, text)), snapshot(tree))
      },
      { arbitrary: { runs: 150 } }
    )

    it("agrees with fresh parses: lookahead", () => {
      // Keywords need a boundary, comments end at a delimiter, and literals share prefixes
      const sp = Token.takeWhile(" ")
      const keyword = (key: string) =>
        Syntax.token(Parser.terminated(Token.literal(key), Parser.not(Ascii.alphanumeric1)), key)
      const ident = Syntax.node(
        Parser.preceded(Parser.not(Parser.alt(keyword("let"), keyword("fn"))), Ascii.alpha1),
        "ident"
      )
      const comment = Syntax.node(
        Parser.alt(
          Parser.delimited(Token.literal("/*"), Token.takeUntil("*/"), Token.literal("*/")),
          Parser.delimited(Token.literal("//"), Ascii.tillLineEnding, Ascii.lineEnding)
        ),
        "comment"
      )
      const value = Syntax.node(Parser.alt(Token.literal("function"), Token.literal("func"), Ascii.digit1), "value")
      const binding = Syntax.node(
        Parser.seq(keyword("let"), sp, ident, sp, Token.literal("="), sp, Parser.alt(value, ident), Token.literal(";")),
        "let"
      )
      const program = Parser.repeat(Parser.terminated(Parser.alt(binding, comment), Token.takeWhile(" \n")))
      const docs = [
        "let a = 1; /* x */ let b = function;",
        "// c\r\nlet fn = func;\nlet letter = b;",
        "let x = funct; /* a */ /* b */",
        "/**/let y = 12;"
      ]
      const alphabet = ["/", "*", "\r", "\n", "f", "u", "n", "c", "t", "i", "o", "l", "e", " ", "=", ";", "1", "x"]
      Array.from({ length: 25 }).forEach((_, seed) => differential(program, docs, alphabet, seed))
      // A quiet skipper: reused nodes replay the hints it leaves (none)
      const skip = Parser.quiet(Parser.repeat(Parser.alt(comment, Token.takeWhile(" \n", { min: 1 }))))
      const quiet = Parser.terminated(Parser.repeat(Parser.preceded(skip, binding)), skip)
      Array.from({ length: 10 }).forEach((_, seed) => differential(quiet, docs, alphabet, seed))
    })

    it("re-parses little of a large document", () => {
      const records = Array.from({ length: 300 }, (_, index) => ({
        id: index,
        name: `n${index}`,
        tags: ["a", "b"],
        ok: index % 2 === 0
      }))
      const text = Formatter.formatJson(records, { space: 2 })
      const tree = Syntax.parse(Json.json, text)
      const total = [...tree.root.descendants()].length
      const at = text.indexOf('"n150"')
      const edited = Syntax.replace(tree, at + 1, at + 5, "renamed")
      expect(edited.value).toEqual(
        Option.some(records.map((record) => (record.id === 150 ? { ...record, name: "renamed" } : record)))
      )
      // Every record but the edited one is reused whole, as one node
      expect(edited.reused).toBeGreaterThan(299)
      // The nodes built again: those not shared with the old tree
      const old = new WeakSet([...tree.root.descendants()].map((syntaxNode) => syntaxNode.green))

      const fresh = [...edited.root.descendants()].filter((syntaxNode) => !old.has(syntaxNode.green)).length
      expect(fresh).toBeLessThan(total / 100)
      expect(snapshot(edited)).toEqual(snapshot(Syntax.parse(Json.json, edited.input)))
    })

    it.each(layouts(10))("agrees with fresh parses: layout, $name", ({ grammar, inputs }) => {
      const reused = differential<unknown, unknown>(grammar, inputs, ["a", " ", "  ", "\n", "\t", ":"], 9)
      expect(reused).toBeGreaterThan(0)
    })

    it("parses a node again when the line fold around it moves", () => {
      const grammar = Lexer.lineFold(ws, (fold) =>
        Parser.separatedPair(
          name,
          fold,
          Syntax.node(Parser.zip(name, Parser.repeat(Parser.preceded(fold, name))), "names")
        )
      )
      const before = Syntax.parse(grammar, "a\n    b\n  c")
      expect(String(before)).toBe("(document (name) (names (name) (name)))")
      // "c" is no longer indented further than "a", although nothing from "b" on has changed
      const after = Syntax.replace(before, 0, 0, "  ")
      expect(snapshot(after)).toEqual(snapshot(Syntax.parse(grammar, after.input)))
      expect(String(after)).toBe("(document (name) (names (name)) (ERROR))")
    })

    it("agrees with fresh parses: arithmetic", () => {
      const num = Syntax.node(Ascii.decInt, "number")
      const atom: Parser.Parser<number, unknown> = Parser.alt(
        num,
        Syntax.node(
          Parser.delimited(
            Token.literal("("),
            Parser.suspend(() => sum),
            Token.literal(")")
          ),
          "group"
        )
      )
      const product = Syntax.node(
        Parser.separatedFoldl1(atom, Syntax.token(Token.oneOf("*/"), "op"), (length, op, right) =>
          op === "*" ? length * right : length / right
        ),
        "product"
      )
      const sum: Parser.Parser<number, unknown> = Syntax.node(
        Parser.separatedFoldl1(product, Syntax.token(Token.oneOf("+-"), "op"), (length, op, right) =>
          op === "+" ? length + right : length - right
        ),
        "sum"
      )
      const docs = ["1+2*3", "(1+2)*(3-4)/5", "((((1))))+2", "10*20*30-40", "1"]
      differential(sum, docs, ["1", "2", "+", "*", "(", ")", "-"], 3)
      // Pratt parsing (Expression.make) around nodes
      const pratt: Parser.Parser<number, unknown> = Expression.make({
        operand: Parser.alt(
          Syntax.node(Parser.delimited(Ascii.space0, Ascii.decInt, Ascii.space0), "number"),
          Syntax.node(
            Parser.delimited(
              Token.literal("("),
              Parser.suspend(() => pratt),
              Token.literal(")")
            ),
            "group"
          )
        ),
        operators: [
          Expression.prefix(Token.literal("-"), 3, (_, xValue) => -xValue),
          Expression.infixLeft(Token.literal("*"), 2, (length, _, right) => length * right),
          Expression.infixLeft(Token.literal("+"), 1, (length, _, right) => length + right)
        ]
      })
      differential(pratt, ["1 + 2 * 3", "(1)*-(2+3)", " 4 "], ["1", "+", " ", "(", ")", "*", "-"], 5)
    })
  })
})

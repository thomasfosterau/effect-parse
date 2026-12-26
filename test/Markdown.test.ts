import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as R from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Str from "effect/String"
import { describe, expect, it } from "@effect/vitest"
import { Markdown, Parser, ParserStream } from "../src/index.js"
import extensionExamples from "./fixtures/markdown/cmark-gfm-extensions.json" with { type: "json" }
import commonmarkExamples from "./fixtures/markdown/commonmark-0.31.2.json" with { type: "json" }
import gfmExamples from "./fixtures/markdown/gfm-0.29.json" with { type: "json" }
import { toHtml } from "./markdownHtml.js"
import { some, succeeded } from "./utils.js"

interface Example {
  readonly example: number
  readonly section: string
  readonly markdown: string
  readonly html: string
}

const gfm: Markdown.ParserOptions = { extensions: Markdown.gfm }

const parse = (input: string, options?: Markdown.ParserOptions): Markdown.Root =>
  succeeded(Markdown.parse(input, options))

const html = (input: string, options?: Markdown.ParserOptions): string => toHtml(parse(input, options))

/** Tests that each example, a section at a time, renders to its HTML. */
const conforms = (
  examples: ReadonlyArray<Example>,
  options: Markdown.ParserOptions,
  normalize: (html: string) => string = (s) => s
): void => {
  const sections = Arr.groupBy(examples, ({ section }) => section)
  it.each(Arr.dedupe(examples.map(({ section }) => section)))("%s", (section) => {
    const own = sections[section] ?? []
    const actual = own.map(({ example, markdown }) => ({ example, markdown, html: normalize(html(markdown, options)) }))
    expect(actual).toEqual(own.map(({ example, html, markdown }) => ({ example, markdown, html: normalize(html) })))
  })
}

const without = (examples: ReadonlyArray<Example>, skipped: ReadonlyArray<number>): ReadonlyArray<Example> =>
  examples.filter(({ example }) => !skipped.includes(example))

describe("CommonMark 0.31.2", () => {
  conforms(commonmarkExamples, {})
})

describe("CommonMark 0.31.2 with every extension", () => {
  // These show that a URL or an address without `<>` is not a link, which is what `autolinkLiterals` changes
  conforms(without(commonmarkExamples, [602, 606, 608, 611, 612]), gfm)
})

describe("GFM 0.29", () => {
  // 652 shows GitHub's filter for raw HTML, which is left to what renders the tree. The spec writes
  // checkboxes unlike cmark-gfm
  conforms(without(gfmExamples, [652]), gfm, (html) =>
    html
      .replaceAll('type="checkbox" checked="" disabled="" />', 'checked="" disabled="" type="checkbox">')
      .replaceAll('type="checkbox" disabled="" />', 'disabled="" type="checkbox">')
  )
})

describe("cmark-gfm's extension tests", () => {
  // 20 has no expected output, and 22 shows the filter for raw HTML
  conforms(without(extensionExamples, [20, 22]), gfm)
})

/** Every node of a tree, a level at a time: recursion would overflow on the deepest. */
const nodesOf = (root: Markdown.Root): ReadonlyArray<Markdown.Node> =>
  Arr.flatten(
    Arr.unfold<ReadonlyArray<Markdown.Node>, ReadonlyArray<Markdown.Node>>([root], (level) => {
      const next = level.flatMap((node): ReadonlyArray<Markdown.Node> => ("children" in node ? node.children : []))
      return Arr.isReadonlyArrayEmpty(level) ? Option.none() : Option.some([level, next])
    })
  )

const countOf = (root: Markdown.Root, type: string): number => nodesOf(root).filter((node) => node.type === type).length

describe("pathological input", () => {
  // Large enough that quadratic time takes far longer than the limit
  const n = 50_000
  const times = (text: string, count = n) => text.repeat(count)
  const cases: ReadonlyArray<readonly [string, string, Readonly<Record<string, number>>]> = [
    // From cmark's test/pathological_tests.py
    ["nested strong emphasis", `${times("*a **a ")}b${times(" a** a*")}`, { emphasis: n, strong: n }],
    ["emphasis closers with no openers", times("a_ "), { emphasis: 0 }],
    ["emphasis openers with no closers", times("_a "), { emphasis: 0 }],
    ["link closers with no openers", times("a]"), { text: 1 }],
    ["link openers with no closers", times("[a"), { text: 1 }],
    ["mismatched openers and closers", times("*a_ "), { emphasis: 0 }],
    ["openers before mismatched closers", `${times("*a ")}${times("_a*_ ")}`, { emphasis: n }],
    ["runs whose lengths are multiples of three", `a**b${times("c* ")}`, { emphasis: 0 }],
    ["link openers and emphasis closers", times("[ a_"), { text: 1 }],
    ["unfinished links", times("[ (]("), { link: 0 }],
    ["links after image openers", times("![[]()"), { link: n, image: 0 }],
    ["nested brackets", `${times("[")}a${times("]")}`, { text: 1 }],
    ["nested block quotes", `${times("> ")}a`, { blockquote: n }],
    ["backtick runs of every length", Arr.makeBy(1000, (i) => `e${"`".repeat(i)}`).join(""), { inlineCode: 0 }],
    ["unclosed destinations in angle brackets", times("[a](<b"), { link: 0 }],
    ["unclosed destinations", times("[a](b"), { link: 0 }],
    ["unclosed comments", `</${times("<!--")}`, { html: 0 }],
    ["blank lines in nested lists", `${times("- ")}x${times("\n")}`, { list: n }],
    ["blank lines in nested lists in a quote", `> ${times("- ")}x\n${times(">\n")}`, { list: n }],
    ["emphasis in nested block quotes", `${times(">")}${times("a*")}`, { blockquote: n, emphasis: n / 2 }],
    [
      "many references",
      `${Arr.makeBy(n, (i) => `[${i}]: u\n`).join("")}\n${times("[0] ")}`,
      { definition: n, link: n }
    ],
    // Others
    ["unclosed instructions", times("<?"), { html: 1 }],
    ["unclosed declarations in text", `a${times("<!A ")}`, { html: 0 }],
    ["unclosed CDATA in text", `a${times("<![CDATA[")}`, { html: 0 }],
    ["links after link openers", `${times("[")}${times("[a](b)")}`, { link: n }],
    ["nested images", `${times("![")}a${times("](b)")}`, { image: 1 }],
    ["thematic breaks that are lists", `${times("* ")}a`, { list: n }],
    ["setext underlines of definitions", times("[a]: b\n===\n"), { heading: n / 2 }],
    ["strikethrough of either length", times("~a ~~b "), { delete: 0 }],
    ["tables short of cells", `${times("a|")}\n${times("-|")}\n${times("a\n")}`, { table: 1, tableRow: n + 1 }],
    ["autolink literals with an invalid domain", times("_www.a_b"), { link: 0 }],
    ["autolink literals after an open bracket", times("[http://a"), {}],
    ["addresses with an invalid domain", times("a@"), { link: 0 }],
    ["parentheses after an autolink literal", `http://a${times(")")}`, { link: 1 }],
    ["maths openers with no closers", times("$a "), { inlineMath: 0 }],
    ["a maths opener before escapes", `$${times("\\$")}`, { inlineMath: 0 }],
    ["display maths openers with no closers", `a ${times("$$$ ")}$$${times(" $a")}`, { inlineMath: 0 }],
    ["unclosed maths blocks", times("> $$\n\n"), { math: n }],
    ["lines that go on after maths", times("$$a$$ b\n"), { paragraph: 1, inlineMath: n }],
    ["footnote references", `${times("[^a]")}\n\n[^a]: b`, { footnoteReference: n }]
  ]
  it.each(cases)("%s", (_, input, counts) => {
    const start = performance.now()
    const root = parse(input, { extensions: { ...Markdown.gfm, math: true }, maxDepth: Infinity })
    expect(performance.now() - start).toBeLessThan(5000)
    expect(R.map(counts, (_, type) => countOf(root, type))).toEqual(counts)
  })
})

describe("limits", () => {
  const limitOf = (input: string, options: Markdown.ParserOptions) => {
    const result = Markdown.parse(input, options)
    return Result.isFailure(result) ? { offset: result.failure.offset, cause: some(result.failure.cause) } : {}
  }

  it.each([
    ["> > a", 4, 4],
    ["- - a", 6, 4],
    ["*a **b***", 4, 5],
    ["a\n\n> *b*", 4, 6],
    ["![*a*](b)", 2, 0],
    ["|a|\n|-|", 4, 1],
    ["http://a.b", 3, 0]
  ])("%j needs a maxDepth of %d", (input, depth, offset) => {
    expect(Result.isSuccess(Markdown.parse(input, { ...gfm, maxDepth: depth }))).toBe(true)
    expect(limitOf(input, { ...gfm, maxDepth: depth - 1 })).toMatchObject({
      cause: { _tag: "LimitError", limit: "maxDepth", maximum: depth - 1 },
      offset
    })
  })

  it("bounds depth by default, so that the schema can encode what parses", () => {
    const deepest = `${">".repeat(Markdown.defaultMaxDepth - 2)}a`
    const root = parse(deepest)
    expect(countOf(root, "blockquote")).toBe(Markdown.defaultMaxDepth - 2)
    expect(Schema.decodeSync(Markdown.Root)(Schema.encodeSync(Markdown.Root)(root))).toEqual(root)
    expect(limitOf(`>${deepest}`, {})).toMatchObject({ cause: { limit: "maxDepth" } })
  })

  it("bounds the length", () => {
    expect(Result.isSuccess(Markdown.parse("abc", { maxLength: 3 }))).toBe(true)
    expect(limitOf("abcd", { maxLength: 3 })).toMatchObject({ cause: { limit: "maxLength", maximum: 3 } })
  })
})

/** The nodes of `input` with the source each came from. */
const sourcesOf = (input: string): ReadonlyArray<readonly [string, string]> =>
  nodesOf(parse(input, gfm)).map(({ span, type }) => [type, input.slice(span.start, span.end)])

describe("spans", () => {
  it("leave out the markers of the containers around a node, but not within it", () => {
    expect(sourcesOf("> *a\n> b* c  \n")).toEqual([
      ["root", "> *a\n> b* c  \n"],
      ["blockquote", "> *a\n> b* c"],
      ["paragraph", "*a\n> b* c"],
      ["emphasis", "*a\n> b*"],
      ["text", " c"],
      ["text", "a\n> b"]
    ])
  })

  it("count CRLF as two characters, tabs and surrogate pairs as they are", () => {
    expect(sourcesOf("-\t😀\r\n\t**a**\\\r\n\tb")).toEqual([
      ["root", "-\t😀\r\n\t**a**\\\r\n\tb"],
      ["list", "-\t😀\r\n\t**a**\\\r\n\tb"],
      ["listItem", "-\t😀\r\n\t**a**\\\r\n\tb"],
      ["paragraph", "😀\r\n\t**a**\\\r\n\tb"],
      ["text", "😀\r\n"],
      ["strong", "**a**"],
      ["break", "\\\r\n"],
      ["text", "b"],
      ["text", "a"]
    ])
  })

  it("cover the escapes and references that text stands for", () => {
    expect(sourcesOf("&amp;\\*a *b*")).toContainEqual(["text", "&amp;\\*a "])
    expect(sourcesOf("|a\\|*b*|\n|-|")).toEqual([
      ["root", "|a\\|*b*|\n|-|"],
      ["table", "|a\\|*b*|\n|-|"],
      ["tableRow", "|a\\|*b*|"],
      ["tableCell", "a\\|*b*"],
      ["text", "a\\|"],
      ["emphasis", "*b*"],
      ["text", "b"]
    ])
  })

  it("cover blocks from their first marker to their last", () => {
    const blocks = [
      "```js\na\n```",
      "a\n---",
      "## a ##",
      "* * *",
      "[a]:\n  <b>\n  'c'",
      "<div>\na\n</div>",
      "[^a]: b\n\n    c"
    ]
    const input = blocks.join("\n\n")
    expect(parse(input, gfm).children.map(({ span }) => input.slice(span.start, span.end))).toEqual(blocks)
    expect(sourcesOf("    a\n\n    b\n\n\nc")).toContainEqual(["code", "a\n\n    b"])
  })

  const fragments = [
    ...Array.from('*_`[]()!<>#|:~\\- \t\n"@^=1'),
    "$",
    "$$",
    ...Str.split("a,é,😀,> ,- ,2. ,**,~~,```,---,&amp;,<b>,<!--,-->,    ,[ ] ,](/u),|-|-|,|a\\|b|", ","),
    ...Str.split("[a]: /b,[a],[^a],[^a]: ,https://a.b,www.a.b,a@b.c,\r\n,\r,\n\n,\0", ",")
  ]
  const Document = Schema.Array(Schema.Literals(fragments)).check(Schema.isMaxLength(30))

  it.prop(
    "nest, in order, whatever the document",
    { parts: Document },
    ({ parts }) => {
      const input = parts.join("")
      Arr.forEach([{}, gfm, { extensions: { ...Markdown.gfm, math: true }, html: false }], (options) => {
        const root = parse(input, options)
        expect("html" in options && countOf(root, "html") > 0).toBe(false)
        expect(root.span).toEqual({ start: 0, end: input.length })
        Arr.forEach(nodesOf(root), (node) => {
          const children = "children" in node ? node.children : []
          const offsets = [node.span.start, ...children.flatMap(({ span }) => [span.start, span.end]), node.span.end]
          expect(offsets).toEqual(Arr.sort(offsets, Order.Number))
        })
        expect(Schema.decodeSync(Markdown.Root)(Schema.encodeSync(Markdown.Root)(root))).toEqual(root)
      })
    },
    { arbitrary: { runs: 500 } }
  )
})

describe("blocks", () => {
  it("records whether lists and items are spread", () => {
    const spreads = (input: string) =>
      nodesOf(parse(input)).flatMap((node) => (node.type === "list" || node.type === "listItem" ? [node.spread] : []))
    expect(spreads("- a\n- b")).toEqual([false, false, false])
    expect(spreads("- a\n\n- b")).toEqual([true, false, false])
    expect(spreads("- a\n\n  b\n- c")).toEqual([false, true, false])
    // The blank lines of a quote or a code block in an item don't count
    expect(spreads("- > a\n  >\n- b")).toEqual([false, false, false])
    expect(spreads("- ```\n  a\n\n- b")).toEqual([false, false, false])
  })

  it("keeps white space past an item's indentation in a blank line of code", () => {
    const [list] = parse("- ```\n    a\n     \n  ```").children
    expect(list).toMatchObject({ children: [{ children: [{ type: "code", value: "  a\n   " }] }] })
  })

  it("splits an info string, once unescaped", () => {
    expect(parse('``` a\\*b  title="x y" \n```').children).toMatchObject([
      { type: "code", lang: Option.some("a*b"), meta: Option.some('title="x y"'), value: "" }
    ])
    expect(parse("```&#x20;js\n```").children).toMatchObject([{ lang: Option.some("js"), meta: Option.none() }])
  })

  it("starts a list right after a definition, as one doesn't interrupt a paragraph there", () => {
    expect(parse("[a]: b\n-\n").children.map(({ type }) => type)).toEqual(["definition", "list"])
  })

  it("makes a task only of an item's first paragraph", () => {
    const checked = (input: string) =>
      nodesOf(parse(input, gfm)).flatMap((node) => (node.type === "listItem" ? [Option.getOrNull(node.checked)] : []))
    expect(checked("- [ ] a\n- [X] b\n- [x]\n- [x]c\n- a\n\n  [x] b\n- # a\n  [x] b")).toEqual([
      false,
      true,
      null,
      null,
      null,
      null
    ])
    expect(html("- [x] a")).toBe("<ul>\n<li>[x] a</li>\n</ul>\n")
  })

  it("drops a byte order mark", () => {
    expect(parse("\uFEFF# a").children).toMatchObject([{ type: "heading", span: { start: 1, end: 4 } }])
  })

  it("replaces NUL without moving anything", () => {
    expect(parse("a\0*b*").children).toMatchObject([
      { children: [{ value: "a\uFFFD", span: { start: 0, end: 2 } }, { type: "emphasis" }] }
    ])
  })
})

describe("links", () => {
  it("resolves references, whatever the case of the label", () => {
    // Case folding, not lower case: ẞ and SS are the same, I and ı are not
    expect(html("[ẞ] [ı]\n\n[SS]: /s\n[I]: /i")).toBe('<p><a href="/s">ẞ</a> [ı]</p>\n')
  })

  it("keeps the first definition of a label for links, and all of them as nodes", () => {
    const root = parse("[a]\n\n[a]: /1 'one'\n[A]: /2")
    expect(root.children).toMatchObject([
      { children: [{ type: "link", url: "/1", title: Option.some("one") }] },
      { type: "definition", identifier: "a", label: "a", url: "/1" },
      { type: "definition", identifier: "a", label: "A", url: "/2", title: Option.none() }
    ])
  })

  it("decodes character references in an autolink", () => {
    expect(html("<http://&gt;>")).toBe('<p><a href="http://%3E">http://&gt;</a></p>\n')
  })

  it("leaves dangerous URLs for the renderer", () => {
    expect(parse("[a](javascript:b)").children).toMatchObject([{ children: [{ url: "javascript:b" }] }])
  })
})

describe("autolink literals", () => {
  const linksIn = (input: string) =>
    nodesOf(parse(input, gfm)).flatMap((node) => (node.type === "link" ? [node.url] : []))

  it("keep what would be syntax, unless they are in a link's text", () => {
    expect(linksIn("https://a.b/_c_/*d*")).toEqual(["https://a.b/_c_/*d"])
    expect(html("[https://a.b/_c_](/u)", gfm)).toBe('<p><a href="/u">https://a.b/<em>c</em></a></p>\n')
  })

  it("are found after a code span or link that held one", () => {
    expect(linksIn("`www.a.b`www.c.d www.e.f [www.g.h](/u)(www.i.j)")).toEqual([
      "http://www.e.f",
      "/u",
      "http://www.i.j"
    ])
  })

  it("are found after a bracket that opens nothing", () => {
    expect(linksIn("[ https://a.b c@d.e")).toEqual(["https://a.b", "mailto:c@d.e"])
  })

  it("have the span of their source, escapes included", () => {
    const input = "\\* a@b.c &amp; www.d.e [x"
    const spans = nodesOf(parse(input, gfm)).flatMap((node) => (node.type === "link" ? [node.span] : []))
    expect(spans.map(({ end, start }) => input.slice(start, end))).toEqual(["a@b.c", "www.d.e"])
  })
})

describe("footnotes", () => {
  it("are referred to only where they are defined, and are text elsewhere", () => {
    expect(parse("Wow![^A b][^A][^_c_]\n\n[^a]: b", gfm).children).toMatchObject([
      {
        children: [
          { type: "text", value: "Wow![^A b]" },
          { type: "footnoteReference", identifier: "a", label: "A" },
          { type: "text", value: "[^_c_]" }
        ]
      },
      { type: "footnoteDefinition", identifier: "a", label: "a", children: [{ type: "paragraph" }] }
    ])
    expect(html("a![^b]\n\n[^b]: c", gfm)).toContain("<p>a!<sup")
  })
})

describe("maths", () => {
  const math: Markdown.ParserOptions = { extensions: { math: true } }
  const mathIn = (input: string) =>
    nodesOf(parse(input, math)).flatMap((node) =>
      node.type === "math" || node.type === "inlineMath"
        ? [[node.type, node.value, input.slice(node.span.start, node.span.end)]]
        : []
    )

  it("is text unless it is asked for", () => {
    expect(html("$x$\n\n$$\ny\n$$", gfm)).toBe("<p>$x$</p>\n<p>$$\ny\n$$</p>\n")
  })

  it.each([
    ["It costs $5 and $10, or $x$.", "<p>It costs $5 and $10, or <math>x</math>.</p>\n"],
    ["$ a$ $a $ $a$1 $a", "<p>$ a$ $a $ $a$1 $a</p>\n"],
    ["$\\text{a \\$ b}$ \\$a$ $\\\\$", "<p><math>\\text{a \\$ b}</math> $a$ <math>\\\\</math></p>\n"],
    ["$a_1*b$ *$c*d$*", "<p><math>a_1*b</math> <em><math>c*d</math></em></p>\n"],
    ["a $$ b $$ c $$ $$", "<p>a <math>b</math> c $$ $$</p>\n"],
    ["a $$$b$$$ c", "<p>a $$$b$$$ c</p>\n"],
    ["`$a`$b$", "<p><code>$a</code><math>b</math></p>\n"],
    ["![a $b$](c)", '<p><img src="c" alt="a b" /></p>\n']
  ])("in text: %j", (input, output) => {
    expect(html(input, math)).toBe(output)
  })

  it("is a block where `$$` starts a line and ends one", () => {
    expect(mathIn("$$x$$")).toEqual([["math", "x", "$$x$$"]])
    expect(mathIn("a\n  $$ x\n    y\n\n  z $$  \nb")).toEqual([["math", "x\n  y\n\nz", "$$ x\n    y\n\n  z $$"]])
    expect(mathIn("$$\na \\$$\nb\n$$")).toEqual([["math", "a \\$$\nb", "$$\na \\$$\nb\n$$"]])
    expect(mathIn("$$a$$ is b")).toEqual([["inlineMath", "a", "$$a$$"]])
    expect(mathIn("    $$a$$")).toEqual([])
  })

  it("ends with its container if nothing closes it", () => {
    expect(html("> $$\n> a\n\nb", math)).toBe('<blockquote>\n<math display="block">a</math>\n</blockquote>\n<p>b</p>\n')
  })
})

describe("without raw HTML", () => {
  it("reads tags and comments as text, and autolinks as links", () => {
    expect(html("<div>\n*a* <b>c</b>\n</div>\n\n<!-- d -->\n\n<http://e.f>", { html: false })).toBe(
      "<p>&lt;div&gt;\n<em>a</em> &lt;b&gt;c&lt;/b&gt;\n&lt;/div&gt;</p>\n<p>&lt;!-- d --&gt;</p>\n" +
        '<p><a href="http://e.f">http://e.f</a></p>\n'
    )
  })
})

describe("as a parser", () => {
  it("parses from an offset", () => {
    const root = succeeded(Parser.parse(Markdown.parser(), "skipped\n# a", { offset: 8 }))
    expect(root).toMatchObject({
      children: [{ type: "heading", span: { start: 8, end: 11 } }],
      span: { start: 8, end: 11 }
    })
  })

  it.effect("waits for the end of a stream", () =>
    Effect.gen(function* () {
      const chunks = Stream.make("[a]\n", "\n[a]", ": /b")
      const root = yield* ParserStream.parseAll(chunks, Markdown.parser())
      expect(root).toEqual(parse("[a]\n\n[a]: /b"))
    })
  )

  it("encodes to plain JSON, with null for what is absent", () => {
    expect(Schema.encodeSync(Markdown.Root)(parse("[a](b)"))).toEqual({
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            {
              type: "link",
              url: "b",
              title: null,
              children: [{ type: "text", value: "a", span: { start: 1, end: 2 } }],
              span: { start: 0, end: 6 }
            }
          ],
          span: { start: 0, end: 6 }
        }
      ],
      span: { start: 0, end: 6 }
    })
  })
})

import * as Arbitrary from "effect/Arbitrary"
import * as Context from "effect/Context"
import * as Schema from "effect/Schema"
import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { expect, it } from "@effect/vitest"
import {
  Ascii,
  BinaryCodec as C,
  Compiler,
  Encoding,
  Grammar,
  Input,
  Lexer,
  Markdown,
  Parser,
  ParseError,
  ParserSchema,
  ParserStream,
  Syntax,
  Text,
  Token
} from "../src/index.js"
import { succeeded } from "./utils.js"

it("guide examples behave as documented: grammars", () => {
  type List = ReadonlyArray<number | List>
  const list: Parser.Parser<List, string> = Parser.rule("list", () =>
    Parser.delimited(Token.literal("["), Parser.separated(item, Token.literal(",")), Token.literal("]"))
  )
  const item = Parser.alt(list, Ascii.decUint).pipe(Parser.named("item"))
  expect(Grammar.toEbnf(list)).toBe(
    ['list    ::= "[" (item ("," item)*)? "]"', "item    ::= list | decUint", "decUint ::= [0-9]+"].join("\n")
  )

  const operator = Parser.alt(Token.literal("="), Token.literal("==")).pipe(Parser.named("operator"))
  expect(Grammar.lint(operator)).toEqual([{ _tag: "ShadowedAlternative", rule: "operator", index: 1, by: 0 }])
})

it.effect("guide examples behave as documented", () =>
  Effect.gen(function* () {
    const point = Parser.gen(function* () {
      yield* Token.literal("(")
      const x = yield* Ascii.decInt
      yield* Token.literal(",")
      const y = yield* Ascii.decInt
      yield* Token.literal(")")
      return { x, y }
    })
    expect(Parser.parse(point, "(1,-2)")).toEqual(Result.succeed({ x: 1, y: -2 }))
    const r = Parser.parse(point, "(1;-2)")
    expect(Result.isFailure(r) && r.failure.message).toBe(
      ["Parse error at line 1, column 3:", "1 | (1;-2)", "  |   ^", 'expected digit or ",", found ";"'].join("\n")
    )

    const block = Parser.delimited(
      Token.literal("{\n  "),
      Parser.separatedPair(Ascii.alpha1, Token.literal(": "), Ascii.digit1).pipe(Parser.context("pair")),
      Token.literal("\n}")
    ).pipe(Parser.context("block"))
    const source = "{\n  width: wide\n}"
    const invalid = Parser.parse(block, source)
    expect(
      Result.isFailure(invalid) &&
        ParseError.renderReports(source, [
          ParseError.report(invalid.failure, { secondary: "context", notes: ["sizes are in pixels"] })
        ])
    ).toBe(
      [
        "Parse error at line 2, column 10:",
        "1 | {",
        "  | - while parsing block",
        "2 |   width: wide",
        '  |          ^ expected digit, found "w"',
        "  |   - while parsing pair",
        "  = note: sizes are in pixels"
      ].join("\n")
    )

    expect(Parser.parsePartial(Ascii.digit1, "123")).toEqual(
      Result.succeed({ _tag: "Incomplete", needed: Option.some(1) })
    )

    const lexeme = Compiler.jit(Parser.preceded(Ascii.multispace0, Ascii.alpha1))
    expect(Parser.parsePartial(lexeme, "let x = 1", { offset: 3 })).toEqual(
      Result.succeed({ _tag: "Done", value: "x", offset: 5 })
    )
    expect(Parser.parsePeek(lexeme, "let x = 1", { offset: 0 })).toEqual(Result.succeed([" x = 1", "let"]))

    const pair = Parser.separatedPair(
      Parser.trace(Ascii.alpha1, "key"),
      Token.literal("="),
      Parser.trace(Ascii.digit1, "value")
    )
    const collector = Parser.collectingTracer()
    Parser.parse(pair, "x=1", { trace: collector.tracer })
    expect(collector.events.length).toBe(4)
    const traceLines: Array<string> = []
    yield* collector.log.pipe(
      Effect.provide(Logger.layer([Logger.make(({ message }) => traceLines.push([message].flat().join(" ")))])),
      Effect.provideService(References.MinimumLogLevel, "Debug")
    )
    expect(traceLines).toEqual(['> key @0 | "x=1"∅', "< key | +1", '> value @2 | "1"∅', "< value | +1"])

    class Radix extends Context.Service<Radix, number>()("Radix") {}
    const number = Parser.service(Radix).pipe(
      Parser.flatMap((radix) => Ascii.alphanumeric1.pipe(Parser.map((s) => parseInt(s, radix))))
    )
    expect(Parser.parseSync(Parser.provideService(number, Radix, 16), "ff")).toBe(255)
    expect(yield* Parser.parseEffect(number, "777").pipe(Effect.provideService(Radix, 8))).toBe(511)

    const SchemaPoint = Schema.Struct({ x: Schema.Int, y: Schema.Int }).pipe(
      ParserSchema.annotate({ prefix: "(", separator: ",", suffix: ")", whitespace: true })
    )
    const Config = Schema.Struct({
      name: Schema.String,
      origin: SchemaPoint,
      color: Schema.optionalKey(
        Schema.Int.pipe(ParserSchema.annotate({ parser: Ascii.hexUint, print: (n) => n.toString(16), prefix: "#" }))
      )
    }).pipe(ParserSchema.annotate({ separator: ";", keySeparator: "=" }))
    const config = ParserSchema.toParser(Config)
    expect(Parser.parse(config, "origin=( 1, -2 );name=main;color=#ff")).toEqual(
      Result.succeed({ name: "main", origin: { x: 1, y: -2 }, color: 255 })
    )
    const badConfig = Parser.parse(config, "name=main;origin=(1,x)")
    expect(Result.isFailure(badConfig) && badConfig.failure.message).toBe(
      [
        "Parse error at line 1, column 21:",
        "1 | name=main;origin=(1,x)",
        "  |                     ^",
        'expected one of "+-" or digit, found "x"'
      ].join("\n")
    )
    expect(ParserSchema.toPrinter(Config)({ name: "main", origin: { x: 1, y: -2 }, color: 255 })).toEqual(
      Result.succeed("name=main;origin=(1,-2);color=#ff")
    )

    const Version = ParserSchema.make(
      Parser.struct({ major: Ascii.decUint, minor: Parser.preceded(Token.literal("."), Ascii.decUint) }),
      { encode: ({ major, minor }) => `${major}.${minor}` }
    )
    const standard = Schema.toStandardSchemaV1(Version)
    expect(standard["~standard"].validate("1.2")).toEqual({
      value: { major: 1, minor: 2 }
    })
    expect(standard["~standard"].validate("1;2")).toEqual({
      issues: [
        {
          path: [],
          message: ["Parse error at line 1, column 2:", "1 | 1;2", "  |  ^", 'expected digit or ".", found ";"'].join(
            "\n"
          )
        }
      ]
    })
    expect(standard["~standard"].validate(12)).toEqual({
      issues: [{ path: [], message: "Expected string" }]
    })
    expect(Schema.toJsonSchemaDocument(Version).schema).toEqual({ type: "string" })
    expect(
      Schema.toJsonSchemaDocument(Schema.String.check(Schema.isPattern(/^\d+\.\d+$/)).pipe(Schema.decodeTo(Version)))
        .schema
    ).toEqual({ type: "string" })
    expect(Schema.toJsonSchemaDocument(Schema.toType(Version)).schema).toEqual({})
    const PointText = ParserSchema.fromSchema(SchemaPoint)
    expect(Schema.toJsonSchemaDocument(Schema.toType(PointText)).schema).toMatchObject({
      type: "object",
      properties: { x: { type: "integer" }, y: { type: "integer" } },
      required: ["x", "y"]
    })
    const points = yield* Arbitrary.sampleEffect(Arbitrary.schema(PointText))
    points.forEach((point) => expect(Schema.decodeSync(PointText)(Schema.encodeSync(PointText)(point))).toEqual(point))
    expect(() => Arbitrary.schema(Version)).toThrow("Unable to derive an arbitrary for an unsupported Declaration")

    const Typed = ParserSchema.make(
      Parser.struct({ major: Ascii.decUint, minor: Parser.preceded(Token.literal("."), Ascii.decUint) }),
      {
        encode: ({ major, minor }) => `${major}.${minor}`,
        type: Schema.Struct({ major: Schema.Int, minor: Schema.Int })
      }
    )
    expect(Schema.is(Typed)({ major: 1, minor: 2 })).toBe(true)
    expect(Schema.is(Typed)(42)).toBe(false)

    class OutOfRange extends Schema.TaggedError<OutOfRange, { readonly brand: unique symbol }>()("OutOfRange", {
      value: Schema.Finite
    }) {}
    const port: Parser.Parser<number, string | OutOfRange> = Ascii.decUint.pipe(
      Parser.filterOrFail(
        (n) => n < 65536,
        (value) => new OutOfRange({ value })
      )
    )
    const e = Parser.parse(port, "70000")
    expect(Result.isFailure(e) && Option.getOrUndefined(e.failure.cause)).toBeInstanceOf(OutOfRange)

    const line = Parser.terminated(Ascii.decInt, Token.literal("\n"))
    expect(yield* Stream.make("1\n2", "3\n", "4\n").pipe(ParserStream.parseMany(line), Stream.runCollect)).toEqual([
      1, 23, 4
    ])

    type Tree = ReadonlyArray<Tree>
    const tree: Parser.Parser<Tree> = Parser.delimited(
      Token.literal("["),
      Parser.separated(
        Parser.suspend(() => tree),
        Token.literal(",")
      ),
      Token.literal("]")
    )
    expect(Parser.parseSync(tree, "[[],[[]]]")).toEqual([[], [[]]])
    type Access = string | { readonly object: Access; readonly key: Access }
    const access: Parser.Parser<Access> = Parser.rule("access", () =>
      Parser.alt(
        Parser.separatedPair(access, Token.literal("."), Ascii.alpha1).pipe(
          Parser.map(([object, key]) => ({ object, key }))
        ),
        Parser.seq(access, Parser.delimited(Token.literal("["), access, Token.literal("]"))).pipe(
          Parser.map(([object, key]) => ({ object, key }))
        ),
        Ascii.alpha1
      )
    )
    expect(Parser.parseSync(access, "a.b[c]")).toEqual({ object: { object: "a", key: "b" }, key: "c" })
    const upper = Parser.make<string>((state) => {
      const c = state.input.charCodeAt(state.pos)
      if (c >= 65 && c <= 90) {
        state.pos++
        return String.fromCharCode(c)
      }
      return state.atEnd()
        ? state.eoi("Token", ["uppercase letter"], 1)
        : state.backtrack("Token", ["uppercase letter"])
    })
    expect(Parser.parseSync(Parser.repeat(upper), "AB")).toEqual(["A", "B"])
    const twice = <A>(p: Parser.Parser<A>) =>
      Parser.combinator([p], ([step]) => (state) => {
        const a = step(state)
        if (a === Input.Fail) return Input.Fail
        const b = step(state)
        return b === Input.Fail ? Input.Fail : ([a, b] as const)
      })
    expect(Parser.parseSync(twice(Token.oneOf("ab")), "ba")).toEqual(["b", "a"])
    expect(Parser.parseSync(Compiler.jit(twice(Token.oneOf("ab"))), "ba")).toEqual(["b", "a"])
  })
)

it("guide Unicode examples behave as documented", () => {
  const assignment = <I extends string | Uint8Array>(T: Text.TextParsers<I>) =>
    Parser.separatedPair(T.identifier, Parser.delimited(T.space0, T.literal("≔"), T.space0), T.decInt)
  const text = "größe ≔ 42"
  expect(Parser.parse(assignment(Text.string), text)).toEqual(Result.succeed(["größe", 42]))
  expect(Parser.parse(assignment(Text.utf8), new TextEncoder().encode(text))).toEqual(Result.succeed(["größe", 42]))
  expect(Parser.parse(assignment(Text.utf16le), Encoding.utf16le.encode(text))).toEqual(Result.succeed(["größe", 42]))

  const r = Parser.parse(Text.utf8.alpha1, new Uint8Array([0x61, 0x62, 0xff, 0x63]))
  expect(Result.isFailure(r) && r.failure.message).toBe(
    [
      "Parse error at line 1, column 3 (byte 2):",
      "1 | ab\ufffdc",
      "  |   ^",
      "expected letter or end of input, found invalid UTF-8 0xff"
    ].join("\n")
  )
})

it("Text and Encoding doc examples behave as documented", () => {
  const greeting = <I extends string | Uint8Array>(T: Text.TextParsers<I>) =>
    Parser.preceded(T.literal("¡hola "), T.identifier)
  expect(Parser.parse(greeting(Text.string), "¡hola mundo")).toEqual(Result.succeed("mundo"))
  expect(Parser.parse(greeting(Text.utf8), new TextEncoder().encode("¡hola Zoë"))).toEqual(Result.succeed("Zoë"))

  const bytes = new TextEncoder().encode("naïve café")
  expect(Parser.parse(Parser.separatedPair(Text.utf8.alpha1, Text.utf8.space1, Text.utf8.alpha1), bytes)).toEqual(
    Result.succeed(["naïve", "café"])
  )

  const T = Text.make(Encoding.latin1)
  expect(Parser.parse(T.alpha1, new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toEqual(Result.succeed("café"))

  const greek = Text.string.takeWhile(Text.property("Script=Greek"), { min: 1 })
  expect(Parser.parse(greek, "λόγος")).toEqual(Result.succeed("λόγος"))

  expect(Encoding.sniff(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toEqual(Option.some(Encoding.utf16le))
  expect(Text.utf8.encoding).toBe(Encoding.utf8)

  const isNameStart = Token.codePoints("name start", (c) => c === 0x5f || (c >= 0x61 && c <= 0x7a) || c >= 0xc0, [
    [0x5f, 0x5f],
    [0x61, 0x7a],
    [0xc0, 0x10ffff]
  ])
  expect(Parser.parse(Compiler.jit(Token.takeWhile(isNameStart)), "_aé😀")).toEqual(Result.succeed("_aé😀"))
})

it("guide: reusing a state for one run per token", () => {
  const buffer = "12 abc 34"
  const lexeme = Parser.terminated(Parser.alt(Ascii.digit1, Ascii.alpha1), Token.literal(" "))
  const state = new Input.State(buffer)
  const token = (offset: number) => {
    const value = lexeme.step(state.reset(offset, { partial: true }))
    if (value !== Input.Fail) return { value, end: state.pos }
    if (state.mode === "Incomplete") return undefined // wait for more input
    throw ParseError.fromFailure(state.input, state.reportedFailure(), state.mode, state.encoding)
  }
  expect(token(0)).toEqual({ value: "12", end: 3 })
  expect(token(3)).toEqual({ value: "abc", end: 7 })
  expect(token(7)).toBeUndefined()
  expect(() => token(2)).toThrow("expected digit or letter")
  expect(token(0)).toEqual({ value: "12", end: 3 })
})

it("guide hoisted generator example behaves like the inline one", () => {
  const inline = Parser.gen(function* () {
    const name = yield* Token.takeWhile(Ascii.isAlphanumeric, { min: 1 })
    yield* Token.literal(": ")
    const value = yield* Ascii.tillLineEnding
    yield* Ascii.lineEnding
    return { name, value }
  })

  const colon = Token.literal(": ")
  const name = Token.takeWhile(Ascii.isAlphanumeric, { min: 1 })
  const header = Parser.gen(function* () {
    const n = yield* name
    yield* colon
    const value = yield* Ascii.tillLineEnding
    yield* Ascii.lineEnding
    return { name: n, value }
  })

  expect(Parser.parse(header, "Host: example.com\r\n")).toEqual(Result.succeed({ name: "Host", value: "example.com" }))
  ;["Host: example.com\n", "Host example.com\n", ": x\n"].forEach((input) => {
    expect(Parser.parse(header, input)).toEqual(Parser.parse(inline, input))
  })
})

it.effect("Syntax examples behave as documented", () =>
  Effect.gen(function* () {
    const name = Syntax.node(Ascii.alpha1, "name")
    const number = Syntax.node(Ascii.decInt, "number")
    const pair = Syntax.node(
      Parser.separatedPair(Syntax.field(name, "key"), Syntax.token(Token.literal("=")), Syntax.field(number, "value")),
      "pair"
    )
    const config = Parser.separated(pair, Token.literal("\n"))

    const tree = Syntax.parse(config, "width=80\nheight=24")
    expect(String(tree.root)).toBe("(document (pair key: (name) value: (number)) (pair key: (name) value: (number)))")
    const node = tree.descendantAt(16)
    expect([node.kind, node.text, node.value]).toEqual(["number", "24", 24])
    expect(
      node.parent.pipe(
        Option.flatMap((pair) => pair.childByField("key")),
        Option.map((key) => key.text)
      )
    ).toEqual(Option.some("height"))
    expect(tree.lineColumn(node.start)).toEqual({ line: 2, column: 8 })
    expect(tree.value).toEqual(
      Option.some([
        ["width", 80],
        ["height", 24]
      ])
    )

    const query = yield* Effect.fromResult(
      Syntax.query(`
        (pair key: (name) @key value: (number) @value)
        ((name) @builtin (#any-of? @builtin "width" "height"))
      `)
    )
    expect(
      Array.from(Syntax.matches(query, tree), (m) => [m.pattern, m.captures.map((c) => [c.name, c.node.text])])
    ).toEqual([
      [
        0,
        [
          ["key", "width"],
          ["value", "80"]
        ]
      ],
      [1, [["builtin", "width"]]],
      [
        0,
        [
          ["key", "height"],
          ["value", "24"]
        ]
      ],
      [1, [["builtin", "height"]]]
    ])
    expect(Syntax.captures(query, tree).map((c) => c.name)).toEqual([
      "key",
      "builtin",
      "value",
      "key",
      "builtin",
      "value"
    ])

    const edited = Syntax.replace(tree, 6, 8, "100")
    expect(edited.value).toEqual(
      Option.some([
        ["width", 100],
        ["height", 24]
      ])
    )
    expect(edited.reused).toBe(2)

    // The module's own example
    const ws = Ascii.multispace0
    const n = Syntax.node(Ascii.decInt, "number")
    const list = Syntax.node(
      Parser.delimited(
        Token.literal("["),
        Parser.separated(Parser.delimited(ws, n, ws), Token.literal(",")),
        Token.literal("]")
      ),
      "list"
    )
    const t = Syntax.parse(list, "[1, 2, 3]")
    expect(String(t.root)).toBe("(list (number) (number) (number))")
    expect(t.root.descendantAt(4).text).toBe("2")
    const e = Syntax.replace(t, 4, 5, "20")
    expect(Option.map(e.root.namedChild(1), (node) => node.value)).toEqual(Option.some(20))
    expect(e.reused).toBe(2)
    expect(Syntax.reparse(Syntax.parse(n, "12"), "123", [{ start: 2, oldEnd: 2, newEnd: 3 }]).root.value).toBe(123)
    const comma = Syntax.token(Token.literal(","))
    expect(Option.map(Syntax.parse(comma, ",").root.child(0), (node) => node.kind)).toEqual(Option.some(","))
    // "Untrusted streams": a stream over `maxBufferSize` fails with its own tagged error
    const unterminated = Parser.terminated(Token.takeTill("\n"), Token.literal("\n"))
    const tooLarge = Stream.make("no newline, ", "ever").pipe(
      ParserStream.parseMany(unterminated, { maxBufferSize: 8 }),
      Stream.runCollect,
      Effect.catchTag("BufferLimitError", (e) => Effect.fail(`payload too large: ${e.size} > ${e.limit} bytes`)),
      Effect.flip
    )
    expect(yield* tooLarge).toBe("payload too large: 12 > 8 bytes")
    expect(ParserStream.defaultMaxBufferSize).toBe(64 * 1024 * 1024)
  })
)

it("BinaryCodec examples behave as documented", () => {
  const Header = C.struct({
    magic: C.literal(new Uint8Array([0xca, 0xfe])),
    flags: C.bits({ version: 4, compressed: "bool", priority: 3 }),
    name: C.lengthPrefixed(C.beU16, C.utf8),
    offsets: C.array(C.u8, C.leU32)
  })
  const header = {
    magic: new Uint8Array([0xca, 0xfe]),
    flags: { version: 1, compressed: true, priority: 2 },
    name: "hi",
    offsets: [7]
  }
  const bytes = new Uint8Array([0xca, 0xfe, 0x1a, 0, 2, 0x68, 0x69, 1, 7, 0, 0, 0])
  expect(C.encode(Header, header)).toEqual(Result.succeed(bytes))
  expect(Parser.parse(C.decoder(Header), bytes)).toEqual(Result.succeed(header))
  const wrong = C.encode(Header, { ...header, offsets: [7, -1] })
  expect(Result.isFailure(wrong) && wrong.failure.message).toBe(
    "offsets[1]: expected an integer from 0 to 4294967295, got -1"
  )
  expect(C.size(Header, header)).toBe(12)
  const buffer = new Uint8Array(1024)
  expect(C.encodeInto(Header, header, buffer, { offset: 4 })).toEqual(Result.succeed(12))
  expect(buffer.subarray(4, 16)).toEqual(bytes)
  expect(Schema.encodeSync(C.toSchema(Header))(header)).toEqual(bytes)

  const messageLength = C.beU64.pipe(
    C.transform({ decode: (n) => Number(n) - 8, encode: (n: number) => BigInt(n + 8) })
  )
  expect(C.encode(C.lengthPrefixed(messageLength, C.utf8), "hi")).toEqual(
    Result.succeed(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 10, 0x68, 0x69]))
  )
})

interface Item {
  readonly text: string
  readonly items: ReadonlyArray<Item>
}

it("guide: tokens, comments and layout", () => {
  const sc = Lexer.space({
    whitespace: Ascii.multispace1,
    lineComment: Lexer.lineComment("//"),
    blockComment: Lexer.blockComment("/*", "*/", { nested: true })
  })
  const symbol = Lexer.symbol(sc)
  const integer = Lexer.lexeme(sc)(Lexer.signed(sc, Ascii.decUint))
  const list = Parser.delimited(symbol("["), Parser.separated(integer, symbol(",")), symbol("]"))
  expect(Parser.parse(Parser.preceded(sc, list), "[1, - 2 /* two */] // done")).toEqual(Result.succeed([1, -2]))

  const newlines = Lexer.space({ whitespace: Ascii.multispace1, lineComment: Lexer.lineComment("#") })
  const spaces = Lexer.space({ whitespace: Ascii.space1, lineComment: Lexer.lineComment("#") })
  const item: Parser.Parser<Item, Lexer.IncorrectIndent> = Lexer.indentBlock(
    newlines,
    Lexer.lexeme(spaces)(Ascii.alpha1),
    Parser.suspend(() => item)
  ).pipe(Parser.map(([text, items]) => ({ text, items })))
  expect(Parser.parse(item, "fruit # some\n  apple\n    red\n  pear\n")).toEqual(
    Result.succeed({
      text: "fruit",
      items: [
        { text: "apple", items: [{ text: "red", items: [] }] },
        { text: "pear", items: [] }
      ]
    })
  )
  const error = Parser.parse(item, "fruit\n    apple\n  pear\n")
  expect(Result.isFailure(error) && error.failure.message).toContain(
    "incorrect indentation: column 3 should be equal to 5"
  )
})

it("guide: Markdown", () => {
  const root = succeeded(Markdown.parse("- [x] ~~old~~ *new*", { extensions: Markdown.gfm }))
  expect(root.children).toMatchObject([
    {
      type: "list",
      children: [
        {
          checked: Option.some(true),
          children: [{ children: [{ type: "delete" }, { type: "text", value: " " }, { type: "emphasis" }] }]
        }
      ]
    }
  ])
  const json = Schema.encodeSync(Markdown.Root)(root)
  expect(Schema.decodeSync(Markdown.Root)(json)).toEqual(root)

  expect(
    succeeded(Markdown.parse("It costs $5, or $x^2$.", { extensions: { ...Markdown.gfm, math: true } })).children
  ).toMatchObject([
    { children: [{ value: "It costs $5, or " }, { type: "inlineMath", value: "x^2" }, { type: "text", value: "." }] }
  ])

  const tooLong = Markdown.parse("abc", { maxLength: 2 })
  expect(Result.isFailure(tooLong) && tooLong.failure.cause).toEqual(
    Option.some(new Markdown.LimitError({ limit: "maxLength", maximum: 2 }))
  )
})

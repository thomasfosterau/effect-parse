import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "vite-plus/test"
import { Ascii, Parser, ParseError, ParserSchema, ParserStream, Text, Token } from "../src/index.js"
import { expectFailure } from "./utils.js"

const Json = Schema.fromJsonString(ParseError.ParseError)

class Boom extends Schema.TaggedError<Boom, { readonly Boom: unique symbol }>()("Boom", { reason: Schema.String }) {
  override get message(): string {
    return this.reason
  }
}

// The examples of the guide's "Errors across boundaries" and "Untrusted
// streams" sections, and the schemas of the published errors.

describe("ParseError as a schema", () => {
  const p = Parser.terminated(Parser.repeat(Token.literal("a")), Token.literal(";"))
  const input = "aaa!secret"

  it("round-trips through JSON without the input", () => {
    const error = expectFailure(p, input)
    const wire = Schema.encodeSync(ParseError.ParseError)(error)
    expect(Object.hasOwn(wire, "input")).toBe(false)
    expect(Object.hasOwn(wire, "cause")).toBe(false)
    expect(wire).toMatchObject({ _tag: "ParseError", offset: 3, position: { line: 1, column: 4 } })
    const back = Schema.decodeSync(Json)(Schema.encodeSync(Json)(error))
    expect(back).toBeInstanceOf(ParseError.ParseError)
    expect(ParseError.isParseError(back)).toBe(true)
    expect(back.input).toBeUndefined()
    expect(back.message).toBe(error.message)
    expect(back.position).toEqual(error.position)
    expect(back.expected).toEqual(error.expected)
    expect(Object.hasOwn(back, "input")).toBe(false)
  })

  it("keeps a byte input's message and the cause as a defect", () => {
    const bytes = new TextEncoder().encode("x")
    const error = expectFailure(Parser.fail(new Boom({ reason: "boom" })), bytes)
    const back = Schema.decodeSync(Json)(Schema.encodeSync(Json)(error))
    expect(back.cause).toMatchObject({ message: "boom" })
    expect(back.message).toBe(error.message)
  })

  it("renders a message from the fields when none was encoded", () => {
    const back = Schema.decodeSync(ParseError.ParseError)({
      _tag: "ParseError",
      offset: 2,
      kind: "Digit",
      mode: "Backtrack",
      expected: ["digit"],
      context: ["number"]
    })
    expect(back.position).toEqual({ line: 1, column: 3 })
    expect(back.message).toBe(
      ["Parse error at line 1, column 3 (offset 2):", "while parsing number", "expected digit"].join("\n")
    )
  })

  it("matches the guide's example", () => {
    const failure = Result.getFailure(Parser.parse(Ascii.decInt, "x"))
    expect(Option.isSome(failure)).toBe(true)
    if (Option.isNone(failure)) return
    const wire = Schema.encodeSync(ParseError.ParseError)(failure.value)
    expect(Schema.decodeSync(ParseError.ParseError)(wire).message).toBe(failure.value.message)
  })

  it("is caught by tag in Effect", () => {
    const program = Parser.parseEffect(Ascii.decInt, "x").pipe(
      Effect.catchTag("ParseError", (e) => Effect.succeed(e.offset))
    )
    expect(Effect.runSync(program)).toBe(0)
  })
})

describe("stream errors as schemas", () => {
  it("encodes BufferLimitError and ReadError", () => {
    const limit = new ParserStream.BufferLimitError({ limit: 8, size: 12 })
    expect(Schema.encodeSync(ParserStream.BufferLimitError)(limit)).toEqual({
      _tag: "BufferLimitError",
      limit: 8,
      size: 12
    })
    expect(limit.message).toBe("the input is larger than maxBufferSize: 12 tokens, limit 8")
    const read = Schema.decodeSync(ParserStream.ReadError)(
      Schema.encodeSync(ParserStream.ReadError)(new ParserStream.ReadError({ cause: new TypeError("reset") }))
    )
    expect(read.cause).toBeInstanceOf(Error)
  })
})

describe("ParserStream.MaxBufferSize", () => {
  const line = Parser.terminated(Token.takeTill("\n"), Token.literal("\n"))

  it("sets the limit for runners called without one", () => {
    const many = Stream.make("no newline, ", "ever").pipe(
      ParserStream.parseMany(line),
      Stream.runCollect,
      Effect.provideService(ParserStream.MaxBufferSize, 8),
      Effect.flip
    )
    expect(Effect.runSync(many)).toMatchObject({ _tag: "BufferLimitError", limit: 8, size: 12 })
    const all = Stream.make("abc", "def\n").pipe(
      ParserStream.parseAll(line),
      Effect.provideService(ParserStream.MaxBufferSize, 4),
      Effect.flip
    )
    expect(Effect.runSync(all)).toMatchObject({ _tag: "BufferLimitError", limit: 4, size: 7 })
  })

  it("is overridden by the option, and defaults to 64 MiB", () => {
    const program = Stream.make("a\n", "b\n").pipe(
      ParserStream.parseMany(line, { maxBufferSize: 1024 }),
      Stream.runCollect,
      Effect.provideService(ParserStream.MaxBufferSize, 1)
    )
    expect(Effect.runSync(program)).toEqual(["a", "b"])
    expect(Context.get(Context.empty(), ParserStream.MaxBufferSize)).toBe(ParserStream.defaultMaxBufferSize)
  })

  it("is checked when the runner runs", () => {
    const program = Stream.make("a\n").pipe(
      ParserStream.parseMany(line),
      Stream.runCollect,
      Effect.provideService(ParserStream.MaxBufferSize, 0)
    )
    expect(Exit.isFailure(Effect.runSyncExit(program))).toBe(true)
  })

  it("applies to parseResponse's declared length", async () => {
    const response = new Response("abc\n", { headers: { "content-length": "4" } })
    const program = ParserStream.parseResponse(response, Text.utf8.literal("abc\n")).pipe(
      Effect.provideService(ParserStream.MaxBufferSize, 2),
      Effect.flip
    )
    expect(await Effect.runPromise(program)).toMatchObject({ _tag: "BufferLimitError", limit: 2, size: 4 })
  })
})

describe("ParserSchema.ParserSchemaError", () => {
  it("is thrown by toParser and returned by toParserResult", () => {
    const Bad = Schema.Struct({ a: Schema.Unknown })
    expect(() => ParserSchema.toParser(Bad)).toThrow(ParserSchema.ParserSchemaError)
    const derived = ParserSchema.toParserResult(Bad)
    expect(Result.isFailure(derived) && derived.failure).toMatchObject({
      _tag: "ParserSchemaError",
      path: "[a]",
      node: "Unknown"
    })
    expect(Result.isSuccess(ParserSchema.toParserResult(Schema.Struct({ a: Schema.Int })))).toBe(true)
  })

  it("is returned by fromSchemaResult for a record without a keySeparator", () => {
    const derived = ParserSchema.fromSchemaResult(Schema.Record(Schema.String, Schema.Int))
    expect(Result.isFailure(derived) && derived.failure.message).toMatch(/keySeparator/)
    const ok = ParserSchema.fromSchemaResult(
      Schema.Tuple([Schema.String, Schema.Int]).pipe(ParserSchema.annotate({ separator: "=" }))
    )
    expect(Result.isSuccess(ok) && Schema.decodeSync(ok.success)("w=1")).toEqual(["w", 1])
  })
})

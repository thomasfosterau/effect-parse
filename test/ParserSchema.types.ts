/**
 * Compile-time assertions for `ParserSchema`: each expect-error directive is
 * the assertion (the statement below it must fail to type-check). Checked by
 * `vp run check`, never executed.
 */
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { Ascii, Parser, ParserSchema } from "../src/index.js"

// A parser whose output has the schema's type, or a narrower one
Schema.Int.pipe(ParserSchema.annotate(Ascii.hexUint))
Schema.Unknown.pipe(ParserSchema.annotate(Ascii.digit1))
Schema.Int.pipe(ParserSchema.annotate(Parser.reject))
ParserSchema.annotate(Schema.Unknown, Ascii.digit1)
// A grammar alone fits any schema
Schema.Array(Schema.Int).pipe(ParserSchema.annotate({ separator: "," }))

// @ts-expect-error: a number parser for a string schema
Schema.String.pipe(ParserSchema.annotate(Ascii.decUint))
// @ts-expect-error: the same, schema first
ParserSchema.annotate(Schema.String, Ascii.decUint)
// @ts-expect-error: a string parser for a literal schema
Schema.Literal("yes").pipe(ParserSchema.annotate(Ascii.alpha1))
// A print for the schema's type
Schema.Int.pipe(ParserSchema.annotate({ parser: Ascii.hexUint, print: (count) => count.toString(16) }))
ParserSchema.annotate(Schema.Int, { print: (count) => count.toFixed(0) })
// @ts-expect-error: a print for another type
ParserSchema.annotate(Schema.Int, { print: (text: string) => text })
// @ts-expect-error: the grammar's parser is checked too
Schema.Int.pipe(ParserSchema.annotate({ parser: Ascii.alpha1, prefix: "#" }))

// The derived parser has the schema's type
export const point: Parser.Parser<{ readonly x: number; readonly y: number }, Schema.SchemaError> =
  ParserSchema.toParser(Schema.Struct({ x: Schema.Int, y: Schema.Int }))

declare const NeedsService: Schema.Codec<number, number, "Service">
// @ts-expect-error: a schema whose decoding needs services cannot be derived
ParserSchema.toParser(NeedsService)

// The derived printer takes the schema's type
export const printPoint: (value: {
  readonly x: number
  readonly y: number
}) => Result.Result<string, Schema.SchemaError> = ParserSchema.toPrinter(
  Schema.Struct({ x: Schema.Int, y: Schema.Int })
)
// @ts-expect-error: a value of another type
ParserSchema.toPrinter(Schema.Int)("1")

// `make` with a decoded type: the type side is that schema, so decoding gives its type
const typed = ParserSchema.make(Ascii.decUint, { type: Schema.Int })
export const typedDecoded: number = Schema.decodeSync(typed)("7")
// @ts-expect-error: the decoded type must be the parser's output type
ParserSchema.make(Ascii.decUint, { type: Schema.String })
// @ts-expect-error: the printer must take the parser's output type, as without a decoded type
ParserSchema.make(Ascii.decUint, { type: Schema.Int, encode: (text: string) => text })
// Without a decoded type the schema is a ParserSchema of the parser's output
export const untyped: ParserSchema.ParserSchema<number> = ParserSchema.make(Ascii.decUint)

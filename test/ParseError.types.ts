/**
 * Compile-time assertions for `ParseError`: the literal schemas are the
 * single source of the `ErrorKind` and `ErrMode` types. Checked by
 * `vp run check`, never executed.
 */
import type * as Schema from "effect/Schema"
import type { ParseError } from "../src/index.js"

export const goodKind: Schema.Schema.Type<typeof ParseError.ErrorKind> = "Literal"
export const goodMode: Schema.Schema.Type<typeof ParseError.ErrMode> = "Cut"
// @ts-expect-error: the schema does not accept a kind outside its literals
export const badKind: Schema.Schema.Type<typeof ParseError.ErrorKind> = "NotAKind"

/**
 * Codecs for binary formats: one description of a format that both reads and
 * writes it.
 *
 * Each codec pairs a parser from the `Binary` or `Bits` module with the
 * encoder that writes what it reads, so the two can't disagree. Encoding
 * checks every value: one that doesn't fit its field is an
 * {@link EncodeError}, never truncated.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C, Parser } from "@thomasfosterau/effect-parse"
 *
 * const Header = C.struct({ version: C.u8, length: C.beU32, name: C.lengthPrefixed(C.beU16, C.utf8) })
 *
 * C.encode(Header, { version: 1, length: 9, name: "hi" })
 * // Result.succeed(Uint8Array [1, 0, 0, 0, 9, 0, 2, 0x68, 0x69])
 * Parser.parse(C.decoder(Header), new Uint8Array([1, 0, 0, 0, 9, 0, 2, 0x68, 0x69]))
 * // Result.succeed({ version: 1, length: 9, name: "hi" })
 * ```
 *
 * @since 0.9.0
 */
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import { dual, identity } from "effect/Function"
import * as Pipeable from "effect/Pipeable"
import * as P from "effect/Predicate"
import * as R from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"
import * as SchemaTransformation from "effect/SchemaTransformation"
import type { Invariant, Simplify } from "effect/Types"
import * as Binary from "./Binary.js"
import * as Bits from "./Bits.js"
import * as Parser from "./Parser.js"
import * as Text from "./Text.js"
import * as Token from "./Token.js"
import { at as arrayAt, byteAt, recordAt } from "./internal/array.js"
import { byEndian } from "./internal/endian.js"
import { checkCount } from "./internal/node.js"
import { utf8 as utf8Encoding } from "./internal/text.js"
import { describeLiteral } from "./internal/tokens.js"

/**
 * @since 0.9.0
 * @category type ids
 */
export const TypeId = "~effect-parse/BinaryCodec" as const

/**
 * A binary format for values of type `A`: read it with {@link decoder},
 * write it with {@link encode}.
 *
 * @since 0.9.0
 * @category models
 */
export interface BinaryCodec<in out A> extends Pipeable.Pipeable {
  readonly [TypeId]: BinaryCodec.Variance<A>
}

/**
 * @since 0.9.0
 * @category models
 */
export declare namespace BinaryCodec {
  /**
   * @since 0.9.0
   */
  export interface Variance<A> {
    readonly _A: Invariant<A>
  }
  /**
   * Any codec.
   *
   * @since 0.9.0
   */
  export type Any = BinaryCodec<any>
  /**
   * The type of the values a codec reads and writes.
   *
   * @since 0.9.0
   */
  export type Type<C> = C extends BinaryCodec<infer A> ? A : never
}

/**
 * A value that its codec cannot write: out of range, of the wrong length, or
 * too long for its length prefix or for the target of {@link encodeInto}.
 *
 * @since 0.9.0
 * @category errors
 */
export class EncodeError
  extends /*#__PURE__*/ Schema.TaggedError<EncodeError, { readonly EncodeError: unique symbol }>()("EncodeError", {
    /** Where in the value, as keys and indices: `["chunks", 0, "length"]`. */
    path: /*#__PURE__*/ Schema.Array(/*#__PURE__*/ Schema.Union([Schema.String, Schema.Finite])),
    message: Schema.String
  }) {}

// -----------------------------------------------------------------------------
// Internals
// -----------------------------------------------------------------------------

/**
 * Where encoders write. A failed write returns `false` after recording its
 * message; each codec around it adds its key to `path`, innermost first.
 */
class Writer {
  pos: number
  message = ""
  readonly path: Array<string | number> = []
  view: DataView
  constructor(
    public bytes: Uint8Array,
    readonly growable: boolean,
    start = 0
  ) {
    this.pos = start
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  fail(message: string): false {
    this.message = message
    return false
  }

  failAt(key: string | number): false {
    this.path.push(key)
    return false
  }

  /** Makes room for `size` more bytes. */
  reserve(size: number): boolean {
    const needed = this.pos + size
    if (needed <= this.bytes.length) return true
    if (!this.growable) return this.fail(`the target has no room for ${size} more byte${size === 1 ? "" : "s"}`)
    const grown = new Uint8Array(Math.max(needed, this.bytes.length * 2))
    grown.set(this.bytes.subarray(0, this.pos))
    this.bytes = grown
    this.view = new DataView(grown.buffer)
    return true
  }

  append(bytes: Uint8Array): boolean {
    if (!this.reserve(bytes.length)) return false
    this.bytes.set(bytes, this.pos)
    this.pos += bytes.length
    return true
  }
}

interface Definition<A> {
  readonly decoder: Parser.Parser<A, never, never, Uint8Array>
  /** The encoded size when it is the same for every value. */
  readonly fixed: number | undefined
  /** Whether it reads to the end of the input, so nothing can follow it. */
  readonly open: boolean
  readonly size: (value: A) => number
  /** Checks and writes a value, which may be of any type at run time. */
  readonly write: (writer: Writer, value: A) => boolean
}

interface Codec<A> extends BinaryCodec<A>, Definition<A> {}

const variance: BinaryCodec.Variance<any> = { _A: identity }

const make = <A>(definition: Definition<A>): BinaryCodec<A> => {
  const codec: Codec<A> = Object.assign(Object.create(Pipeable.Prototype), { [TypeId]: variance }, definition)
  return codec
}

// SAFETY: `make` is the only constructor of a `BinaryCodec`, and it returns a `Codec`
const impl = <A>(self: BinaryCodec<A>): Codec<A> => self as Codec<A>

const isBytes = (u: unknown): u is Uint8Array => u instanceof Uint8Array

/** How a rejected value reads in an error: never its own text. */
const describe = (u: unknown): string => {
  if (P.isString(u)) return "a string"
  if (P.isBigInt(u)) return `${u}n`
  if (isBytes(u)) return `${u.length} byte${u.length === 1 ? "" : "s"}`
  if (Arr.isArray(u)) return `an array of ${u.length}`
  return P.isObject(u) || P.isFunction(u) ? "an object" : String(u)
}

const fixedSize = <A>(
  size: number,
  decoder: Parser.Parser<A, never, never, Uint8Array>,
  expected: string,
  is: (value: A) => boolean,
  put: (writer: Writer, offset: number, value: A) => void
): BinaryCodec<A> =>
  make({
    decoder,
    fixed: size,
    open: false,
    size: () => size,
    write: (w, value) => {
      if (!is(value)) return w.fail(`expected ${expected}, got ${describe(value)}`)
      if (!w.reserve(size)) return false
      put(w, w.pos, value)
      w.pos += size
      return true
    }
  })

type Put<A> = (view: DataView, offset: number, value: A) => void

const integer = (
  bits: number,
  signed: boolean,
  decoder: Parser.Parser<number, never, never, Uint8Array>,
  put: Put<number>
): BinaryCodec<number> => {
  const min = signed ? -(2 ** (bits - 1)) : 0
  const max = 2 ** (signed ? bits - 1 : bits) - 1
  return fixedSize(
    bits / 8,
    decoder,
    `an integer from ${min} to ${max}`,
    (n) => Number.isInteger(n) && n >= min && n <= max,
    (w, offset, n) => put(w.view, offset, n)
  )
}

const bigint = (
  bits: number,
  signed: boolean,
  decoder: Parser.Parser<bigint, never, never, Uint8Array>,
  put: Put<bigint>
): BinaryCodec<bigint> => {
  const min = signed ? -(2n ** BigInt(bits - 1)) : 0n
  const max = 2n ** BigInt(signed ? bits - 1 : bits) - 1n
  return fixedSize(
    bits / 8,
    decoder,
    `a bigint from ${min} to ${max}`,
    (n) => P.isBigInt(n) && n >= min && n <= max,
    (w, offset, n) => put(w.view, offset, n)
  )
}

const put24 =
  (little: boolean): Put<number> =>
  (view, o, n) => {
    view.setUint8(o + 1, (n >> 8) & 255)
    view.setUint8(little ? o : o + 2, n & 255)
    view.setUint8(little ? o + 2 : o, (n >> 16) & 255)
  }

const put128 =
  (little: boolean): Put<bigint> =>
  (view, o, n) => {
    // `setBigUint64` keeps the low 64 bits, so a negative value is written in two's complement
    view.setBigUint64(little ? o : o + 8, n, little)
    view.setBigUint64(little ? o + 8 : o, n >> 64n, little)
  }

// -----------------------------------------------------------------------------
// Numbers
// -----------------------------------------------------------------------------

/**
 * An unsigned byte. The other numbers follow `Binary`'s names: `be` or `le`,
 * then the type.
 *
 * @since 0.9.0
 * @category integers
 */
export const u8: BinaryCodec<number> = /*#__PURE__*/ integer(8, false, Binary.u8, (v, o, n) => v.setUint8(o, n))

/** @since 0.9.0 @category integers */
export const i8: BinaryCodec<number> = /*#__PURE__*/ integer(8, true, Binary.i8, (v, o, n) => v.setInt8(o, n))
/** @since 0.9.0 @category integers */
export const beU16: BinaryCodec<number> = /*#__PURE__*/ integer(16, false, Binary.beU16, (v, o, n) =>
  v.setUint16(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leU16: BinaryCodec<number> = /*#__PURE__*/ integer(16, false, Binary.leU16, (v, o, n) =>
  v.setUint16(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beI16: BinaryCodec<number> = /*#__PURE__*/ integer(16, true, Binary.beI16, (v, o, n) =>
  v.setInt16(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leI16: BinaryCodec<number> = /*#__PURE__*/ integer(16, true, Binary.leI16, (v, o, n) =>
  v.setInt16(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beU24: BinaryCodec<number> = /*#__PURE__*/ integer(24, false, Binary.beU24, /*#__PURE__*/ put24(false))
/** @since 0.9.0 @category integers */
export const leU24: BinaryCodec<number> = /*#__PURE__*/ integer(24, false, Binary.leU24, /*#__PURE__*/ put24(true))
/** @since 0.9.0 @category integers */
export const beI24: BinaryCodec<number> = /*#__PURE__*/ integer(24, true, Binary.beI24, /*#__PURE__*/ put24(false))
/** @since 0.9.0 @category integers */
export const leI24: BinaryCodec<number> = /*#__PURE__*/ integer(24, true, Binary.leI24, /*#__PURE__*/ put24(true))
/** @since 0.9.0 @category integers */
export const beU32: BinaryCodec<number> = /*#__PURE__*/ integer(32, false, Binary.beU32, (v, o, n) =>
  v.setUint32(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leU32: BinaryCodec<number> = /*#__PURE__*/ integer(32, false, Binary.leU32, (v, o, n) =>
  v.setUint32(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beI32: BinaryCodec<number> = /*#__PURE__*/ integer(32, true, Binary.beI32, (v, o, n) =>
  v.setInt32(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leI32: BinaryCodec<number> = /*#__PURE__*/ integer(32, true, Binary.leI32, (v, o, n) =>
  v.setInt32(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beU64: BinaryCodec<bigint> = /*#__PURE__*/ bigint(64, false, Binary.beU64, (v, o, n) =>
  v.setBigUint64(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leU64: BinaryCodec<bigint> = /*#__PURE__*/ bigint(64, false, Binary.leU64, (v, o, n) =>
  v.setBigUint64(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beI64: BinaryCodec<bigint> = /*#__PURE__*/ bigint(64, true, Binary.beI64, (v, o, n) =>
  v.setBigInt64(o, n, false)
)
/** @since 0.9.0 @category integers */
export const leI64: BinaryCodec<bigint> = /*#__PURE__*/ bigint(64, true, Binary.leI64, (v, o, n) =>
  v.setBigInt64(o, n, true)
)
/** @since 0.9.0 @category integers */
export const beU128: BinaryCodec<bigint> = /*#__PURE__*/ bigint(128, false, Binary.beU128, /*#__PURE__*/ put128(false))
/** @since 0.9.0 @category integers */
export const leU128: BinaryCodec<bigint> = /*#__PURE__*/ bigint(128, false, Binary.leU128, /*#__PURE__*/ put128(true))
/** @since 0.9.0 @category integers */
export const beI128: BinaryCodec<bigint> = /*#__PURE__*/ bigint(128, true, Binary.beI128, /*#__PURE__*/ put128(false))
/** @since 0.9.0 @category integers */
export const leI128: BinaryCodec<bigint> = /*#__PURE__*/ bigint(128, true, Binary.leI128, /*#__PURE__*/ put128(true))

const largestF32 = 2 ** 128 - 2 ** 104

/** Beyond this, a number rounds to an infinite `f32` rather than to the largest finite one. */
const f32Limit = largestF32 + 2 ** 103

const float = (
  size: 4 | 8,
  decoder: Parser.Parser<number, never, never, Uint8Array>,
  put: Put<number>
): BinaryCodec<number> =>
  fixedSize(
    size,
    decoder,
    size === 4 ? "a number in the range of an f32" : "a number",
    (n) => P.isNumber(n) && (size === 8 || !Number.isFinite(n) || Math.abs(n) < f32Limit),
    (w, offset, n) => put(w.view, offset, n)
  )

/**
 * A 32-bit float, big-endian. A number between two 32-bit floats is rounded
 * to the nearest; a finite one beyond their range is an {@link EncodeError}.
 *
 * @since 0.9.0
 * @category floats
 */
export const beF32: BinaryCodec<number> = /*#__PURE__*/ float(4, Binary.beF32, (v, o, n) => v.setFloat32(o, n, false))
/** @since 0.9.0 @category floats */
export const leF32: BinaryCodec<number> = /*#__PURE__*/ float(4, Binary.leF32, (v, o, n) => v.setFloat32(o, n, true))
/** @since 0.9.0 @category floats */
export const beF64: BinaryCodec<number> = /*#__PURE__*/ float(8, Binary.beF64, (v, o, n) => v.setFloat64(o, n, false))
/** @since 0.9.0 @category floats */
export const leF64: BinaryCodec<number> = /*#__PURE__*/ float(8, Binary.leF64, (v, o, n) => v.setFloat64(o, n, true))

type ByteOrdered<A> = (endian: Binary.Endianness) => BinaryCodec<A>

/**
 * An integer whose byte order is given at run time, as `Binary.u16` takes it.
 *
 * @since 0.9.0
 * @category integers
 */
export const u16: ByteOrdered<number> = /*#__PURE__*/ byEndian(beU16, leU16)
/** @since 0.9.0 @category integers */
export const i16: ByteOrdered<number> = /*#__PURE__*/ byEndian(beI16, leI16)
/** @since 0.9.0 @category integers */
export const u24: ByteOrdered<number> = /*#__PURE__*/ byEndian(beU24, leU24)
/** @since 0.9.0 @category integers */
export const i24: ByteOrdered<number> = /*#__PURE__*/ byEndian(beI24, leI24)
/** @since 0.9.0 @category integers */
export const u32: ByteOrdered<number> = /*#__PURE__*/ byEndian(beU32, leU32)
/** @since 0.9.0 @category integers */
export const i32: ByteOrdered<number> = /*#__PURE__*/ byEndian(beI32, leI32)
/** @since 0.9.0 @category integers */
export const u64: ByteOrdered<bigint> = /*#__PURE__*/ byEndian(beU64, leU64)
/** @since 0.9.0 @category integers */
export const i64: ByteOrdered<bigint> = /*#__PURE__*/ byEndian(beI64, leI64)
/** @since 0.9.0 @category integers */
export const u128: ByteOrdered<bigint> = /*#__PURE__*/ byEndian(beU128, leU128)
/** @since 0.9.0 @category integers */
export const i128: ByteOrdered<bigint> = /*#__PURE__*/ byEndian(beI128, leI128)
/** @since 0.9.0 @category floats */
export const f32: ByteOrdered<number> = /*#__PURE__*/ byEndian(beF32, leF32)
/** @since 0.9.0 @category floats */
export const f64: ByteOrdered<number> = /*#__PURE__*/ byEndian(beF64, leF64)

// -----------------------------------------------------------------------------
// Bytes and text
// -----------------------------------------------------------------------------

/**
 * Exactly `count` bytes. Decoded bytes are a view of the input, not a copy.
 *
 * @throws `RangeError` when `count` is not a non-negative integer.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.encode(C.bytes(2), new Uint8Array([1, 2])) // Result.succeed(Uint8Array [1, 2])
 * C.encode(C.bytes(2), new Uint8Array([1])) // Result.fail(EncodeError)
 * ```
 *
 * @since 0.9.0
 * @category bytes
 */
export const bytes = (count: number): BinaryCodec<Uint8Array> =>
  fixedSize(
    checkCount(count),
    Token.take<Uint8Array>(count),
    `${count} byte${count === 1 ? "" : "s"}`,
    (value) => isBytes(value) && value.length === count,
    (w, offset, value) => w.bytes.set(value, offset)
  )

/**
 * Every remaining byte: of the input, or of the {@link lengthPrefixed} data
 * around it. Nothing can follow it there.
 *
 * @since 0.9.0
 * @category bytes
 */
export const rest: BinaryCodec<Uint8Array> = /*#__PURE__*/ make<Uint8Array>({
  decoder: /*#__PURE__*/ Token.restOf<Uint8Array>(),
  fixed: undefined,
  open: true,
  size: (value) => value.length,
  write: (w, value) => (isBytes(value) ? w.append(value) : w.fail(`expected bytes, got ${describe(value)}`))
})

const loneSurrogate = /\p{Surrogate}/u

const utf8Size = (text: string): number => {
  let size = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i) ?? 0
    if (code > 0xffff) i++
    size += utf8Encoding.width(code)
  }
  return size
}

/**
 * UTF-8 text, up to the end of the input or of the {@link lengthPrefixed}
 * data around it. Nothing can follow it there. Both directions are strict:
 * invalid UTF-8 doesn't parse, and a string with an unpaired surrogate is an
 * {@link EncodeError}.
 *
 * @since 0.9.0
 * @category text
 */
export const utf8: BinaryCodec<string> = /*#__PURE__*/ make<string>({
  decoder: Text.utf8.rest,
  fixed: undefined,
  open: true,
  size: utf8Size,
  write: (w, value) =>
    !P.isString(value)
      ? w.fail(`expected a string, got ${describe(value)}`)
      : loneSurrogate.test(value)
        ? w.fail("expected well-formed text, got a string with an unpaired surrogate")
        : w.append(utf8Encoding.encode(value))
})

/**
 * Fixed bytes, such as a magic number. The value is the bytes themselves,
 * and encoding any others is an {@link EncodeError}.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * const magic = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
 * const Header = C.struct({ magic: C.literal(magic), version: C.u8 })
 *
 * C.encode(Header, { magic, version: 1 }) // Result.succeed(Uint8Array [0x89, 0x50, 0x4e, 0x47, 1])
 * ```
 *
 * @since 0.9.0
 * @category bytes
 */
export const literal = (literal: Uint8Array): BinaryCodec<Uint8Array> =>
  fixedSize(
    literal.length,
    Token.literal(literal),
    describeLiteral(literal),
    (value) => isBytes(value) && value.length === literal.length && value.every((b, i) => b === literal[i]),
    (w, offset) => w.bytes.set(literal, offset)
  )

// -----------------------------------------------------------------------------
// Combinators
// -----------------------------------------------------------------------------

const requireClosed = (self: Codec<any>, combinator: string): void => {
  if (self.open) {
    throw new RangeError(
      `BinaryCodec.${combinator}: a codec that reads to the end of the input must come last, or be inside lengthPrefixed`
    )
  }
}

/** The definition of codecs written one after another, given how to read the value of each. */
const sequence = <A>(
  codecs: ReadonlyArray<Codec<any>>,
  keys: ReadonlyArray<string | number>,
  combinator: string,
  mismatch: (value: unknown) => string | undefined,
  decoder: Parser.Parser<A, never, never, Uint8Array>
): BinaryCodec<A> => {
  const last = codecs.length - 1
  codecs.forEach((codec, i) => {
    if (i < last) requireClosed(codec, combinator)
  })
  const item = (value: A, i: number): any =>
    // SAFETY: `keys` are the keys of `A`: a struct's fields or a tuple's indices
    value[arrayAt(keys, i) as keyof A]
  const fixed = codecs.reduce<number | undefined>(
    (sum, codec) => (sum === undefined || codec.fixed === undefined ? undefined : sum + codec.fixed),
    0
  )
  return make({
    decoder,
    fixed,
    open: last >= 0 && arrayAt(codecs, last).open,
    size: (value) => fixed ?? codecs.reduce((sum, codec, i) => sum + codec.size(item(value, i)), 0),
    write: (w, value) => {
      const expected = mismatch(value)
      if (expected !== undefined) return w.fail(`expected ${expected}, got ${describe(value)}`)
      for (let i = 0; i <= last; i++) {
        if (!arrayAt(codecs, i).write(w, item(value, i))) return w.failAt(arrayAt(keys, i))
      }
      return true
    }
  })
}

/**
 * Codecs one after another, for a record of their values. Fields are read
 * and written in the order JavaScript gives the record's keys: as written,
 * except that keys which are integers come first.
 *
 * @throws `RangeError` when a field before the last reads to the end of the
 * input ({@link rest}, {@link utf8}).
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * const Point = C.struct({ x: C.beI16, y: C.beI16 })
 * C.encode(Point, { x: 1, y: -1 }) // Result.succeed(Uint8Array [0, 1, 0xff, 0xff])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const struct = <const Fields extends Readonly<Record<string, BinaryCodec.Any>>>(
  fields: Fields
): BinaryCodec<Simplify<{ readonly [K in keyof Fields]: BinaryCodec.Type<Fields[K]> }>> => {
  type Out = Simplify<{ readonly [K in keyof Fields]: BinaryCodec.Type<Fields[K]> }>
  const keys = R.keys(fields)
  const decoders = R.map(fields, (field) => impl(field).decoder)
  return sequence<Out>(
    keys.map((key) => impl(recordAt(fields, key))),
    keys,
    "struct",
    (value) => (P.isObject(value) ? undefined : "an object"),
    // SAFETY: the parser of each key of `fields` returns that field's value
    Parser.struct(decoders) as Parser.Parser<Out, never, never, Uint8Array>
  )
}

/**
 * Codecs one after another, for a tuple of their values.
 *
 * @throws `RangeError` when an element before the last reads to the end of
 * the input ({@link rest}, {@link utf8}).
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.encode(C.tuple(C.u8, C.leU16), [1, 2]) // Result.succeed(Uint8Array [1, 2, 0])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const tuple = <const Codecs extends ReadonlyArray<BinaryCodec.Any>>(
  ...codecs: Codecs
): BinaryCodec<{ readonly [K in keyof Codecs]: BinaryCodec.Type<Codecs[K]> }> => {
  type Out = { readonly [K in keyof Codecs]: BinaryCodec.Type<Codecs[K]> }
  return sequence<Out>(
    codecs.map(impl),
    codecs.map((_, i) => i),
    "tuple",
    (value) => (Arr.isArray(value) && value.length === codecs.length ? undefined : `an array of ${codecs.length}`),
    // SAFETY: the parser at each index of `codecs` returns that element's value
    Parser.seq(...codecs.map((codec) => impl(codec).decoder)) as Parser.Parser<Out, never, never, Uint8Array>
  )
}

/**
 * An array of `count` items, or of as many as a count written before them
 * (`Binary.lengthRepeat`).
 *
 * @throws `RangeError` when `count` is not a non-negative integer, or when
 * the item has no size or reads to the end of the input.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.encode(C.array(2, C.beU16), [1, 2]) // Result.succeed(Uint8Array [0, 1, 0, 2])
 * C.encode(C.array(C.u8, C.beU16), [1, 2]) // Result.succeed(Uint8Array [2, 0, 1, 0, 2])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const array = <A>(count: number | BinaryCodec<number>, item: BinaryCodec<A>): BinaryCodec<ReadonlyArray<A>> => {
  const element = impl(item)
  requireClosed(element, "array")
  // `Parser.repeat` fails on an item that consumes nothing
  if (element.fixed === 0) throw new RangeError("BinaryCodec.array: the item has no size")
  const prefix = P.isNumber(count) ? undefined : impl(count)
  const exact = P.isNumber(count) ? checkCount(count) : undefined
  if (prefix !== undefined) requireClosed(prefix, "array")
  const { fixed } = element
  const itemsSize = (value: ReadonlyArray<A>): number =>
    fixed === undefined ? value.reduce((sum, a) => sum + element.size(a), 0) : fixed * value.length
  return make<ReadonlyArray<A>>({
    decoder:
      prefix === undefined
        ? Parser.repeat(element.decoder, exact ?? 0)
        : Binary.lengthRepeat(prefix.decoder, element.decoder),
    fixed: exact === undefined || fixed === undefined ? undefined : fixed * exact,
    open: false,
    size: (value) => (prefix === undefined ? 0 : prefix.size(value.length)) + itemsSize(value),
    write: (w, value) => {
      if (!Arr.isArray(value) || (exact !== undefined && value.length !== exact)) {
        return w.fail(`expected an array${exact === undefined ? "" : ` of ${exact}`}, got ${describe(value)}`)
      }
      if (prefix !== undefined && !prefix.write(w, value.length)) return prefixFailed(w, "count", value.length)
      for (let i = 0; i < value.length; i++) {
        // SAFETY: `i` is below the array's length
        if (!element.write(w, value[i] as A)) return w.failAt(i)
      }
      return true
    }
  })
}

/** Says that it was a count or length, not a value the caller gave, that its codec refused. */
const prefixFailed = (w: Writer, what: string, n: number): false => {
  // Not a path in the caller's value
  w.path.length = 0
  return w.fail(`cannot write the ${what} ${n}: ${w.message}`)
}

/**
 * Data preceded by its length in bytes (`Binary.lengthAndThen`). The data
 * must fill that length exactly: unlike `Binary.lengthAndThen`, decoding
 * fails on bytes left over, which encoding would lose. To keep them, end the
 * data with {@link rest}.
 *
 * For a 64-bit length, or one that counts more or less than the data, give a
 * {@link transform}ed count:
 * `C.transform(C.beU64, { decode: Number, encode: BigInt })`.
 *
 * @throws `RangeError` when `count` reads to the end of the input.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.encode(C.lengthPrefixed(C.beU16, C.utf8), "hi") // Result.succeed(Uint8Array [0, 2, 0x68, 0x69])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const lengthPrefixed = <A>(count: BinaryCodec<number>, data: BinaryCodec<A>): BinaryCodec<A> => {
  const prefix = impl(count)
  const payload = impl(data)
  requireClosed(prefix, "lengthPrefixed")
  const { fixed } = prefix
  return make({
    decoder: Binary.lengthAndThen(prefix.decoder, Parser.allConsuming(payload.decoder)),
    fixed: fixed === undefined || payload.fixed === undefined ? undefined : fixed + payload.fixed,
    open: false,
    size: (value) => {
      const size = payload.size(value)
      return prefix.size(size) + size
    },
    write: (w, value) => {
      if (fixed === undefined) {
        const inner = new Writer(new Uint8Array(InitialCapacity), true)
        if (!payload.write(inner, value)) {
          w.path.push(...inner.path)
          return w.fail(inner.message)
        }
        return prefix.write(w, inner.pos)
          ? w.append(inner.bytes.subarray(0, inner.pos))
          : prefixFailed(w, "length", inner.pos)
      }
      // Leaves room for the length, and writes it once it is known
      if (!w.reserve(fixed)) return false
      const start = w.pos
      w.pos += fixed
      if (!payload.write(w, value)) return false
      const end = w.pos
      const length = end - start - fixed
      w.pos = start
      if (!prefix.write(w, length)) return prefixFailed(w, "length", length)
      w.pos = end
      return true
    }
  })
}

/**
 * How {@link bits} reads a field: a width in bits, up to 53, for an unsigned
 * integer, or `"bool"` for a one-bit boolean.
 *
 * @since 0.9.0
 * @category models
 */
export type BitField = number | "bool"

interface BitFieldPlan {
  readonly key: string
  readonly width: number
  readonly bool: boolean
}

/** Sets `width` bits from bit `at` of `bytes`, which are zero, to `value`. */
const putBits = (bytes: Uint8Array, at: number, width: number, value: number): void => {
  let left = width
  let pos = at
  while (left > 0) {
    const avail = 8 - (pos & 7)
    const n = left < avail ? left : avail
    left -= n
    // Dividing, not shifting: the value can have up to 53 bits
    const chunk = Math.floor(value / 2 ** left) % (1 << n)
    bytes[pos >>> 3] = byteAt(bytes, pos >>> 3) | (chunk << (avail - n))
    pos += n
  }
}

/**
 * Fields packed into bits, most significant first, as the `Bits` module
 * reads them. The last byte is padded with zero bits; decoding ignores the
 * padding.
 *
 * @throws `RangeError` when a width is not a non-negative integer or is more
 * than 53.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * const Flags = C.bits({ version: 4, urgent: "bool", window: 11 })
 * C.encode(Flags, { version: 4, urgent: true, window: 5 }) // Result.succeed(Uint8Array [0x48, 0x05])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const bits = <const Fields extends Readonly<Record<string, BitField>>>(
  fields: Fields
): BinaryCodec<Simplify<{ readonly [K in keyof Fields]: Fields[K] extends "bool" ? boolean : number }>> => {
  type Out = Simplify<{ readonly [K in keyof Fields]: Fields[K] extends "bool" ? boolean : number }>
  const plan = R.keys(fields).map((key): BitFieldPlan => {
    const field: BitField = recordAt(fields, key)
    return field === "bool" ? { key, width: 1, bool: true } : { key, width: field, bool: false }
  })
  const parsers = R.map(fields, (field: BitField): Parser.Parser<number | boolean, never, never, Bits.BitInput> =>
    field === "bool" ? Bits.bool : Bits.take(field)
  )
  const size = Math.ceil(plan.reduce((sum, { width }) => sum + width, 0) / 8)
  return make<Out>({
    // SAFETY: the parser of each key of `fields` returns a boolean for "bool" and a number otherwise
    decoder: Bits.bits(Parser.struct(parsers)) as Parser.Parser<Out, never, never, Uint8Array>,
    fixed: size,
    open: false,
    size: () => size,
    write: (w, value) => {
      if (!P.isObject(value)) return w.fail(`expected an object, got ${describe(value)}`)
      if (!w.reserve(size)) return false
      w.bytes.fill(0, w.pos, w.pos + size)
      let at = w.pos * 8
      for (const { bool, key, width } of plan) {
        // SAFETY: `key` is a key of `fields`, so of `Out`
        const field: unknown = value[key as keyof Out]
        if (bool ? !P.isBoolean(field) : !Number.isInteger(field) || Number(field) < 0 || Number(field) >= 2 ** width) {
          w.fail(`expected ${bool ? "a boolean" : `an integer from 0 to ${2 ** width - 1}`}, got ${describe(field)}`)
          return w.failAt(key)
        }
        putBits(w.bytes, at, width, Number(field))
        at += width
      }
      w.pos += size
      return true
    }
  })
}

/**
 * Changes a codec's type with a pair of functions, which must be inverses.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * // A length that counts its own two bytes
 * const length = C.beU16.pipe(C.transform({ decode: (n) => n - 2, encode: (n: number) => n + 2 }))
 * C.encode(C.lengthPrefixed(length, C.utf8), "hi") // Result.succeed(Uint8Array [0, 4, 0x68, 0x69])
 * ```
 *
 * @since 0.9.0
 * @category combinators
 */
export const transform: {
  <A, B>(options: {
    readonly decode: (a: A) => B
    readonly encode: (b: B) => NoInfer<A>
  }): (self: BinaryCodec<A>) => BinaryCodec<B>
  <A, B>(
    self: BinaryCodec<A>,
    options: { readonly decode: (a: A) => B; readonly encode: (b: B) => NoInfer<A> }
  ): BinaryCodec<B>
} = /*#__PURE__*/ dual(
  2,
  <A, B>(
    self: BinaryCodec<A>,
    options: { readonly decode: (a: A) => B; readonly encode: (b: B) => NoInfer<A> }
  ): BinaryCodec<B> => {
    const inner = impl(self)
    const { decode, encode } = options
    return make({
      decoder: Parser.map(inner.decoder, decode),
      fixed: inner.fixed,
      open: inner.open,
      size: (value) => inner.fixed ?? inner.size(encode(value)),
      write: (w, value) => inner.write(w, encode(value))
    })
  }
)

// -----------------------------------------------------------------------------
// Running
// -----------------------------------------------------------------------------

/**
 * The parser for a codec's format: an ordinary parser, to run, stream,
 * compile or combine with others. Bytes in its values are views of the
 * input.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C, Parser } from "@thomasfosterau/effect-parse"
 *
 * Parser.parse(C.decoder(C.beU16), new Uint8Array([1, 2])) // Result.succeed(258)
 * ```
 *
 * @since 0.9.0
 * @category running
 */
export const decoder = <A>(self: BinaryCodec<A>): Parser.Parser<A, never, never, Uint8Array> => impl(self).decoder

/**
 * The number of bytes that {@link encode} writes for a value, to size a
 * buffer for {@link encodeInto}. The value is not checked.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.size(C.lengthPrefixed(C.beU16, C.utf8), "hi") // 4
 * ```
 *
 * @since 0.9.0
 * @category running
 */
export const size = <A>(self: BinaryCodec<A>, value: A): number => impl(self).size(value)

/** The first buffer for a value whose size is not fixed; it doubles as needed. */
const InitialCapacity = 64

const encodeError = (w: Writer): EncodeError => {
  const path = Arr.reverse(w.path)
  const where = path.map((key, i) => (P.isNumber(key) ? `[${key}]` : i === 0 ? key : `.${key}`)).join("")
  return new EncodeError({ path, message: where === "" ? w.message : `${where}: ${w.message}` })
}

const run = <A>(self: Codec<A>, value: A, w: Writer): Result.Result<Writer, EncodeError> =>
  self.write(w, value) ? Result.succeed(w) : Result.fail(encodeError(w))

/**
 * Writes a value as bytes.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * C.encode(C.struct({ version: C.u8 }), { version: 1 }) // Result.succeed(Uint8Array [1])
 * C.encode(C.struct({ version: C.u8 }), { version: 256 })
 * // Result.fail(EncodeError): version: expected an integer from 0 to 255, got 256
 * ```
 *
 * @since 0.9.0
 * @category running
 */
export const encode = <A>(self: BinaryCodec<A>, value: A): Result.Result<Uint8Array<ArrayBuffer>, EncodeError> => {
  const codec = impl(self)
  const buffer = new Uint8Array(codec.fixed ?? InitialCapacity)
  return Result.map(run(codec, value, new Writer(buffer, true)), (w) =>
    w.bytes === buffer && w.pos === buffer.length ? buffer : new Uint8Array(w.bytes.subarray(0, w.pos))
  )
}

/**
 * Writes a value into `target`, from `offset` (by default 0), and returns
 * the number of bytes written, so that messages can be framed in a buffer
 * that is reused. Fails when the value doesn't fit; `target` may then hold
 * part of it.
 *
 * @throws `RangeError` when `offset` is not a non-negative integer.
 *
 * @example
 * ```ts
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * const buffer = new Uint8Array(1024)
 * C.encodeInto(C.beU16, 258, buffer, { offset: 4 }) // Result.succeed(2)
 * ```
 *
 * @since 0.9.0
 * @category running
 */
export const encodeInto = <A>(
  self: BinaryCodec<A>,
  value: A,
  target: Uint8Array,
  options?: { readonly offset?: number }
): Result.Result<number, EncodeError> => {
  const offset = checkCount(options?.offset ?? 0, "offset")
  return Result.map(run(impl(self), value, new Writer(target, false, offset)), (w) => w.pos - offset)
}

/**
 * A schema that decodes bytes with a codec, which must read all of them, and
 * encodes with it. The type side is an unchecked declaration
 * (`Schema.is` accepts every value); encoding still checks the value.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { BinaryCodec as C } from "@thomasfosterau/effect-parse"
 *
 * const Name = C.toSchema(C.lengthPrefixed(C.u8, C.utf8))
 * Schema.decodeSync(Name)(new Uint8Array([2, 0x68, 0x69])) // "hi"
 * Schema.encodeSync(Name)("hi") // Uint8Array [2, 0x68, 0x69]
 * ```
 *
 * @since 0.9.0
 * @category schemas
 */
export const toSchema = <A>(self: BinaryCodec<A>): Schema.decodeTo<Schema.declare<A>, Schema.Uint8Array> => {
  const parser = decoder(self)
  return Schema.Uint8Array.pipe(
    Schema.decodeTo(
      Schema.declare((_u): _u is A => true),
      SchemaTransformation.transformEffect<A, Uint8Array>({
        decode: (input, options) =>
          Effect.fromResult(
            Result.mapError(
              Parser.parse(parser, input),
              (error) => new SchemaIssue.InvalidValue({ message: error.message }, input, options)
            )
          ),
        encode: (value, options) =>
          Effect.fromResult(
            Result.mapError(
              encode(self, value),
              (error) => new SchemaIssue.InvalidValue({ message: error.message }, value, options)
            )
          )
      })
    )
  )
}

import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "@effect/vitest"
import { Binary, BinaryCodec as C, Compiler, Parser, ParserStream } from "../src/index.js"
import { expectFailure, expectSuccess, succeeded } from "./utils.js"

const callback = (...bytes: ReadonlyArray<number>) => new Uint8Array(bytes)

const encoded = <A>(codec: C.BinaryCodec<A>, value: A): Uint8Array => succeeded(C.encode(codec, value))

const expectError = <A>(codec: C.BinaryCodec<A>, value: NoInfer<A>, message: string): void => {
  const result = C.encode(codec, value)
  expect(Result.isFailure(result) ? result.failure.message : result.success).toBe(message)
}

/** Encodes `value` every way, checks they agree, and decodes it back interpreted and compiled. */
const expectRoundTrip = <A>(codec: C.BinaryCodec<A>, value: A): void => {
  const bytes = encoded(codec, value)
  expect(C.size(codec, value)).toBe(bytes.length)
  // Into a view with an offset, over old data
  const target = new Uint8Array(bytes.length + 8).fill(0xff).subarray(3)
  expect(C.encodeInto(codec, value, target, { offset: 2 })).toEqual(Result.succeed(bytes.length))
  expect(target.slice(2, 2 + bytes.length)).toEqual(bytes)
  expect([target[1], target[2 + bytes.length]]).toEqual([0xff, 0xff])
  expectSuccess(C.decoder(codec), bytes, value)
  expectSuccess(Compiler.jit(C.decoder(codec)), bytes, value)
}

const int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
const Bytes = Schema.Array(int(0, 255))

const wellFormed = (text: string) => text.replace(/\p{Surrogate}/gu, "")

const integers = {
  u8: 8,
  i8: 8,
  beU16: 16,
  leU16: 16,
  beI16: 16,
  leI16: 16,
  beU24: 24,
  leU24: 24,
  beI24: 24,
  leI24: 24,
  beU32: 32,
  leU32: 32,
  beI32: 32,
  leI32: 32
} as const
const bigints = {
  beU64: 64,
  leU64: 64,
  beI64: 64,
  leI64: 64,
  beU128: 128,
  leU128: 128,
  beI128: 128,
  leI128: 128
} as const

const limits = (name: string, bits: number): readonly [min: bigint, max: bigint] =>
  /i/i.test(name) ? [-(2n ** BigInt(bits - 1)), 2n ** BigInt(bits - 1) - 1n] : [0n, 2n ** BigInt(bits) - 1n]

describe("numbers", () => {
  Record.keys(integers).forEach((name) => {
    const [least, most] = limits(name, integers[name])
    const min = Number(least)
    const max = Number(most)
    it.prop(`${name} writes what Binary.${name} reads`, { n: int(min, max) }, ({ n: count }) => {
      expectRoundTrip(C[name], count)
      expectSuccess(Binary[name], encoded(C[name], count), count)
    })

    it(`${name} checks its range`, () => {
      expectRoundTrip(C[name], min)
      expectRoundTrip(C[name], max)
      ;[min - 1, max + 1, 0.5, Number.NaN, Number.POSITIVE_INFINITY].forEach((count) =>
        expectError(C[name], count, `expected an integer from ${min} to ${max}, got ${count}`)
      )
    })
  })

  Record.keys(bigints).forEach((name) => {
    const [minimum, maximum] = limits(name, bigints[name])
    const bigInt = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum, maximum }))
    it.prop(`${name} writes what Binary.${name} reads`, { n: bigInt }, ({ n: count }) => {
      expectRoundTrip(C[name], count)
      expectSuccess(Binary[name], encoded(C[name], count), count)
    })

    it(`${name} checks its range`, () => {
      expectRoundTrip(C[name], minimum)
      expectRoundTrip(C[name], maximum)
      ;[minimum - 1n, maximum + 1n].forEach((count) =>
        expectError(C[name], count, `expected a bigint from ${minimum} to ${maximum}, got ${count}n`)
      )
    })
  })

  it.prop("floats write what Binary reads", { n: Schema.Number }, ({ n: count }) => {
    ;(["beF64", "leF64"] as const).forEach((name) => {
      expectRoundTrip(C[name], count)
      expectSuccess(Binary[name], encoded(C[name], count), count)
    })
    const single = Math.fround(count)
    ;(["beF32", "leF32"] as const).forEach((name) => {
      expectRoundTrip(C[name], single)
      expectSuccess(Binary[name], encoded(C[name], single), single)
    })
  })

  it("f32 rounds, but not to infinity", () => {
    const largest = 2 ** 128 - 2 ** 104
    expectRoundTrip(C.beF32, largest)
    expectRoundTrip(C.beF32, Number.NEGATIVE_INFINITY)
    // The last double that rounds down to the largest f32, and the first that doesn't
    const limit = largest + 2 ** 103
    expectSuccess(Binary.beF32, encoded(C.beF32, limit - 2 ** 75), largest)
    expect(Math.fround(limit)).toBe(Number.POSITIVE_INFINITY)
    expectError(C.beF32, limit, `expected a number in the range of an f32, got ${limit}`)
  })

  it("takes the byte order at run time", () => {
    expect(encoded(C.u16("big"), 1)).toEqual(callback(0, 1))
    expect(encoded(C.u16("little"), 1)).toEqual(callback(1, 0))
    expect(encoded(C.u16("native"), 1)).toEqual(new Uint8Array(new Uint16Array([1]).buffer))
  })
})

describe("bytes and text", () => {
  it.prop("round trip", { bytes: Bytes, text: Schema.String }, ({ bytes, text }) => {
    const data = callback(...bytes)
    expectRoundTrip(C.bytes(data.length), data)
    expectRoundTrip(C.rest, data)
    expectRoundTrip(C.literal(data), data)
    expectRoundTrip(C.utf8, wellFormed(text))
  })

  it("text keeps a byte order mark, and rejects what UTF-8 cannot hold", () => {
    expectRoundTrip(C.utf8, "\ufeffé€😀")
    expectError(C.utf8, "a\ud83d", "expected well-formed text, got a string with an unpaired surrogate")
    expectFailure(C.decoder(C.utf8), callback(0xff))
  })

  it("checks lengths and literals", () => {
    expectError(C.bytes(2), callback(1), "expected 2 bytes, got 1 byte")
    expectError(C.literal(callback(1, 2)), callback(1, 3), 'expected b"\\x01\\x02", got 2 bytes')
    expectFailure(C.decoder(C.literal(callback(1, 2))), callback(1, 3))
  })
})

/** A number as the bytes that add up to it: a prefix whose size depends on its value. */
const sumOf = C.transform({
  decode: (ns: ReadonlyArray<number>) => ns.reduce((sum, count) => sum + count, 0),
  encode: (count: number): ReadonlyArray<number> => [
    ...Array.from({ length: Math.floor(count / 255) }, () => 255),
    count % 255
  ]
})

const Packet = C.struct({
  magic: C.literal(callback(0xca, 0xfe)),
  flags: C.bits({ version: 3, isUrgent: "bool", window: 53, tail: 2 }),
  origin: C.tuple(C.beI16, C.leI16),
  names: C.array(C.u8, C.lengthPrefixed(C.beU16, C.utf8)),
  triple: C.array(3, C.leU24),
  body: C.lengthPrefixed(C.leU32, C.struct({ kind: C.u8, data: C.rest }))
})

const packet: C.BinaryCodec.Type<typeof Packet> = {
  magic: callback(0xca, 0xfe),
  flags: { version: 5, isUrgent: true, window: 2 ** 53 - 1, tail: 1 },
  origin: [1, -2],
  names: ["a", "é"],
  triple: [1, 2, 3],
  body: { kind: 9, data: callback(7) }
}

describe("combinators", () => {
  it.prop(
    "round trip nested values",
    {
      flags: Schema.Struct({
        version: int(0, 7),
        isUrgent: Schema.Boolean,
        window: int(0, 2 ** 53 - 1),
        tail: int(0, 3)
      }),
      origin: Schema.Tuple([int(-(2 ** 15), 2 ** 15 - 1), int(-(2 ** 15), 2 ** 15 - 1)]),
      names: Schema.Array(Schema.String),
      triple: Schema.Tuple([int(0, 2 ** 24 - 1), int(0, 2 ** 24 - 1), int(0, 2 ** 24 - 1)]),
      kind: int(0, 255),
      data: Bytes
    },
    ({ data, flags, kind, names, origin, triple }) =>
      expectRoundTrip(Packet, {
        magic: callback(0xca, 0xfe),
        flags,
        origin,
        names: names.map(wellFormed),
        triple,
        body: { kind, data: callback(...data) }
      })
  )

  it("lays bits out most significant first, padding the last byte", () => {
    expect(encoded(C.bits({ a: 1, b: 10, c: "bool" }), { a: 1, b: 0b1000000001, c: true })).toEqual(
      callback(0b11000000, 0b00110000)
    )
  })

  it("grows past its first buffer", () => {
    expectRoundTrip(
      C.array(C.beU16, C.beU32),
      Array.from({ length: 1000 }, (_, index) => index)
    )
  })

  it("lengthPrefixed takes a length of any size", () => {
    const text = C.lengthPrefixed(C.array(C.u8, C.u8).pipe(sumOf), C.utf8)
    expectRoundTrip(text, "x".repeat(300))
    expectError(
      C.lengthPrefixed(C.array(C.u8, C.u8).pipe(sumOf), C.struct({ n: C.u8 })),
      { n: 256 },
      "n: expected an integer from 0 to 255, got 256"
    )
  })

  it("lengthPrefixed data must fill its length", () => {
    const codec = C.lengthPrefixed(C.u8, C.u8)
    expect(expectFailure(C.decoder(codec), callback(2, 1, 9)).offset).toBe(2)
    expectFailure(C.decoder(codec), callback(1))
  })

  it("reports where a value does not fit", () => {
    const result = C.encode(Packet, { ...packet, triple: [1, 2, -3] })
    expect(Result.isFailure(result) && result.failure.path).toEqual(["triple", 2])
    expectError(Packet, { ...packet, triple: [1, 2] }, "triple: expected an array of 3, got an array of 2")
    expectError(
      Packet,
      { ...packet, flags: { ...packet.flags, version: 8 } },
      "flags.version: expected an integer from 0 to 7, got 8"
    )
    expectError(
      Packet,
      { ...packet, body: { kind: 256, data: callback() } },
      "body.kind: expected an integer from 0 to 255, got 256"
    )
  })

  it("reports a length or count too large for its prefix", () => {
    expectError(
      C.struct({ name: C.lengthPrefixed(C.u8, C.utf8) }),
      { name: "x".repeat(256) },
      "name: cannot write the length 256: expected an integer from 0 to 255, got 256"
    )
    expectError(
      C.array(C.u8, C.u8),
      Array.from({ length: 256 }, () => 0),
      "cannot write the count 256: expected an integer from 0 to 255, got 256"
    )
  })

  it("rejects codecs that could not read back what they write", () => {
    const last = "must come last, or be inside lengthPrefixed"
    expect(() => C.struct({ name: C.utf8, n: C.u8 })).toThrow(last)
    expect(() => C.tuple(C.struct({ data: C.rest }), C.u8)).toThrow(last)
    expect(() => C.array(2, C.rest)).toThrow(last)
    expect(() => C.array(2, C.bytes(0))).toThrow("the item has no size")
    expect(() => C.array(-1, C.u8)).toThrow("invalid count")
    expect(() => C.bits({ wide: 54 })).toThrow(RangeError)
  })
})

describe("running", () => {
  it("encodeInto fails when the target is too small", () => {
    const target = new Uint8Array(4)
    expect(C.encodeInto(C.beU32, 1, target)).toEqual(Result.succeed(4))
    const result = C.encodeInto(C.tuple(C.u8, C.beU32), [1, 2], target)
    expect(Result.isFailure(result) && result.failure.message).toBe("[1]: the target has no room for 4 more bytes")
    expect(() => C.encodeInto(C.u8, 1, target, { offset: -1 })).toThrow("invalid offset")
  })

  it.effect("decodes a stream of values", () =>
    Effect.gen(function* () {
      const bytes = encoded(Packet, packet)
      const chunks = Array.from({ length: bytes.length * 2 }, (_, index) =>
        bytes.slice(index % bytes.length, (index % bytes.length) + 1)
      )
      const values = yield* Stream.fromIterable(chunks).pipe(
        ParserStream.parseMany(C.decoder(Packet)),
        Stream.runCollect
      )
      expect(values).toEqual([packet, packet])
    })
  )

  it("toSchema decodes and encodes, and checks both", () => {
    const schema = C.toSchema(Packet)
    const bytes = encoded(Packet, packet)
    expect(Schema.decodeSync(schema)(bytes)).toEqual(packet)
    expect(Schema.encodeSync(schema)(packet)).toEqual(bytes)
    expect(() => Schema.decodeSync(schema)(callback(0))).toThrow("Parse error")
    // The type side is unchecked, so values of any type reach the encoder
    const encodeUnknown = Schema.encodeUnknownSync(schema)
    expect(() => encodeUnknown(null)).toThrow("expected an object, got null")
    expect(() => encodeUnknown({ ...packet, names: "a" })).toThrow("names: expected an array, got a string")
    expect(() => encodeUnknown({ ...packet, body: { kind: 1 } })).toThrow("body.data: expected bytes, got undefined")
  })

  it("Parser.parse needs the whole input, Parser.repeat reads many", () => {
    expectFailure(C.decoder(C.u8), callback(1, 2))
    expectSuccess(Parser.repeat(C.decoder(C.beU16)), callback(0, 1, 0, 2), [1, 2])
  })
})

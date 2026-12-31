/**
 * The WebAssembly compiler: scans the input in WebAssembly, then builds the
 * value in JavaScript (see `docs/ARCHITECTURE.md`, "Compiled parsers").
 *
 * A parse runs in two passes over one description of the grammar:
 *
 * 1. **Scan.** Generated WebAssembly matches the input, which is copied into
 *    linear memory, with the same control flow as the JIT (labelled blocks
 *    for failure, a function per rule, `state.mode` as a global). Where a
 *    value is used, it appends what the value needs to a _trace_ in linear
 *    memory: slice bounds, which branch or case matched, repetition counts,
 *    floats. When it backtracks it rewinds the trace with the cursor, so the
 *    trace only describes the successful parse.
 * 2. **Build.** A JavaScript function generated for the grammar reads the
 *    trace in order and builds the value, with the same callbacks and the
 *    same object shapes as the JIT, without scanning anything.
 *
 * Parsers with no native form are _islands_: the scan calls back into
 * JavaScript, which runs their JIT-compiled step on the shared state, and the
 * trace records the index of their value. Streaming (resumable) builds,
 * array input, and environments without `WebAssembly` or `new Function` use
 * the JIT.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type { Encoding } from "../../Encoding.js"
import { Fail, State } from "../../Input.js"
import type { Node, NodeOf, ParserLike } from "../node.js"
import { addEntry, flushEntries, fromEntries, isPlainKey } from "../entries.js"
import { labelOf, nodeOf } from "../node.js"
import { floatTexts, toFloat } from "../numbers.js"
import { charOf, fastLimit, latin1, string, utf16be, utf16le, utf8 } from "../text.js"
import type { Fallback, Step } from "./closure.js"
import { backend as jitBackend, jitSupported } from "./jit.js"
import { buildsEntries, isDiagnostic, pairOf } from "./entries.js"
import { countInlined, countRefs, isLeaf, isLetter, isSmall, lowerAscii, selectorOf } from "./graph.js"
import type { Backend, Compiled } from "./registry.js"
import type { CharSet } from "./sets.js"
import { kindOfEncoding, TableSize, textSet, tokenSet } from "./sets.js"
import type { Label } from "./wasmAsm.js"
import { Body, encodeModule, F64, I32, Op, Simd } from "./wasmAsm.js"

import { at as arrayAt, outOfBounds } from "../array.js"
// -----------------------------------------------------------------------------
// Layout
// -----------------------------------------------------------------------------

/** The encoding of a token node: `undefined` for `Token` / `Ascii`, as in `internal/node.ts`. */
type Enc = NodeOf<"Any">["encoding"]

/** Globals. `F` holds the float of the latest scan, the others are `i32`. */
const group = { mode: 0, end: 1, len: 2, tp: 3, tlim: 4, nv: 5, w: 6, f: 7 } as const

/** Imported functions. */
const Imp = { island: 0, grow: 1, test: 2, float: 3, check: 4 } as const
const importCount = 5

/**
 * Function types: rules and decoders `(i32) -> i32`, imports and helpers of
 * two arguments `(i32, i32) -> i32`, `grow` `() -> i32`, `float` `(i32, i32) -> f64`,
 * `start` `(i32 × 5) -> i32`.
 */
const Ty = { rule: 0, pair: 1, grow: 2, toF64: 3, start: 4 } as const

/** Linear memory: membership tables from 0, powers of ten, then the input, then the trace. */
const TablesEnd = 61440
const Pow10 = 61440
/** The string cache (see `intern`): `StringSlots` slots of a version, a length and `MaxInterned` units. */
const Strings = 65536
const StringSlots = 1024
const MaxInterned = 16
const SlotBytes = 8 + 2 * MaxInterned
const Input = 131072
const PageSize = 65536
/** Headroom kept free above the trace limit: more than the writes between two checks. */
const Slack = 65536
/** Trace words a function may write past the last check that dominates them (see `put`). */
const MaxWrites = 4096

/** Bytes left after the cursor beyond which a driver's parse of the same buffer runs the JIT (see `run`). */
const LargeRest = 4096
/**
 * The most linear memory a module is grown to: 2 GiB. Every offset into the
 * memory, the trace's included, is then a non-negative `i32`. A parse that
 * would need more (its input copied, and four to seven times as much of
 * trace), or whose `memory.grow` the engine refuses, runs on the JIT, which
 * needs neither.
 */
const MaxMemory = 2 ** 31
/**
 * The limits a module's memory is held to. A record, not constants, so the
 * tests can lower them: the paths at the 2 GiB cap are otherwise reachable
 * only by allocating gigabytes.
 */
export const limits = { maxMemory: MaxMemory }

/**
 * How many pages to grow a memory of `have` bytes by so that it holds at
 * least `bytes`, doubling it when that is more (so growth is amortized) but
 * never past `max`: 0 when it already does, -1 when `bytes` is more than
 * `max`. Plain arithmetic on doubles: none of it wraps at 2^31.
 */
export const pagesToGrow = (have: number, bytes: number, max: number): number => {
  if (have >= bytes) return 0
  if (bytes > max) return -1
  return Math.ceil((Math.min(Math.max(bytes, have * 2), max) - have) / PageSize)
}

/** Where a parse's trace starts, and the memory the parse reserves before it starts (see {@link layout}). */
export interface Layout {
  readonly traceStart: number
  readonly reserve: number
}

/**
 * Where a parse's trace starts, after the input's bytes (2 per unit of a
 * string), aligned to 16, and how much memory the parse reserves before it
 * starts: the trace's first allocation, or for a string the staging area
 * its UTF-8 and widening list need (3 + 4 bytes per unit at most). Computed
 * without bitwise operators, which would wrap an input near 2^31 bytes to a
 * negative offset that "fits".
 */
export const layout = (units: number, kind: 0 | 1): Layout => {
  const inputBytes = kind === 0 ? 2 * units : units
  const traceStart = Math.ceil((Input + inputBytes) / 16) * 16
  return { traceStart, reserve: traceStart + Math.max(Slack * 4, inputBytes * 4, kind === 0 ? 7 * units + 16 : 0) }
}
/**
 * Above this much linear memory after a parse (128 MiB), the module is
 * given a new memory: `WebAssembly.Memory` never shrinks, so one large
 * input would otherwise hold five to ten times its size for the life of
 * the process, per compiled parser and input kind.
 */
const ReleaseAbove = 128 * 1024 * 1024
/** What `grow` throws when the trace cannot grow: the parse starts again on the JIT. */
class MemoryExhausted {}
/**
 * A repetition bound as the `i32` it is compared with, unsigned. A count
 * never reaches 2^32 - 1 (the input is in a 32-bit memory), so a larger
 * minimum is one that cannot be met, and a larger maximum is none at all
 * (see `unbounded`); written as given, it was truncated to its low 32 bits.
 */
const bound = (count: number): number => (count >= 0xffffffff ? 0xffffffff : count)
/** Whether a maximum can never be reached by a count (see {@link bound}). */
const unbounded = (max: number): boolean => max >= 0xffffffff

/** The most literals a compiled `takeUntilAny` checks at each candidate; more are searched in JavaScript. */
const MaxUntil = 64

/** The most leading bytes of each literal a SIMD search tests at once. */
const MaxPositions = 3

/** Teddy's buckets: one bit each in a nibble table's bytes. */
const Buckets = 8

/** For each low nibble, the high nibbles `from` to `from + 7` of the bytes `set` accepts, as bits from 0. */
/** Whether `set` accepts any byte. */
const accepts = (set: Membership): boolean =>
  globalThis.Array.from({ length: 256 }, (_, index) => (set.cs.table[index] === 1) !== set.negate).some((ok) => ok)

const nibbleTable = (set: Membership, from: number): Array<number> => {
  const table = new globalThis.Array<number>(16).fill(0)
  for (let code = from << 4; code < (from + 8) << 4; code++) {
    if ((set.cs.table[code] === 1) !== set.negate)
      table[code & 15] = (table[code & 15] ?? 0) | (1 << ((code >> 4) - from))
  }
  return table
}

/** The most rejected bytes a vectorised `takeWhile` compares with one by one. */
const MaxStops = 3

/** For a high nibble `h` from 8 up, bit `h - 8`; none below. */
const UpperNibbleBits: ReadonlyArray<number> = [0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 4, 8, 16, 32, 64, 128]

/** For a high nibble `h`, bit `h` below 8 (ASCII), none above. */
const HighNibbleBits: ReadonlyArray<number> = [1, 2, 4, 8, 16, 32, 64, 128, 0, 0, 0, 0, 0, 0, 0, 0]

const Zeros: ReadonlyArray<number> = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
const LowNibbles: ReadonlyArray<number> = [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15]

/**
 * Teddy's tables for the first `size` bytes of `literals`: for each position,
 * the low- and high-nibble tables, literal `i` in bucket `i % 8`.
 */
const teddyTables = (literals: ReadonlyArray<Uint8Array>, size: number): Array<[Array<number>, Array<number>]> =>
  globalThis.Array.from({ length: size }, (_, innerIndex) => {
    const lo = new globalThis.Array<number>(16).fill(0)
    const hi = new globalThis.Array<number>(16).fill(0)
    literals.forEach((lit, index) => {
      const byte = lit[innerIndex] ?? 0
      const bit = 1 << (index % Buckets)
      lo[byte & 15] = (lo[byte & 15] ?? 0) | bit
      hi[byte >> 4] = (hi[byte >> 4] ?? 0) | bit
    })
    return [lo, hi]
  })

/**
 * The bytes of literal units (`width` bytes each, little-endian), and the
 * 0x20 to OR into each byte of a caseless letter, which `bytes` holds in
 * lower case.
 */
const unitBytes = (codes: ReadonlyArray<number>, caseless: boolean, width: number) => {
  const bytes: Array<number> = []
  const fold: Array<number> = []
  for (const code of codes) {
    const letter = caseless && isLetter(code)
    const unit = letter ? lowerAscii(code) : code
    for (let position = 0; position < width; position++) {
      bytes.push((unit >> (8 * position)) & 0xff)
      fold.push(letter && position === 0 ? 0x20 : 0)
    }
  }
  return { bytes, fold }
}

/** The widest load, of 16 (with SIMD), 8, 4, 2 or 1 bytes, that `left` bytes fill. */
const chunkSize = (left: number): number => {
  if (left >= 16 && simd()) return 16
  return [8, 4, 2].find((count) => left >= count) ?? 1
}

/**
 * With an address on the stack, pushes whether the 1, 2, 4, 8 or 16 bytes
 * at it (plus `offset`), ORed with `fold`, differ from `bytes`.
 */
const compareChunk = (body: Body, bytes: ReadonlyArray<number>, fold: ReadonlyArray<number>, offset: number): void => {
  const count = bytes.length
  const folds = fold.some((value) => value !== 0)
  if (count === 16) {
    body.simd(Simd.v128Load, 0, offset)
    if (folds) body.v128(fold).simd(Simd.v128Or)
    body.v128(bytes).simd(Simd.i8x16Eq).simd(Simd.i8x16AllTrue).op(Op.i32Eqz)
  } else if (count === 8) {
    body.mem(Op.i64Load, 0, offset)
    if (folds) body.i64(littleEndian(fold, 0, 8)).op(Op.i64Or)
    body.i64(littleEndian(bytes, 0, 8)).op(Op.i64Ne)
  } else {
    body.mem(count === 4 ? Op.i32Load : count === 2 ? Op.i32Load16U : Op.i32Load8U, 0, offset)
    if (folds) body.i32(Number(littleEndian(fold, 0, count))).op(Op.i32Or)
    body.i32(Number(BigInt.asIntN(32, littleEndian(bytes, 0, count)))).op(Op.i32Ne)
  }
}

/** `count` bytes from `bytes[i]` as a little-endian integer (as a load reads them). */
const littleEndian = (bytes: ReadonlyArray<number>, index: number, count: number): bigint => {
  let value = 0n
  for (let position = count - 1; position >= 0; position--) value = (value << 8n) | BigInt(bytes[index + position] ?? 0)
  return BigInt.asIntN(64, value)
}

/** Values of `G.mode`. */
const Backtrack = 0
const Cut = 1

/** Whether the scan decodes an encoding itself. */
const isBuiltin = (enc: Encoding<any>): boolean =>
  enc === string || enc === utf8 || enc === utf16le || enc === utf16be || enc === latin1

// -----------------------------------------------------------------------------
// Code units
// -----------------------------------------------------------------------------

/**
 * How the scan reads one code point: `fast` units are whole code points
 * read inline, `width` input units long; the others are decoded by the
 * helper function `decode`, which leaves the width in `G.w`.
 */
interface Reader {
  readonly width: number
  readonly fast: number
  /** Pushes a test that a whole unit starts at local `pos`. */
  readonly guard: (b: Body, pos: number) => void
  /** Pushes the unit at local `pos`. */
  readonly unit: (b: Body, pos: number) => void
  readonly decode: number
}

/** A token set being tested: the set, whether it is negated, and the local holding the code point. */
interface Membership {
  readonly cs: CharSet
  readonly negate: boolean
  readonly c: number
}

/** The locals of an `escaped` (see `WasmCompiler.escaped`). */
interface EscapedLocals {
  readonly r: Option.Option<Reader>
  /** Whether its value is built from pieces: segments and escapes. */
  readonly pieces: boolean
  /** Whether a string of one segment is interned. */
  readonly internsWhole: boolean
  readonly start: number
  readonly seg: number
  readonly ok: number
  readonly ts: number
  readonly count: number
  readonly pieceStart: number
  readonly slot: number
  /** The builder variable of a piece. */
  readonly x: string
}

/**
 * Where code is generated: the parser, the builder variable of its value
 * (`""` when the value is unused), the function body, the label of its
 * failure, the builder function's variables and the depth of inlining.
 */
interface Site {
  readonly p: ParserLike
  readonly out: string
  readonly b: Body
  readonly fail: Label
  readonly bf: Vars
  readonly d: number
}

/** Pushes the code point of the surrogate pair in locals `hi` and `lo`. */
const pair = (body: Body, hi: number, lo: number): void => {
  body.get(hi).i32(0xd800).op(Op.i32Sub).i32(10).op(Op.i32Shl)
  body.get(lo).i32(0xdc00).op(Op.i32Sub).op(Op.i32Add).i32(0x10000).op(Op.i32Add)
}

/** Whether every key of a record of cases is one unit below `size` (a byte, as a numeric key, for `bytes`). */
const closedKeys = (keys: ReadonlyArray<PropertyKey>, size: number, bytes: boolean): boolean =>
  keys.every(
    (key) =>
      Predicate.isString(key) &&
      (bytes ? /^\d+$/.test(key) && Number(key) < size : key.length === 1 && key.charCodeAt(0) < size)
  )

/** Per builder function: its variables. */
class Vars {
  readonly names: Array<string> = []
}

/** A repetition's element: generates it, and returns the builder code that adds it to the result. */
type Element = (b: Body, fail: Label, bf: Vars) => string

const modeOf = (mode: string): number => (mode === "Cut" ? Cut : mode === "Backtrack" ? Backtrack : 2)

/** The inclusive runs of accepted code points of a set, when its ranges are known. */
const acceptedRuns = (cs: CharSet, negate: boolean, max: number): Option.Option<Array<[number, number]>> => {
  if (cs.ranges === undefined) return Option.none()
  const runs: Array<[number, number]> = []
  for (const [first, second] of cs.ranges) if (first <= max) runs.push([first, Math.min(second, max)])
  if (!negate) return Option.some(runs)
  const out: Array<[number, number]> = []
  let next = 0
  for (const [first, second] of runs) {
    if (first > next) out.push([next, first - 1])
    next = second + 1
  }
  if (next <= max) out.push([next, max])
  return Option.some(out)
}

let simdChecked = false
let simdSupported = false

/**
 * Whether WebAssembly SIMD is available, for the widener of strings (checked
 * once): a module of one `v128` load validates.
 */
const simd = (): boolean => {
  if (!simdChecked) {
    simdChecked = true
    simdSupported = validates((probe) => probe.get(0).simd(Simd.v128Load, 0, 0).simd(Simd.i8x16Bitmask))
  }
  return simdSupported
}

let relaxedChecked = false
let relaxedSupported = false

/**
 * Whether relaxed SIMD is available (checked once): its `relaxed_swizzle`
 * is `swizzle` without the fix-up for indices from 16 up, which the nibble
 * lookups never pass.
 */
const relaxed = (): boolean => {
  if (!relaxedChecked) {
    relaxedChecked = true
    relaxedSupported =
      simd() &&
      validates((probe) =>
        probe
          .get(0)
          .simd(Simd.v128Load, 0, 0)
          .get(0)
          .simd(Simd.v128Load, 0, 0)
          .simd(Simd.i8x16RelaxedSwizzle)
          .simd(Simd.i8x16Bitmask)
      )
  }
  return relaxedSupported
}

/** Pushes a swizzle of a table by nibbles (indices below 16): relaxed where it validates. */
const nibbleSwizzle = (body: Body): void => {
  body.simd(relaxed() ? Simd.i8x16RelaxedSwizzle : Simd.i8x16Swizzle)
}

/** Whether a module of one function `(i32) -> i32` with the body `write` writes validates. */
const validates = (write: (probe: Body) => void): boolean => {
  const probe = new Body(1)
  write(probe)
  const bytes = encodeModule({
    types: [{ params: [I32], results: [I32] }],
    imports: [],
    memoryPages: 1,
    functions: [[0, probe]],
    globals: [],
    exports: [],
    data: []
  })
  return WebAssembly.validate(bytes)
}

/** Whether a builder is available: it is generated with `new Function`. */
const supported = (): boolean => Predicate.isObject(globalThis.WebAssembly) && jitSupported()

// -----------------------------------------------------------------------------
// The compiler
// -----------------------------------------------------------------------------

class WasmCompiler {
  readonly functions: Array<[number, Body]> = []
  readonly builders: Array<string> = []
  readonly constants: Array<unknown> = []
  readonly islands: Array<{ readonly parser: ParserLike; readonly used: boolean }> = []
  readonly fallbacks: Array<Fallback> = []
  readonly tables: Array<Uint8Array> = []
  readonly tests: Array<(c: number) => number> = []
  // Keyed by identity: parsers and encodings are compared as objects, never structurally
  private readonly rules: readonly [WeakMap<ParserLike, number>, WeakMap<ParserLike, number>] = [
    new WeakMap(),
    new WeakMap()
  ]
  private readonly pending: Array<readonly [ParserLike, boolean, number]> = []
  private refs = new WeakMap<ParserLike, number>()
  /** How many parsers have been inlined (see `countInlined`). */
  private inlined = 0
  private readonly decoders = new WeakMap<Encoding<any>, number>()
  private readonly floatScanners = new WeakMap<Encoding<any>, number>()
  /** The float scanner of `Token` / `Ascii` text, which has no encoding. */
  private tokenFloatScanner = -1
  private next = 0

  constructor(readonly kind: 0 | 1) {}

  /** Counts the distinct parents of each parser. */
  countRefs(root: ParserLike): void {
    this.refs = countRefs(root)
  }

  /** A constant of the builder, `C[i]`; the same value (by `Object.is`) is stored once. */
  const<T>(value: T): string {
    let index = this.constants.findIndex((constant) => Object.is(constant, value))
    if (index < 0) index = this.constants.push(value) - 1
    return `C[${index}]`
  }

  /** A JavaScript literal for simple values, otherwise a constant. */
  lit<T>(value: T): string {
    if (value === undefined) return "void 0"
    if (value === null || Predicate.isBoolean(value)) return String(value)
    if (Predicate.isNumber(value) && Number.isFinite(value) && !Object.is(value, -0)) return String(value)
    return this.const(value)
  }

  v(bf: Vars): string {
    const name = `v${this.next++}`
    bf.names.push(name)
    return name
  }

  /** Reserves a function index; its body is filled in later. */
  private reserve(type: number, params = 1): [number, Body] {
    const body = new Body(params)
    this.functions.push([type, body])
    return [importCount + this.functions.length - 1, body]
  }

  /** The function of a rule, generating it later if new. With `used`, it has a builder `b<index>`. */
  rule(parserLike: ParserLike, used: boolean): number {
    const rules = this.rules[used ? 1 : 0]
    const known = rules.get(parserLike)
    if (known !== undefined) return known
    const [index] = this.reserve(Ty.rule)
    rules.set(parserLike, index)
    this.pending.push([parserLike, used, index])
    return index
  }

  /** Generates the pending rules (and the rules they use). */
  flush(): void {
    for (let shiftResult = this.pending.shift(); shiftResult !== undefined; shiftResult = this.pending.shift()) {
      const [parserLike, used, index] = shiftResult
      const body = (this.functions[index - importCount] ?? outOfBounds(index - importCount))[1]
      const bf = new Vars()
      const out = used ? this.v(bf) : ""
      // The trace pointer lives in a local, written back before calls and on success
      body.tp = body.local()
      body.gget(group.tp).set(body.tp)
      // So is the end of the input, which never changes during a parse
      body.endLocal = body.local()
      body.gget(group.end).set(body.endLocal)
      this.check(body)
      body.writes = 0
      let built = ""
      body.block((fail) => {
        built = this.inline(parserLike, out, body, fail, bf, 0)
        body.get(body.tp).gset(group.tp)
        body.get(0).op(Op.return)
      })
      body.i32(-1)
      if (used) {
        this.builders.push(
          `function b${index}(i){${Array.isArrayNonEmpty(bf.names) ? `let ${bf.names.join(",")};` : ""}${built}N=i;return ${out}}`
        )
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers for generated code
  // ---------------------------------------------------------------------------

  /** Fails with a mode. */
  private failWith(body: Body, fail: Label, mode: number): void {
    body.i32(mode).gset(group.mode).br(fail)
  }

  /** Fails with `Backtrack` when the `i32` at the top of the stack is true. */
  private failIf(body: Body, fail: Label): void {
    body.if(() => this.failWith(body, fail, Backtrack))
  }

  /** Propagates a failure unless its mode is `Backtrack`. */
  private unlessBacktrack(body: Body, fail: Label): void {
    body.gget(group.mode).brIf(fail)
  }

  /** Pushes the input unit at local `pos` plus `delta` units. */
  load(body: Body, pos: number, delta = 0): void {
    if (this.kind === 0)
      body
        .get(pos)
        .i32(1)
        .op(Op.i32Shl)
        .mem(Op.i32Load16U, 1, Input + 2 * delta)
    else body.get(pos).mem(Op.i32Load8U, 0, Input + delta)
  }

  /** Pushes the end of the input: from a local in rule functions, from the global in helpers. */
  private end(body: Body): Body {
    return body.endLocal >= 0 ? body.get(body.endLocal) : body.gget(group.end)
  }

  /** Pushes `p >= E`. */
  private atEnd(body: Body, pos: number): void {
    this.end(body.get(pos)).op(Op.i32GeU)
  }

  /** `p += n`. */
  private advance(body: Body, count: number): void {
    body.get(0).i32(count).op(Op.i32Add).set(0)
  }

  /** Saves the cursor and the trace pointer. */
  private save(body: Body): [number, number] {
    const firstLocalValue = body.local()
    const secondLocalValue = body.local()
    body.get(0).set(firstLocalValue).get(body.tp).set(secondLocalValue)
    return [firstLocalValue, secondLocalValue]
  }

  /** Restores a saved cursor and trace pointer. */
  private restore(body: Body, [point, time]: [number, number]): void {
    body.get(point).set(0).get(time).set(body.tp)
  }

  /** Grows the trace if it is past its limit. */
  private check(body: Body): void {
    body.get(body.tp).gget(group.tlim).op(Op.i32GtU)
    body.if(() => body.call(Imp.grow).gset(group.tlim))
  }

  /**
   * Appends words to the trace. Every function and loop iteration starts
   * with a check, and the limit keeps `Slack` bytes free, so a check is
   * only written here once a function wrote `MaxWrites` words since one.
   */
  put(body: Body, words: ReadonlyArray<() => void>): void {
    body.writes += words.length
    if (body.writes > MaxWrites) this.check(body)
    words.forEach((push, index) => {
      body.get(body.tp)
      push()
      body.mem(Op.i32Store, 2, 4 * index)
    })
    body
      .get(body.tp)
      .i32(4 * words.length)
      .op(Op.i32Add)
      .set(body.tp)
  }

  /** Reserves a trace word, returning a local holding its address. */
  private slot(body: Body): number {
    const localValue = body.local()
    body.get(body.tp).set(localValue)
    this.put(body, [() => body.i32(0)])
    return localValue
  }

  /** Appends the `f64` in `G.f` to the trace, aligned to 8 bytes. */
  private putF64(body: Body): void {
    body.writes += 4
    if (body.writes > MaxWrites) this.check(body)
    body.get(body.tp).i32(7).op(Op.i32Add).i32(-8).op(Op.i32And).set(body.tp)
    body.get(body.tp).gget(group.f).mem(Op.f64Store, 3, 0)
    body.get(body.tp).i32(8).op(Op.i32Add).set(body.tp)
  }

  /** A loop with a trace check at the start of each iteration. */
  private loop(other: Body, body: (again: Label) => void): void {
    const before = other.writes
    other.loop((again) => {
      this.check(other)
      other.writes = 0
      body(again)
    })
    other.writes += before
  }

  /** Builder code reading the next trace word. */
  private static word = "T[i++]"

  // ---------------------------------------------------------------------------
  // Islands
  // ---------------------------------------------------------------------------

  /**
   * Runs `parserLike`'s JIT-compiled step on the shared state. With `out`, its value
   * is kept by JavaScript and the trace records its index.
   */
  island(parserLike: ParserLike, out: string, body: Body, fail: Label, reason: string): string {
    const id = this.islands.length
    this.islands.push({ parser: parserLike, used: out !== "" })
    this.fallbacks.push({ name: labelOf(parserLike), tag: nodeOf(parserLike)._tag, reason })
    const localValue = body.local()
    body.i32(id).get(0).call(Imp.island).tee(localValue).i32(0).op(Op.i32LtS)
    // -1: Backtrack, -2: Cut
    body.if(() => {
      body.i32(-1).get(localValue).op(Op.i32Sub).gset(group.mode).br(fail)
    })
    body.get(localValue).set(0)
    if (out === "") return ""
    this.put(body, [() => body.gget(group.nv)])
    body.gget(group.nv).i32(1).op(Op.i32Add).gset(group.nv)
    return `${out}=V[${WasmCompiler.word}];`
  }

  /** Builder functions of the value islands, `w<id>`, and what they apply to the value. */
  readonly valueFns: Array<string> = []
  readonly checks: Array<(value: Value) => Value> = []

  /**
   * A callback that needs `self`'s value while scanning (`filter`,
   * `tryMap`, `filterMap`, `tap`): `self` is scanned here, then JavaScript
   * builds its value from its trace (with a builder function of its own) and
   * applies `apply`, which returns the result or `Fail` (a failure with
   * `Backtrack`). The trace of `self` is then replaced by the index of the
   * result.
   */
  private valueIsland(
    self: ParserLike,
    out: string,
    body: Body,
    fail: Label,
    delta: number,
    apply: (value: Value) => Value
  ): string {
    const id = this.valueFns.length
    this.valueFns.push("")
    this.checks.push(apply)
    const ts = body.local()
    body.get(body.tp).set(ts)
    const vars = new Vars()
    const text = this.v(vars)
    const code = this.gen(self, text, body, fail, vars, delta)
    this.valueFns[id] = `function w${id}(i){let ${vars.names.join(",")};${code}return ${text}}`
    body.i32(id).get(ts).call(Imp.check).op(Op.i32Eqz)
    this.failIf(body, fail)
    body.get(ts).set(body.tp)
    // JavaScript kept the result, used or not: count it
    if (out !== "") this.put(body, [() => body.gget(group.nv)])
    body.gget(group.nv).i32(1).op(Op.i32Add).gset(group.nv)
    return out === "" ? "" : `${out}=V[T[i++]];`
  }

  // ---------------------------------------------------------------------------
  // Parsers
  // ---------------------------------------------------------------------------

  call(index: number, out: string, body: Body, fail: Label): string {
    body.get(body.tp).gset(group.tp)
    body.get(0).call(index).tee(0).i32(0).op(Op.i32LtS).brIf(fail)
    body.gget(group.tp).set(body.tp)
    return out === "" ? "" : `${out}=b${index}(i);i=N;`
  }

  /**
   * Scan code for `parserLike`, falling through with `parserLike` advanced, or branching to
   * `fail` with `G.mode` set. With `out`, returns the builder code that
   * reads its trace and sets `out` to its value.
   */
  gen(parserLike: ParserLike, out: string, body: Body, fail: Label, bf: Vars, depth: number): string {
    const node = nodeOf(parserLike)
    if (Predicate.isTagged(node, "Suspend")) return this.call(this.rule(node.resolve(), out !== ""), out, body, fail)
    if (!isLeaf(node) && (((this.refs.get(parserLike) ?? 0) > 1 && !isSmall(parserLike)) || depth > 32)) {
      return this.call(this.rule(parserLike, out !== ""), out, body, fail)
    }
    return this.inline(parserLike, out, body, fail, bf, depth)
  }

  /** Whether the scan reads tokens of this encoding itself. */
  private native(enc: Enc): boolean {
    if (enc === undefined) return true
    return isBuiltin(enc) && kindOfEncoding(enc) === this.kind
  }

  inline(parserLike: ParserLike, out: string, body: Body, fail: Label, bf: Vars, depth: number): string {
    this.inlined = countInlined(this.inlined)
    const node = nodeOf(parserLike)
    const site: Site = { p: parserLike, out, b: body, fail, bf, d: depth + 1 }
    const families: ReadonlyArray<(node: Node, s: Site) => Option.Option<string>> = [
      (value, item) => this.constant(value, item),
      (value, item) => this.slices(value, item),
      (value, item) => this.values(value, item),
      (value, item) => this.control(value, item),
      (value, item) => this.structure(value, item)
    ]
    for (const family of families) {
      const code = family(node, site)
      if (Option.isSome(code)) return code.value
    }
    return this.island(parserLike, out, body, fail, "no WebAssembly form")
  }

  /** `out = value;`, or nothing when the value is unused. */
  private set(site: Site, value: string): string {
    return site.out === "" ? "" : `${site.out}=${value};`
  }

  /** Constants, the end of the input, positions and rules. */
  private constant(node: Node, site: Site): Option.Option<string> {
    const { b: body, fail } = site
    if (Predicate.isTagged(node, "Succeed")) return Option.some(this.set(site, this.lit(node.value)))
    if (Predicate.isTagged(node, "Sync")) return Option.some(this.set(site, `${this.const(node.evaluate)}()`))
    if (Predicate.isTagged(node, "Fail")) {
      this.failWith(body, fail, modeOf(node.mode))
      return Option.some(this.set(site, "void 0"))
    }
    if (Predicate.isTagged(node, "Eof")) {
      this.atEnd(body, 0)
      body.op(Op.i32Eqz)
      this.failIf(body, fail)
      return Option.some(this.set(site, "void 0"))
    }
    if (Predicate.isTagged(node, "Location") || Predicate.isTagged(node, "RestLen")) {
      if (site.out !== "") this.put(body, [() => body.get(0)])
      return Option.some(this.set(site, Predicate.isTagged(node, "Location") ? "T[i++]" : "E-T[i++]"))
    }
    if (Predicate.isTagged(node, "Suspend")) {
      return Option.some(this.call(this.rule(node.resolve(), site.out !== ""), site.out, body, fail))
    }
    if (Predicate.isTagged(node, "Fixed") && this.kind === 1) {
      // `Binary`'s numbers on bytes: the scan checks there are `size` bytes, the builder reads the number
      this.end(body.get(0).i32(node.size).op(Op.i32Add)).op(Op.i32GtU)
      this.failIf(body, fail)
      if (site.out !== "") this.put(body, [() => body.get(0)])
      this.advance(body, node.size)
      return Option.some(this.set(site, `${this.const(node.read)}(I,T[i++],S)`))
    }
    return Option.none()
  }

  /** Tokens, `escaped`, and parsers whose value is the input they consumed. */
  private slices(node: Node, site: Site): Option.Option<string> {
    if (
      Predicate.isTagged(node, "Any") ||
      Predicate.isTagged(node, "OneOf") ||
      Predicate.isTagged(node, "Literal") ||
      Predicate.isTagged(node, "TakeWhile")
    ) {
      return Option.some(this.token(site, node))
    }
    if (Predicate.isTagged(node, "Escaped")) return Option.some(this.escaped(site, node))
    if (Predicate.isTagged(node, "TakeUntil") || Predicate.isTagged(node, "TakeUntilAny")) {
      return Option.some(this.takeUntil(site, node))
    }
    if (Predicate.isTagged(node, "Taken")) {
      if (node.encoding !== undefined) {
        return Option.some(this.island(site.p, site.out, site.b, site.fail, "text slices are validated in JavaScript"))
      }
      return Option.some(
        this.sliceOf(site, node.self, this.kind === 0 ? "I.slice(T[i],T[i+1])" : "I.subarray(T[i],T[i+1])")
      )
    }
    if (Predicate.isTagged(node, "Span")) return Option.some(this.sliceOf(site, node.self, "{start:T[i],end:T[i+1]}"))
    if (Predicate.isTagged(node, "WithTaken") || Predicate.isTagged(node, "WithSpan")) {
      return Option.some(this.withSlice(site, node))
    }
    return Option.none()
  }

  /** `self`, whose value is `value`, an expression of its start and end `T[i]`, `T[i+1]`. */
  private sliceOf(site: Site, self: ParserLike, value: string): string {
    const { b: body } = site
    const st = body.local()
    body.get(0).set(st)
    this.gen(self, "", body, site.fail, site.bf, site.d)
    if (site.out === "") return ""
    this.put(body, [() => body.get(st), () => body.get(0)])
    return `${site.out}=${value};i+=2;`
  }

  /** `withTaken` and `withSpan`: the value of `self` and its slice or span. */
  private withSlice(site: Site, node: NodeOf<"WithTaken"> | NodeOf<"WithSpan">): string {
    const { b: body, out } = site
    if (out === "") return this.gen(node.self, "", body, site.fail, site.bf, site.d)
    const st = body.local()
    body.get(0).set(st)
    this.put(body, [() => body.get(st)])
    const text = this.v(site.bf)
    const start = this.v(site.bf)
    const code = this.gen(node.self, text, body, site.fail, site.bf, site.d)
    this.put(body, [() => body.get(0)])
    const extra = Predicate.isTagged(node, "WithSpan") ? `{start:${start},end:T[i++]}` : `S.slice(${start},T[i++])`
    return `${start}=T[i++];${code}${out}=[${text},${extra}];`
  }

  /** Mapping, and callbacks on values. */
  private values(node: Node, site: Site): Option.Option<string> {
    const { b: body, fail, d: delta } = site
    if (Predicate.isTagged(node, "Map")) return Option.some(this.map(node, site.out, body, fail, site.bf, delta))
    if (Predicate.isTagged(node, "As")) {
      this.gen(node.self, "", body, fail, site.bf, delta)
      return Option.some(this.set(site, this.lit(node.value)))
    }
    if (Predicate.isTagged(node, "Filter")) return Option.some(this.filter(site, node))
    if (Predicate.isTagged(node, "TryMap")) {
      const nodeF = node.f
      return Option.some(
        this.valueIsland(node.self, site.out, body, fail, delta, (value) => Result.getOrElse(nodeF(value), () => Fail))
      )
    }
    if (Predicate.isTagged(node, "MapOrFail"))
      return Option.some(this.valueIsland(node.self, site.out, body, fail, delta, node.f))
    if (Predicate.isTagged(node, "FilterMap")) {
      const nodeF = node.f
      return Option.some(
        this.valueIsland(node.self, site.out, body, fail, delta, (value) => Option.getOrElse(nodeF(value), () => Fail))
      )
    }
    if (Predicate.isTagged(node, "Tap")) {
      const nodeF = node.f
      return Option.some(
        this.valueIsland(node.self, site.out, body, fail, delta, (value) => {
          nodeF(value)
          return value
        })
      )
    }
    return Option.none()
  }

  /** `filter`: on a float, a test of the double; otherwise a value island. */
  private filter(site: Site, node: NodeOf<"Filter">): string {
    const predicate = node.predicate
    if (predicate === Number.isFinite) {
      const code = this.finiteFloat(node.self, site.out, site.b, site.fail, site.bf, site.d)
      if (Option.isSome(code)) return code.value
    }
    return this.valueIsland(node.self, site.out, site.b, site.fail, site.d, (value) =>
      predicate(value) ? value : Fail
    )
  }

  /** Modes, diagnostics and lookahead. */
  private control(node: Node, site: Site): Option.Option<string> {
    const { b: body, fail, out, d: delta } = site
    if (Predicate.isTagged(node, "Mode")) {
      return Option.some(this.withMode(body, node, fail, (bad) => this.gen(node.self, out, body, bad, site.bf, delta)))
    }
    if (isDiagnostic(node)) return Option.some(this.gen(node.self, out, body, fail, site.bf, delta))
    if (Predicate.isTagged(node, "ResumeAfter")) {
      if (out === "") return Option.some(this.gen(node.self, "", body, fail, site.bf, delta))
      const text = this.v(site.bf)
      return Option.some(this.gen(node.self, text, body, fail, site.bf, delta) + `${out}=R.some(${text});`)
    }
    if (Predicate.isTagged(node, "Opt") || Predicate.isTagged(node, "OrElseSucceed"))
      return Option.some(this.opt(site, node))
    if (Predicate.isTagged(node, "Peek")) {
      const st = body.local()
      body.get(0).set(st)
      const code = this.gen(node.self, out, body, fail, site.bf, delta)
      body.get(st).set(0)
      return Option.some(code)
    }
    if (Predicate.isTagged(node, "Not")) return Option.some(this.not(site, node))
    return Option.none()
  }

  /**
   * Runs `body`, which branches to the label it is given on failure; then
   * `failed` runs, and may fall through to the code after both.
   */
  private attempt(other: Body, body: (bad: Label) => void, failed: () => void): void {
    other.block((ok) => {
      other.block((bad) => {
        body(bad)
        other.br(ok)
      })
      failed()
    })
  }

  /** `cut` and `complete`: a failure of `body` with the mode `from` fails with `to`. */
  private withMode(other: Body, node: NodeOf<"Mode">, fail: Label, body: (bad: Label) => string): string {
    let code = ""
    this.attempt(
      other,
      (bad) => {
        code = body(bad)
      },
      () => {
        other.gget(group.mode).i32(modeOf(node.from)).op(Op.i32Eq)
        other.if(() => other.i32(modeOf(node.to)).gset(group.mode))
        other.br(fail)
      }
    )
    return code
  }

  /** `opt` and `orElseSucceed`: the trace holds 1 when `self` matched. */
  private opt(site: Site, node: NodeOf<"Opt"> | NodeOf<"OrElseSucceed">): string {
    const { b: body, out } = site
    const flag = out === "" ? -1 : this.slot(body)
    const saved = this.save(body)
    const text = out === "" ? "" : this.v(site.bf)
    let code = ""
    this.attempt(
      body,
      (bad) => {
        code = this.gen(node.self, text, body, bad, site.bf, site.d)
        if (flag >= 0) this.putAt(body, flag, 1)
      },
      () => {
        this.unlessBacktrack(body, site.fail)
        this.restore(body, saved)
      }
    )
    if (out === "") return ""
    const some = Predicate.isTagged(node, "Opt") ? `R.some(${text})` : `${text}`
    const none = Predicate.isTagged(node, "Opt") ? "R.none()" : `${this.const(node.value)}()`
    return `if(T[i++]===1){${code}${out}=${some}}else ${out}=${none};`
  }

  /** `not`: succeeds, consuming nothing, where `self` fails with `Backtrack`. */
  private not(site: Site, node: NodeOf<"Not">): string {
    const { b: body, fail } = site
    const saved = this.save(body)
    this.attempt(
      body,
      (bad) => {
        this.gen(node.self, "", body, bad, site.bf, site.d)
        this.restore(body, saved)
        this.failWith(body, fail, Backtrack)
      },
      () => {
        this.unlessBacktrack(body, fail)
        this.restore(body, saved)
      }
    )
    return this.set(site, "void 0")
  }

  /** Sequences, choice and repetition. */
  private structure(node: Node, site: Site): Option.Option<string> {
    const { p: parserLike, out, b: body, fail, bf, d: delta } = site
    if (Predicate.isTagged(node, "Seq")) return Option.some(this.seq(node, out, body, fail, bf, delta))
    if (Predicate.isTagged(node, "Struct")) return Option.some(this.struct(site, node))
    if (Predicate.isTagged(node, "ZipWith")) return Option.some(this.zipWith(site, node))
    if (Predicate.isTagged(node, "Alt")) return Option.some(this.alt(node, out, body, fail, bf, delta))
    if (Predicate.isTagged(node, "Dispatch"))
      return Option.some(this.dispatch(parserLike, node, out, body, fail, bf, delta))
    if (Predicate.isTagged(node, "Repeat")) {
      return Option.some(this.repeat(node, out, body, fail, bf, this.collect(node.self, out, delta)))
    }
    if (Predicate.isTagged(node, "Fold")) {
      return Option.some(
        node.while === undefined
          ? this.fold(node, out, body, fail, bf, delta)
          : this.island(parserLike, out, body, fail, "the condition needs the accumulator")
      )
    }
    if (Predicate.isTagged(node, "Separated")) {
      return Option.some(this.separated(node, out, body, fail, bf, delta, this.collect(node.self, out, delta)))
    }
    return Option.none()
  }

  private struct(site: Site, node: NodeOf<"Struct">): string {
    const { b: body, out } = site
    if (out === "") {
      for (const parser of node.parsers) this.gen(parser, "", body, site.fail, site.bf, site.d)
      return ""
    }
    const vars = node.parsers.map(() => this.v(site.bf))
    const code = node.parsers
      .map((parser, index) => this.gen(parser, vars[index] ?? outOfBounds(index), body, site.fail, site.bf, site.d))
      .join("")
    if (node.keys.includes("__proto__")) {
      return (
        code +
        `${out}={};` +
        node.keys.map((key, index) => `${out}[${this.const(key)}]=${vars[index] ?? outOfBounds(index)};`).join("")
      )
    }
    return (
      code +
      `${out}={${node.keys.map((key, index) => `[${this.const(key)}]:${vars[index] ?? outOfBounds(index)}`).join(",")}};`
    )
  }

  private zipWith(site: Site, node: NodeOf<"ZipWith">): string {
    const { b: body, out } = site
    if (out === "") {
      this.gen(node.self, "", body, site.fail, site.bf, site.d)
      this.gen(node.that, "", body, site.fail, site.bf, site.d)
      return ""
    }
    const firstText = this.v(site.bf)
    const secondText = this.v(site.bf)
    return (
      this.gen(node.self, firstText, body, site.fail, site.bf, site.d) +
      this.gen(node.that, secondText, body, site.fail, site.bf, site.d) +
      `${out}=${this.const(node.f)}(${firstText},${secondText});`
    )
  }

  /** Writes `value` to the trace word at the address in local `slot`. */
  private putAt(body: Body, slot: number, value: number): void {
    body.get(slot).i32(value).mem(Op.i32Store, 2, 0)
  }

  // ---------------------------------------------------------------------------
  // Mapping
  // ---------------------------------------------------------------------------

  private map(node: NodeOf<"Map">, out: string, body: Body, fail: Label, bf: Vars, delta: number) {
    if (out === "") return this.gen(node.self, "", body, fail, bf, delta)
    if (node.f === toFloat) {
      const code = this.float(node, out, body, fail, bf, delta)
      if (Option.isSome(code)) return code.value
    }
    if (node.f === fromEntries && buildsEntries(node.self)) return this.entries(node.self, out, body, fail, bf, delta)
    const text = this.v(bf)
    return this.gen(node.self, text, body, fail, bf, delta) + `${out}=${this.const(node.f)}(${text});`
  }

  /** Whether `Ascii.float` / `Text.float` (`map(text, toFloat)`) can be scanned and converted in one pass. */
  private floatScans(node: NodeOf<"Map">): boolean {
    return node.f === toFloat && floatTexts.has(node.self) && Option.isSome(this.floatEncoding(node.self))
  }

  /**
   * The encoding of the text parser of `Ascii.float` / `Text.float` (`none`
   * for `Ascii`), when the scan reads it: decimal notation is ASCII, which
   * every built-in encoding read here encodes as one unit per character.
   */
  private floatEncoding(parserLike: ParserLike): Option.Option<Enc> {
    let taken = nodeOf(parserLike)
    while (Predicate.isTagged(taken, "Expected")) taken = nodeOf(taken.self)
    if (!Predicate.isTagged(taken, "Taken")) return Option.none()
    const enc = taken.encoding
    return this.native(enc) ? Option.some(enc) : Option.none()
  }

  /**
   * `Ascii.float` and `Text.float`: decimal numbers are matched and
   * converted in one pass (see `scanFloat`); the other forms (`nan`, `inf`)
   * are matched by the float's text parser and converted by `toFloat`. The
   * trace holds the double.
   */
  private float(
    node: NodeOf<"Map">,
    out: string,
    body: Body,
    fail: Label,
    bf: Vars,
    delta: number
  ): Option.Option<string> {
    if (!this.floatScans(node)) return Option.none()
    return Option.some(this.scanFloatThen(node, out, body, fail, false, bf, delta))
  }

  /** `filter(float, Number.isFinite)`: the float scan, then a test of the double. */
  private finiteFloat(
    self: ParserLike,
    out: string,
    body: Body,
    fail: Label,
    bf: Vars,
    delta: number
  ): Option.Option<string> {
    const node = nodeOf(self)
    if (!Predicate.isTagged(node, "Map") || !this.floatScans(node)) return Option.none()
    return Option.some(this.scanFloatThen(node, out, body, fail, true, bf, delta))
  }

  /**
   * The float at `p`: the scan of a decimal number, or else the float's text
   * parser, whose text `toFloat` converts in JavaScript. A failure of the
   * scan fails with `Backtrack`, as the text parser would. With `finite`, a
   * value that isn't finite fails.
   */
  private scanFloatThen(
    map: NodeOf<"Map">,
    out: string,
    body: Body,
    fail: Label,
    finite: boolean,
    bf: Vars,
    delta: number
  ): string {
    const enc = Option.getOrUndefined(this.floatEncoding(map.self))
    let taken = nodeOf(map.self)
    while (Predicate.isTagged(taken, "Expected")) taken = nodeOf(taken.self)
    const localValue = body.local()
    const st = body.local()
    body.get(0).set(st)
    body.get(0).call(this.scanFloat(enc)).tee(localValue).i32(-1).op(Op.i32Eq)
    body.if(
      () => {
        // Not decimal: the text parser (its text is ASCII, so `taken` has nothing to validate)
        if (Predicate.isTagged(taken, "Taken")) this.gen(taken.self, "", body, fail, bf, delta)
        body.get(st).get(0).call(Imp.float).gset(group.f)
      },
      () => {
        body.get(localValue).i32(-2).op(Op.i32Eq)
        this.failIf(body, fail)
        body.get(localValue).set(0)
      }
    )
    if (finite) {
      // x - x is 0 for finite doubles, NaN otherwise
      body.gget(group.f).gget(group.f).op(Op.f64Sub).f64(0).op(Op.f64Ne)
      this.failIf(body, fail)
    }
    if (out === "") return ""
    this.putF64(body)
    return `i=(i+1)&-2;${out}=F[i>>1];i+=2;`
  }

  // ---------------------------------------------------------------------------
  // Sequences and choice
  // ---------------------------------------------------------------------------

  private seq(node: NodeOf<"Seq">, out: string, body: Body, fail: Label, bf: Vars, delta: number): string {
    const output = node.output
    if (out === "") {
      for (const parser of node.parsers) this.gen(parser, "", body, fail, bf, delta)
      return ""
    }
    if (Predicate.isNumber(output)) {
      return node.parsers
        .map((parser, index) => this.gen(parser, index === output ? out : "", body, fail, bf, delta))
        .join("")
    }
    const keep = (index: number) => output === "tuple" || output.includes(index)
    const vars = node.parsers.map((_, index) => (keep(index) ? this.v(bf) : ""))
    const code = node.parsers
      .map((parser, index) => this.gen(parser, vars[index] ?? outOfBounds(index), body, fail, bf, delta))
      .join("")
    // A pair keeps its indices' order, which may differ from the parsers'
    const kept =
      output === "tuple"
        ? vars.filter((value) => value !== "")
        : output.map((index) => vars[index] ?? outOfBounds(index))
    return code + `${out}=[${kept.join(",")}];`
  }

  private alt(node: NodeOf<"Alt">, out: string, body: Body, fail: Label, bf: Vars, delta: number): string {
    const parsers = node.parsers
    if (Array.isReadonlyArrayEmpty(parsers)) {
      this.failWith(body, fail, Backtrack)
      return ""
    }
    if (parsers.length === 1) return this.gen(parsers[0] ?? outOfBounds(0), out, body, fail, bf, delta)
    const saved = this.save(body)
    const cases: Array<string> = []
    body.block((done) => {
      parsers.forEach((parser, index) => {
        body.block((bad) => {
          if (out !== "") this.put(body, [() => body.i32(index)])
          cases.push(this.gen(parser, out, body, bad, bf, delta))
          body.br(done)
        })
        this.unlessBacktrack(body, fail)
        this.restore(body, saved)
      })
      this.failWith(body, fail, Backtrack)
    })
    if (out === "") return ""
    return `switch(T[i++]){${cases.map((character, index) => `case ${index}:{${character}break}`).join("")}}`
  }

  private dispatch(
    parserLike: ParserLike,
    node: NodeOf<"Dispatch">,
    out: string,
    body: Body,
    fail: Label,
    bf: Vars,
    delta: number
  ): string {
    const { node: sel, peek } = selectorOf(node.selector)
    const cases = node.cases
    if (cases === undefined || !Predicate.isTagged(sel, "Any") || !this.native(sel.encoding)) {
      return this.island(parserLike, out, body, fail, "the selector runs in JavaScript")
    }
    const enc = sel.encoding
    const option = Option.map(Option.fromUndefinedOr(enc), (encoding) => this.reader(encoding))
    const size = this.dispatchSize(option)
    if (size === 0) return this.island(parserLike, out, body, fail, "the selector runs in JavaScript")
    const bytes = enc === undefined && this.kind === 1
    const choose = (unit: number) => node.choose(bytes ? unit : charOf(unit))
    // The distinct cases, by the units below `size` that select them
    const targets: Array<ParserLike> = []
    for (let unit = 0; unit < size; unit++) {
      const chooseResult = choose(unit)
      if (chooseResult !== undefined && !targets.includes(chooseResult)) targets.push(chooseResult)
    }
    const closed = node.otherwise === undefined && closedKeys(Reflect.ownKeys(cases), size, bytes)
    const localValue = body.local()
    const st = body.local()
    body.get(0).set(st)
    this.selectorUnit(body, option, size)
    body.set(localValue)
    body.get(localValue).i32(-1).op(Op.i32Eq)
    this.failIf(body, fail)
    const code: Array<string> = []
    let general = ""
    body.block((done) =>
      // A block per case, then one for a unit that selects no case and one for the units from `size` up
      this.nested(
        body,
        targets.length + 2,
        (labels) => {
          const table = Array.makeBy(size, (unit) => {
            const chooseResult = choose(unit)
            return chooseResult === undefined
              ? (labels[targets.length] ?? outOfBounds(targets.length))
              : arrayAt(labels, targets.indexOf(chooseResult))
          })
          body.get(localValue).brTable(table, labels[targets.length + 1] ?? outOfBounds(targets.length + 1))
        },
        (innerIndex) => {
          if (innerIndex < targets.length) {
            if (!peek) this.advance(body, Option.match(option, { onNone: () => 1, onSome: (reader) => reader.width }))
            if (out !== "") this.put(body, [() => body.i32(innerIndex)])
            code[innerIndex] = this.gen(targets[innerIndex] ?? outOfBounds(innerIndex), out, body, fail, bf, delta)
            body.br(done)
          } else if (innerIndex === targets.length || closed) {
            this.failWith(body, fail, Backtrack)
          } else {
            // The dispatch reads a code point beyond the fast units: it runs in JavaScript
            body.get(st).set(0)
            if (out !== "") this.put(body, [() => body.i32(targets.length)])
            general = this.island(parserLike, out, body, fail, "the selector reads a code point beyond the fast units")
            body.br(done)
          }
        }
      )
    )
    if (out === "") return ""
    return `switch(T[i++]){${code.map((character, index) => `case ${index}:{${character}break}`).join("")}default:{${general}}}`
  }

  /** How many units a `dispatch` switches on: the units that are whole code points, at most `TableSize`. */
  private dispatchSize(option: Option.Option<Reader>): number {
    const limit = Option.match(option, {
      onNone: () => (this.kind === 0 ? 0xd800 : TableSize),
      onSome: (reader) => Math.min(reader.fast, 0xd800)
    })
    return Math.min(limit, TableSize)
  }

  /** Pushes the unit a `dispatch` switches on: -1 at the end, `size` for a unit cut short. */
  private selectorUnit(body: Body, option: Option.Option<Reader>, size: number): void {
    if (Option.isNone(option)) {
      this.atEnd(body, 0)
      body.ifI32(
        () => body.i32(-1),
        () => this.load(body, 0)
      )
      return
    }
    const reader = option.value
    reader.guard(body, 0)
    body.ifI32(
      () => reader.unit(body, 0),
      () => {
        this.atEnd(body, 0)
        body.ifI32(
          () => body.i32(-1),
          () => body.i32(size)
        )
      }
    )
  }

  /**
   * `count` nested blocks around `inner`, which gets their labels, outermost
   * first; after the end of block `j` (where a branch to its label goes),
   * `after(j)` runs.
   */
  private nested(
    body: Body,
    count: number,
    inner: (labels: ReadonlyArray<Label>) => void,
    after: (j: number) => void
  ): void {
    const open = (innerIndex: number, labels: ReadonlyArray<Label>): void => {
      if (innerIndex === count) return inner(labels)
      body.block((label) => open(innerIndex + 1, [...labels, label]))
      after(innerIndex)
    }
    open(0, [])
  }

  // ---------------------------------------------------------------------------
  // Repetition
  // ---------------------------------------------------------------------------

  /** An element that is pushed to an array (or not kept). */
  private collect(self: ParserLike, out: string, delta: number): Element {
    return (body, fail, bf) => {
      if (out === "") {
        this.gen(self, "", body, fail, bf, delta)
        return ""
      }
      const text = this.v(bf)
      return `${this.gen(self, text, body, fail, bf, delta)}${out}.push(${text});`
    }
  }

  /** The builder of a repetition: its count, then each element. */
  private many(out: string, init: string, element: string, finish: string, bf: Vars): string {
    if (out === "") return ""
    const name = this.v(bf)
    const key = this.v(bf)
    return `${init}${name}=T[i++];for(${key}=0;${key}<${name};${key}++){${element}}${finish}`
  }

  /**
   * After a failed element or separator: fails unless it backtracked and
   * `count` reached `min`; otherwise restores the position and stops.
   */
  private stop(body: Body, fail: Label, count: number, min: number, restore: () => void, done: Label): void {
    this.unlessBacktrack(body, fail)
    if (min > 0) {
      body.get(count).i32(bound(min)).op(Op.i32LtU)
      body.if(() => body.br(fail))
    }
    restore()
    body.br(done)
  }

  /** Counts an element in local `count` and goes on to the next. */
  private nextElement(body: Body, count: number, again: Label): void {
    body.get(count).i32(1).op(Op.i32Add).set(count)
    body.br(again)
  }

  /** Writes the count in local `count` to the trace word reserved at `slot`, if any. Returns no builder code. */
  private counted(body: Body, slot: number, count: number): string {
    if (slot >= 0) body.get(slot).get(count).mem(Op.i32Store, 2, 0)
    return ""
  }

  /** An unbounded repetition that consumed nothing since `from` fails with `Cut`, as the interpreter does. */
  private progress(body: Body, fail: Label, from: number): void {
    body.get(0).get(from).op(Op.i32Eq)
    body.if(() => this.failWith(body, fail, Cut))
  }

  repeat(
    node: NodeOf<"Repeat"> | NodeOf<"Fold">,
    out: string,
    body: Body,
    fail: Label,
    bf: Vars,
    element: Element,
    init = out === "" ? "" : `${out}=[];`,
    finish = ""
  ): string {
    const { max, min } = node
    const count = body.local()
    const slot = out === "" ? -1 : this.slot(body)
    let elementCode = ""
    body.i32(0).set(count)
    body.block((done) => {
      this.loop(body, (again) => {
        if (!unbounded(max)) body.get(count).i32(bound(max)).op(Op.i32GeU).brIf(done)
        const saved = this.save(body)
        this.attempt(
          body,
          (bad) => {
            elementCode = element(body, bad, bf)
            this.progress(body, fail, saved[0])
            this.nextElement(body, count, again)
          },
          () => this.stop(body, fail, count, min, () => this.restore(body, saved), done)
        )
      })
    })
    return this.counted(body, slot, count) + this.many(out, init, elementCode, finish, bf)
  }

  private fold(node: NodeOf<"Fold">, out: string, second: Body, fail: Label, bf: Vars, delta: number): string {
    const constText = this.const(node.f)
    const element: Element = (body, bad, vars) => {
      if (out === "") {
        this.gen(node.self, "", body, bad, vars, delta)
        return ""
      }
      const text = this.v(vars)
      return `${this.gen(node.self, text, body, bad, vars, delta)}${out}=${constText}(${out},${text});`
    }
    return this.repeat(node, out, second, fail, bf, element, out === "" ? "" : `${out}=${this.const(node.init)}();`)
  }

  separated(
    node: NodeOf<"Separated">,
    out: string,
    body: Body,
    fail: Label,
    bf: Vars,
    delta: number,
    element: Element,
    init = out === "" ? "" : `${out}=[];`,
    finish = ""
  ): string {
    const { max, min } = node
    if (max === 0) return out === "" ? "" : `${init}${finish}`
    const count = body.local()
    const st = body.local()
    const localValue = body.local()
    const slot = out === "" ? -1 : this.slot(body)
    let elementCode = ""
    const mark = () => body.get(0).set(st).get(body.tp).set(localValue)
    const back = () => body.get(st).set(0).get(localValue).set(body.tp)
    body.i32(0).set(count)
    body.block((done) => {
      mark()
      this.attempt(
        body,
        (bad) => {
          elementCode = element(body, bad, bf)
          body.i32(1).set(count)
        },
        () => {
          // The first element failed: fatal unless it backtracked and none are needed
          this.unlessBacktrack(body, fail)
          if (min > 0) body.br(fail)
          back()
          body.br(done)
        }
      )
      this.loop(body, (again) => {
        if (!unbounded(max)) body.get(count).i32(bound(max)).op(Op.i32GeU).brIf(done)
        mark()
        this.attempt(
          body,
          (bad) => this.gen(node.separator, "", body, bad, bf, delta),
          () => this.stop(body, fail, count, min, back, done)
        )
        this.progress(body, fail, st)
        this.attempt(
          body,
          (bad) => {
            // The same element code again: its builder code is the same
            element(body, bad, new Vars())
            this.nextElement(body, count, again)
          },
          () => this.stop(body, fail, count, min, back, done)
        )
      })
    })
    return this.counted(body, slot, count) + this.many(out, init, elementCode, finish, bf)
  }

  /**
   * `map(self, Object.fromEntries)` where `buildsEntries(self)`: the scan is
   * the usual one, and the builder assigns each entry as it is read, as the
   * JIT does (see `internal/entries.ts`).
   */
  private entries(parserLike: ParserLike, out: string, second: Body, fail: Label, bf: Vars, delta: number): string {
    const node = nodeOf(parserLike)
    if (Predicate.isTagged(node, "Mode")) {
      return this.withMode(second, node, fail, (bad) => this.entries(node.self, out, second, bad, bf, delta))
    }
    if (Predicate.isTagged(node, "Seq") && Predicate.isNumber(node.output)) {
      const kept = node.output
      return node.parsers
        .map((parser, index) =>
          index === kept
            ? this.entries(parser, out, second, fail, bf, delta)
            : this.gen(parser, "", second, fail, bf, delta)
        )
        .join("")
    }
    if (isDiagnostic(node)) return this.entries(node.self, out, second, fail, bf, delta)
    const pair =
      Predicate.isTagged(node, "Repeat") || Predicate.isTagged(node, "Separated") ? pairOf(node.self) : undefined
    if ((Predicate.isTagged(node, "Repeat") || Predicate.isTagged(node, "Separated")) && pair !== undefined) {
      const deferred = this.v(bf)
      // The element's variables are declared in the enclosing builder function
      const element: Element = (body, bad) => {
        const key = this.v(bf)
        const value = this.v(bf)
        const code = pair.parsers
          .map((parser, index) =>
            this.gen(parser, index === pair.key ? key : index === pair.value ? value : "", body, bad, bf, delta)
          )
          .join("")
        return (
          code +
          `if(${deferred}===void 0&&R.isPlainKey(${key}))${out}[${key}]=${value};` +
          `else ${deferred}=R.addEntry(${out},${deferred},${key},${value});`
        )
      }
      const init = `${out}={};${deferred}=void 0;`
      const finish = `if(${deferred}!==void 0)R.flushEntries(${out},${deferred});`
      return Predicate.isTagged(node, "Repeat")
        ? this.repeat(node, out, second, fail, bf, element, init, finish)
        : this.separated(node, out, second, fail, bf, delta, element, init, finish)
    }
    const text = this.v(bf)
    return this.gen(parserLike, text, second, fail, bf, delta) + `${out}=${this.const(fromEntries)}(${text});`
  }

  // ---------------------------------------------------------------------------
  // Tokens
  // ---------------------------------------------------------------------------

  /** How the scan reads an encoding's code points. */
  reader(enc: Encoding<any>): Reader {
    if (enc === utf16le || enc === utf16be) {
      const [lo, hi] = enc === utf16le ? [0, 1] : [1, 0]
      return {
        width: 2,
        fast: 0xd800,
        guard: (body, pos) => this.end(body.get(pos).i32(1).op(Op.i32Add)).op(Op.i32LtU),
        unit: (body, pos) => {
          this.load(body, pos, lo)
          this.load(body, pos, hi)
          body.i32(8).op(Op.i32Shl, Op.i32Or)
        },
        decode: this.decoder(enc)
      }
    }
    return {
      width: 1,
      fast: enc === latin1 ? TableSize : fastLimit(enc),
      guard: (body, pos) => this.end(body.get(pos)).op(Op.i32LtU),
      unit: (body, pos) => this.load(body, pos),
      decode: enc === latin1 ? -1 : this.decoder(enc)
    }
  }

  /**
   * Pushes whether the code point in local `third`, known to be below `below`,
   * is in the set (taking `negate` into account). Known ranges compile to
   * comparisons, testing the accepted runs or the rejected ones, whichever
   * takes fewer; otherwise a table below `TableSize`, then the ranges or the
   * set's test above it.
   */
  private member(cs: CharSet, negate: boolean, third: number, body: Body, below = 0x110000): void {
    const max = Math.min(below, this.kind === 1 && this.tokenBytes ? 256 : 0x110000) - 1
    const runs = acceptedRuns(cs, negate, max)
    const cost = (rs: ReadonlyArray<readonly [number, number]>) =>
      rs.reduce((total, [lo, hi]) => total + (lo === hi || lo === 0 || hi >= max ? 1 : 2), 0)
    /** Pushes whether `c` is in one of the runs. */
    const compare = (rs: ReadonlyArray<readonly [number, number]>) => {
      if (Array.isReadonlyArrayEmpty(rs)) {
        body.i32(0)
        return
      }
      rs.forEach(([lo, hi], index) => {
        if (lo === hi) body.get(third).i32(lo).op(Op.i32Eq)
        else if (lo === 0) body.get(third).i32(hi).op(Op.i32LeU)
        else if (hi >= max) body.get(third).i32(lo).op(Op.i32GeU)
        else
          body
            .get(third)
            .i32(lo)
            .op(Op.i32Sub)
            .i32(hi - lo)
            .op(Op.i32LeU)
        if (index > 0) body.op(Op.i32Or)
      })
    }
    if (Option.isSome(runs)) {
      const accept = runs.value
      const reject = Option.getOrElse(acceptedRuns({ ...cs, ranges: accept }, true, max), () => [])
      if (Math.min(cost(accept), cost(reject)) <= 6) {
        if (cost(accept) <= cost(reject)) compare(accept)
        else {
          compare(reject)
          body.op(Op.i32Eqz)
        }
        return
      }
    }
    const table = new Uint8Array(TableSize)
    for (let xValue = 0; xValue < TableSize; xValue++) table[xValue] = (cs.table[xValue] === 1) !== negate ? 1 : 0
    const callTest = () => {
      const test = cs.test
      this.tests.push((xValue) => (test(xValue) !== negate ? 1 : 0))
      body
        .i32(this.tests.length - 1)
        .get(third)
        .call(Imp.test)
    }
    const offset = this.table(table)
    if (offset < 0) {
      callTest()
      return
    }
    if (max < TableSize) {
      body.get(third).mem(Op.i32Load8U, 0, offset)
      return
    }
    const high = Option.map(runs, (rs) => rs.filter(([, hi]) => hi >= TableSize))
    body.get(third).i32(TableSize).op(Op.i32LtU)
    body.ifI32(
      () => body.get(third).mem(Op.i32Load8U, 0, offset),
      () => {
        if (Option.isSome(high) && cost(high.value) <= 6) compare(high.value)
        else callTest()
      }
    )
  }

  /** Whether the token being compiled reads bytes as `Token` does (code points never exceed 255). */
  private tokenBytes = false

  /** Places a membership table in memory, returning its address. */
  private table(bytes: Uint8Array): number {
    for (let index = 0; index < this.tables.length; index++) {
      if (
        (this.tables[index] ?? outOfBounds(index)).every(
          (xValue, innerIndex) => xValue === (bytes[innerIndex] ?? outOfBounds(innerIndex))
        )
      )
        return index * TableSize
    }
    // Full: -1, and the set is tested by its function
    if ((this.tables.length + 1) * TableSize > TablesEnd) return -1
    this.tables.push(bytes)
    return (this.tables.length - 1) * TableSize
  }

  /** Pushes whether a whole unit below `r.fast` is at `p`, leaving it in local `third`. `p < E` holds. */
  private fastUnit(reader: Reader, body: Body, third: number): void {
    if (reader.width === 1) {
      reader.unit(body, 0)
      body.tee(third).i32(reader.fast).op(Op.i32LtU)
      return
    }
    reader.guard(body, 0)
    body.ifI32(
      () => {
        reader.unit(body, 0)
        body.tee(third).i32(reader.fast).op(Op.i32LtU)
      },
      () => body.i32(0)
    )
  }

  /**
   * Reads the code point at `p` into local `third` and its width into `weight`,
   * branching to `stop` when it is malformed or cut short. `p < E` holds.
   */
  private readCodePoint(enc: Enc, body: Body, third: number, weight: number, stop: Label): void {
    if (enc === undefined) {
      this.load(body, 0)
      body.set(third).i32(1).set(weight)
      // Token on strings: code points, with lenient surrogates
      if (this.kind === 0) this.lenientPair(body, third, weight)
      return
    }
    const reader = this.reader(enc)
    if (reader.decode < 0) {
      reader.unit(body, 0)
      body.set(third).i32(1).set(weight)
      return
    }
    this.fastUnit(reader, body, third)
    body.if(
      () => body.i32(reader.width).set(weight),
      () => {
        body.get(0).call(reader.decode).tee(third).i32(0).op(Op.i32LtS).brIf(stop)
        body.gget(group.w).set(weight)
      }
    )
  }

  /** `Token` on strings: a high surrogate in `third` followed by a low one is read as their pair. */
  private lenientPair(body: Body, third: number, weight: number): void {
    body.get(third).i32(0xfc00).op(Op.i32And).i32(0xd800).op(Op.i32Eq)
    body.if(() => {
      body.get(0).i32(1).op(Op.i32Add).gget(group.len).op(Op.i32LtU)
      body.if(() => {
        this.load(body, 0, 1)
        const lo = body.local()
        body.tee(lo).i32(0xfc00).op(Op.i32And).i32(0xdc00).op(Op.i32Eq)
        body.if(() => {
          pair(body, third, lo)
          body.set(third)
          body.i32(2).set(weight)
        })
      })
    })
  }

  private token(site: Site, node: NodeOf<"Any" | "Literal" | "OneOf" | "TakeWhile">): string {
    const enc = node.encoding
    if (!this.native(enc))
      return this.island(site.p, site.out, site.b, site.fail, "the encoding is decoded in JavaScript")
    this.tokenBytes = enc === undefined && this.kind === 1
    if (Predicate.isTagged(node, "Literal")) return this.literal(site, node)
    if (Predicate.isTagged(node, "TakeWhile")) return this.takeWhile(site, node)
    return this.single(site, node)
  }

  /** `any` and `oneOf`: one code point. */
  private single(site: Site, node: NodeOf<"Any" | "OneOf">): string {
    const { b: body } = site
    const enc = node.encoding
    const firstLocalValue = body.local()
    const localValue = body.local()
    const st = body.local()
    body.get(0).set(st)
    this.attempt(
      body,
      (bad) => {
        this.atEnd(body, 0)
        body.brIf(bad)
        this.readCodePoint(enc, body, firstLocalValue, localValue, bad)
        if (Predicate.isTagged(node, "OneOf")) {
          this.member(
            enc === undefined ? tokenSet(node.set, this.kind) : textSet(node.set),
            node.negate,
            firstLocalValue,
            body
          )
          body.op(Op.i32Eqz).brIf(bad)
        }
        body.get(0).get(localValue).op(Op.i32Add).set(0)
      },
      () => this.failWith(body, site.fail, Backtrack)
    )
    if (site.out === "") return ""
    if (enc !== undefined) {
      this.put(body, [() => body.get(firstLocalValue)])
      return this.set(site, "R.charOf(T[i++])")
    }
    this.put(body, [() => body.get(st), () => body.get(0)])
    return this.set(site, this.kind === 0 ? "I.slice(T[i],T[i+1]);i+=2" : "I[T[i]];i+=2")
  }

  private takeWhile(site: Site, node: NodeOf<"TakeWhile">): string {
    const { b: body } = site
    const enc = node.encoding
    const { max, min } = node
    const set: Membership = {
      cs: enc === undefined ? tokenSet(node.set, this.kind) : textSet(node.set),
      negate: node.negate,
      c: body.local()
    }
    const localValue = body.local()
    const st = body.local()
    body.get(0).set(st)
    const counted = max !== Infinity || min > 1
    const count = body.local()
    if (counted) body.i32(0).set(count)
    // UTF-8: whether the slice has a byte from 0x80 up, traced in the sign bit of its start
    const wide = enc === utf8 && site.out !== "" ? body.local() : -1
    if (wide >= 0) body.i32(0).set(wide)
    body.block((stop) => {
      if (!counted && this.vectorRun(enc, set)) this.byteRun(body, set, stop)
      body.loop((again) => {
        this.atEnd(body, 0)
        body.brIf(stop)
        if (!unbounded(max)) body.get(count).i32(bound(max)).op(Op.i32GeU).brIf(stop)
        this.whileStep(enc, body, set, localValue, wide, stop)
        if (counted) body.get(count).i32(1).op(Op.i32Add).set(count)
        body.br(again)
      })
    })
    if (min > 0) {
      if (counted) body.get(count).i32(bound(min)).op(Op.i32LtU)
      else body.get(0).get(st).op(Op.i32Eq)
      this.failIf(body, site.fail)
    }
    return this.sliceValue(site, enc, st, wide)
  }

  /**
   * The vector steps of an unbounded `takeWhile` on bytes, where every
   * byte is a token: sixteen bytes, up to the first that is not accepted,
   * which ends the run (most runs, tokens, end in the first sixteen); after
   * sixteen accepted, thirty-two at a time while all are. The
   * scalar loop takes the last fifteen bytes. Applies to `Token` and
   * Latin-1 text on bytes, where SIMD validates. (UTF-8, whose bytes from
   * 0x80 up are parts of code points, and strings, whose units are
   * sixteen-bit, stay scalar: on the JSON benchmark, whose runs are short,
   * a vector step there costs more than it saves.)
   */
  private byteRun(body: Body, set: Membership, stop: Label): void {
    const xValue = body.localV128()
    const yValue = body.localV128()
    const accepted = this.acceptedBytes(body, set)
    body.block((done) => {
      body.loop((again) => {
        this.end(body).get(0).op(Op.i32Sub).i32(16).op(Op.i32LtS).brIf(done)
        body.get(0).simd(Simd.v128Load, 0, Input).set(xValue)
        accepted(xValue)
        body.tee(xValue).simd(Simd.i8x16AllTrue)
        body.if(() => {
          this.advance(body, 16)
          // A run this long may be longer: thirty-two bytes at a time
          body.block((short) => {
            body.loop((more) => {
              this.end(body).get(0).op(Op.i32Sub).i32(32).op(Op.i32LtS).brIf(short)
              body.get(0).simd(Simd.v128Load, 0, Input).set(xValue)
              body
                .get(0)
                .simd(Simd.v128Load, 0, Input + 16)
                .set(yValue)
              accepted(xValue)
              accepted(yValue)
              body.simd(Simd.v128And).simd(Simd.i8x16AllTrue).op(Op.i32Eqz).brIf(short)
              this.advance(body, 32)
              body.br(more)
            })
          })
          body.br(again)
        })
        // Up to the first byte that is not accepted: the end of the run
        body.get(0).get(xValue).simd(Simd.i8x16Bitmask).i32(-1).op(Op.i32Xor).op(Op.i32Ctz).op(Op.i32Add).set(0)
        body.br(stop)
      })
    })
  }

  /** Whether a `takeWhile` of `set` in `enc` has vector steps (see {@link byteRun}). */
  private vectorRun(enc: Enc, set: Membership): boolean {
    return this.kind === 1 && (enc === undefined || enc === latin1) && simd() && accepts(set)
  }

  /**
   * Code that pushes, for the sixteen bytes in a local, 0xFF where the byte
   * is accepted and 0 where not: comparisons with the rejected bytes when
   * there are at most three of them (`takeTill` of a few stops), else two
   * swizzles of nibble tables for each half of the byte values. Its
   * constants are set up here, in locals.
   */
  private acceptedBytes(body: Body, set: Membership): (x: number) => void {
    const rejected: Array<number> = []
    for (let code = 0; code < 256 && rejected.length <= MaxStops; code++) {
      if ((set.cs.table[code] === 1) === set.negate) rejected.push(code)
    }
    if (rejected.length <= MaxStops) {
      const stops = rejected.map((code) => {
        const localV128Value = body.localV128()
        body.i32(code).simd(Simd.i8x16Splat).set(localV128Value)
        return localV128Value
      })
      return (xValue) => {
        body.v128(Zeros)
        for (const stop of stops) body.get(xValue).get(stop).simd(Simd.i8x16Eq).simd(Simd.v128Or)
        body.simd(Simd.v128Not)
      }
    }
    const tables = [nibbleTable(set, 0), nibbleTable(set, 8)].map((table, index) => {
      const lo = body.localV128()
      const bits = body.localV128()
      body
        .v128(table)
        .set(lo)
        .v128(index === 0 ? HighNibbleBits : UpperNibbleBits)
        .set(bits)
      return [lo, bits] as const
    })
    return (xValue) => {
      tables.forEach(([lo, bits], index) => {
        body.get(lo).get(xValue).v128(LowNibbles).simd(Simd.v128And)
        nibbleSwizzle(body)
        body.get(bits).get(xValue).i32(4).simd(Simd.i8x16ShrU)
        nibbleSwizzle(body)
        body.simd(Simd.v128And)
        if (index > 0) body.simd(Simd.v128Or)
      })
      body.v128(Zeros).simd(Simd.i8x16Ne)
    }
  }

  /** One code point of a `takeWhile`: advances past it, or branches to `stop`. */
  private whileStep(enc: Enc, body: Body, set: Membership, weight: number, wide: number, stop: Label): void {
    const option = Option.map(Option.fromUndefinedOr(enc), (encoding) => this.reader(encoding))
    if (Option.isSome(option) && option.value.decode >= 0) {
      // Text: the encoding's single-unit code points inline, the rest decoded
      const reader = option.value
      this.fastUnit(reader, body, set.c)
      body.if(
        () => {
          this.member(set.cs, set.negate, set.c, body, reader.fast)
          body.op(Op.i32Eqz).brIf(stop)
          this.advance(body, reader.width)
        },
        () => {
          body.get(0).call(reader.decode).tee(set.c).i32(0).op(Op.i32LtS).brIf(stop)
          if (wide >= 0) body.i32(1).set(wide)
          this.member(set.cs, set.negate, set.c, body)
          body.op(Op.i32Eqz).brIf(stop)
          body.get(0).gget(group.w).op(Op.i32Add).set(0)
        }
      )
      return
    }
    if (enc === undefined && this.kind === 0) {
      // Token on strings: a unit that isn't a surrogate is a code point
      this.load(body, 0)
      body.tee(set.c).i32(0xf800).op(Op.i32And).i32(0xd800).op(Op.i32Ne)
      body.if(
        () => {
          this.member(set.cs, set.negate, set.c, body, 0x10000)
          body.op(Op.i32Eqz).brIf(stop)
          this.advance(body, 1)
        },
        () => this.codePointStep(enc, body, set, weight, stop)
      )
      return
    }
    this.codePointStep(enc, body, set, weight, stop)
  }

  /** Reads a code point and tests it, advancing past it, or branches to `stop`. */
  private codePointStep(enc: Enc, body: Body, set: Membership, weight: number, stop: Label): void {
    this.readCodePoint(enc, body, set.c, weight, stop)
    this.member(set.cs, set.negate, set.c, body)
    body.op(Op.i32Eqz).brIf(stop)
    body.get(0).get(weight).op(Op.i32Add).set(0)
  }

  /**
   * `takeUntil` and `takeUntilAny` on bytes: Teddy (as in ripgrep). Sixteen
   * starts at a time, the first `m` bytes of every literal (up to three)
   * are tested at once, with nibble tables: a byte belongs to bucket k at
   * position j when bit k is set both in the low-nibble table at its low
   * nibble and in the high-nibble table at its high nibble, and a start is
   * a candidate when one bucket holds at every position. Each candidate is
   * checked against the literals in full; the last starts, fewer than
   * sixteen, are checked one at a time. Without SIMD, with a range, or on
   * other input, the search runs in JavaScript.
   */
  private takeUntil(site: Site, node: NodeOf<"TakeUntil" | "TakeUntilAny">): string {
    const literals = Predicate.isTagged(node, "TakeUntil") ? [node.literal] : node.literals
    const bytes = literals.filter(Predicate.isUint8Array)
    const shortest = Math.min(...bytes.map((lit) => lit.length))
    const searchable =
      this.kind === 1 &&
      node.encoding === undefined &&
      node.min === 0 &&
      node.max === Infinity &&
      bytes.length === literals.length &&
      shortest > 0 &&
      shortest !== Infinity &&
      bytes.length <= MaxUntil &&
      simd()
    if (!searchable) return this.island(site.p, site.out, site.b, site.fail, "the search runs in JavaScript")
    const { b: body, fail } = site
    const smallest = Math.min(MaxPositions, shortest)
    const st = body.local()
    const localValue = body.local()
    const mask = body.local()
    const acc = body.localV128()
    // The tables and the nibble mask, in locals for the loop
    const position = this.teddyPosition(body, bytes, smallest, acc)
    body.get(0).set(st)
    body.block((found) => {
      body.block((tail) => {
        body.loop((again) => {
          // Sixteen starts need their `m` bytes inside the input
          this.end(body)
            .get(0)
            .op(Op.i32Sub)
            .i32(15 + smallest)
            .op(Op.i32LtS)
            .brIf(tail)
          for (let innerIndex = 0; innerIndex < smallest; innerIndex++) {
            position(innerIndex)
            if (innerIndex > 0) body.simd(Simd.v128And)
          }
          body.tee(acc).simd(Simd.v128AnyTrue).op(Op.i32Eqz)
          body.if(() => {
            this.advance(body, 16)
            body.br(again)
          })
          // Each candidate of the sixteen, in order, checked in full
          body.get(acc).v128(Zeros).simd(Simd.i8x16Ne).simd(Simd.i8x16Bitmask).set(mask)
          body.loop((bits) => {
            body.get(0).get(mask).op(Op.i32Ctz).op(Op.i32Add).set(localValue)
            this.literalAt(body, bytes, localValue, found)
            body.get(mask).get(mask).i32(1).op(Op.i32Sub).op(Op.i32And).tee(mask).brIf(bits)
          })
          this.advance(body, 16)
          body.br(again)
        })
      })
      body.loop((again) => {
        this.end(body).get(0).op(Op.i32Sub).i32(shortest).op(Op.i32LtS)
        this.failIf(body, fail)
        body.get(0).set(localValue)
        this.literalAt(body, bytes, localValue, found)
        this.advance(body, 1)
        body.br(again)
      })
    })
    return this.sliceValue(site, undefined, st, -1)
  }

  /**
   * Code that pushes, for the sixteen starts from the cursor, what position
   * `j` of the literals says: with at most three distinct bytes there,
   * 0xFF where the byte is one of them (`i8x16.eq`); otherwise Teddy's
   * bucket bits, from two nibble-table swizzles. Either way a start is a
   * candidate where the AND over the positions is not zero. The constants
   * are set up here, in locals; `value` is a scratch local.
   */
  private teddyPosition(
    body: Body,
    literals: ReadonlyArray<Uint8Array>,
    size: number,
    value: number
  ): (j: number) => void {
    const distinct = globalThis.Array.from({ length: size }, (_, innerIndex) =>
      Array.dedupe(literals.map((lit) => lit[innerIndex] ?? 0))
    )
    if (distinct.every((bytes) => bytes.length <= MaxStops)) {
      const splats = distinct.map((bytes) =>
        bytes.map((byte) => {
          const localV128Value = body.localV128()
          body.i32(byte).simd(Simd.i8x16Splat).set(localV128Value)
          return localV128Value
        })
      )
      return (innerIndex) => {
        body
          .get(0)
          .simd(Simd.v128Load, 0, Input + innerIndex)
          .set(value)
        body.v128(Zeros)
        for (const length of splats[innerIndex] ?? []) body.get(value).get(length).simd(Simd.i8x16Eq).simd(Simd.v128Or)
      }
    }
    const nibbles = body.localV128()
    body.v128(LowNibbles).set(nibbles)
    const tables = teddyTables(literals, size).map(([lo, hi]) => {
      const firstLocalV128Value = body.localV128()
      const secondLocalV128Value = body.localV128()
      body.v128(lo).set(firstLocalV128Value).v128(hi).set(secondLocalV128Value)
      return [firstLocalV128Value, secondLocalV128Value] as const
    })
    return (innerIndex) => {
      const [lo, hi] = tables[innerIndex] ?? [-1, -1]
      body
        .get(0)
        .simd(Simd.v128Load, 0, Input + innerIndex)
        .set(value)
      body.get(lo).get(value).get(nibbles).simd(Simd.v128And)
      nibbleSwizzle(body)
      body.get(hi).get(value).i32(4).simd(Simd.i8x16ShrU)
      nibbleSwizzle(body)
      body.simd(Simd.v128And)
    }
  }

  /** Moves the cursor to `third` and branches to `found` when one of `literals` starts at `third`. */
  private literalAt(body: Body, literals: ReadonlyArray<Uint8Array>, third: number, found: Label): void {
    for (const lit of literals) {
      body.block((next) => {
        this.end(body).get(third).op(Op.i32Sub).i32(lit.length).op(Op.i32LtS).brIf(next)
        // Compared as many bytes at a time as the literal fills
        const bytes = globalThis.Array.from(lit)
        for (let index = 0; index < bytes.length;) {
          const count = chunkSize(bytes.length - index)
          body.get(third)
          compareChunk(body, bytes.slice(index, index + count), [], Input + index)
          body.brIf(next)
          index += count
        }
        body.get(third).set(0).br(found)
      })
    }
  }

  /** The trace and builder code of a `takeWhile`'s slice `[st, p)`. */
  private sliceValue(site: Site, enc: Enc, st: number, wide: number): string {
    const { b: body } = site
    if (site.out === "") return ""
    if (enc === undefined && this.kind === 1) {
      this.put(body, [() => body.get(st), () => body.get(0)])
      return this.set(site, "I.subarray(T[i],T[i+1]);i+=2")
    }
    const start = () => {
      body.get(st)
      if (wide >= 0) body.get(wide).i32(31).op(Op.i32Shl).op(Op.i32Or)
    }
    // A string: short ones are interned, unless they are pieces of an `escaped`, which interns its own
    if (this.plainStrings) {
      this.put(body, [start, () => body.get(0)])
      return this.set(site, `${this.decodeSlice(enc)};i+=2`)
    }
    this.put(body, [start, () => body.get(0), () => this.internCall(body, st), () => body.gget(group.w)])
    return this.interned(site.out, this.decodeSlice(enc))
  }

  /** Pushes the cache slot of `[st, p)` (see `intern`), testing the length inline: most long slices aren't hashed. */
  private internCall(body: Body, st: number): void {
    body.get(0).get(st).op(Op.i32Sub).i32(MaxInterned).op(Op.i32GtU)
    body.ifI32(
      () => body.i32(-1),
      () => body.get(st).get(0).call(this.intern())
    )
  }

  /**
   * Builder code for the string of the slice of a `takeWhile` at `T[i]`,
   * `T[i+1]`. A UTF-8 slice whose start is not negative is ASCII, which
   * `R.ascii` decodes without looking for longer sequences.
   */
  private decodeSlice(enc: Enc): string {
    if (enc === utf8 && this.kind === 1) {
      return `(T[i]<0?${this.const(enc.text)}(I,T[i]&2147483647,T[i+1]):R.ascii(I,T[i],T[i+1]))`
    }
    return enc !== undefined && this.kind === 1 ? `${this.const(enc.text)}(I,T[i],T[i+1])` : "I.slice(T[i],T[i+1])"
  }

  /** While generating the pieces of an `escaped` whose single-piece strings are interned. */
  private plainStrings = false

  private literal(site: Site, node: NodeOf<"Literal">): string {
    const { b: body, fail } = site
    const units = this.literalUnits(node)
    if (Result.isFailure(units)) return this.island(site.p, site.out, body, fail, units.failure)
    const { codes, constant } = units.success
    const len = codes.length
    const st = body.local()
    body.get(0).set(st)
    if (len > 0) {
      this.end(body).get(0).op(Op.i32Sub).i32(len).op(Op.i32LtS)
      this.failIf(body, fail)
      this.compareUnits(body, codes, node.caseless, fail)
      this.advance(body, len)
    }
    if (site.out === "") return ""
    if (constant) return this.set(site, this.lit(node.literal))
    this.put(body, [() => body.get(st)])
    return this.set(site, this.kind === 0 ? `I.slice(T[i],T[i]+${len});i++` : `I.subarray(T[i],T[i]+${len});i++`)
  }

  /**
   * The units a literal matches, and whether its value is the literal itself
   * (rather than the input it matched, as a caseless one returns), or why it
   * runs in JavaScript.
   */
  /**
   * Fails unless the input at the cursor holds `codes` (folding ASCII
   * letters with `caseless`): the units' bytes compared sixteen, eight,
   * four, two and one at a time, with `v128`, `i64` and `i32` loads, a
   * caseless letter's byte ORed with 0x20 first.
   */
  private compareUnits(body: Body, codes: ReadonlyArray<number>, caseless: boolean, fail: Label): void {
    const { bytes, fold } = unitBytes(codes, caseless, this.kind === 0 ? 2 : 1)
    // The address of the cursor's byte, once
    const at = body.local()
    if (this.kind === 0) body.get(0).i32(1).op(Op.i32Shl).set(at)
    else body.get(0).set(at)
    for (let index = 0; index < bytes.length;) {
      const count = chunkSize(bytes.length - index)
      body.get(at)
      compareChunk(body, bytes.slice(index, index + count), fold.slice(index, index + count), Input + index)
      this.failIf(body, fail)
      index += count
    }
  }

  private literalUnits(
    node: NodeOf<"Literal">
  ): Result.Result<{ readonly codes: ReadonlyArray<number>; readonly constant: boolean }, string> {
    const lit = node.literal
    const enc = node.encoding
    if (enc !== undefined) {
      if (node.caseless || !Predicate.isString(lit)) return Result.fail("caseless text literal")
      const encoded = enc.encode(lit)
      return Result.succeed({
        codes: Predicate.isString(encoded) ? unitsOf(encoded) : globalThis.Array.from(encoded),
        constant: true
      })
    }
    const constant = !node.caseless
    if (Predicate.isString(lit)) {
      return Result.succeed(
        this.kind === 0
          ? { codes: unitsOf(lit), constant }
          : { codes: globalThis.Array.from(utf8Encoder.encode(lit)), constant: false }
      )
    }
    if (lit instanceof Uint8Array && this.kind === 1)
      return Result.succeed({ codes: globalThis.Array.from(lit), constant })
    return Result.fail("the literal is not of the input's kind")
  }

  /** `escaped`: segments of `normal` and escapes after the control character. */
  private escaped(site: Site, node: NodeOf<"Escaped">): string {
    const { b: body } = site
    const enc = node.encoding
    if (!this.native(enc))
      return this.island(site.p, site.out, body, site.fail, "the encoding is decoded in JavaScript")
    const option = Option.map(Option.fromUndefinedOr(enc), (encoding) => this.reader(encoding))
    if (Option.isSome(option) && !(node.control < option.value.fast)) {
      return this.island(site.p, site.out, body, site.fail, "the control character is decoded")
    }
    const pieces = !node.raw && site.out !== ""
    const escapedLocals: EscapedLocals = {
      r: option,
      pieces,
      // A string of one piece of `takeWhile` is interned as a whole
      internsWhole:
        pieces && Predicate.isTagged(nodeOf(node.normal), "TakeWhile") && (enc !== undefined || this.kind === 0),
      start: body.local(),
      seg: body.local(),
      ok: body.local(),
      ts: body.local(),
      count: body.local(),
      pieceStart: body.local(),
      slot: pieces ? this.slot(body) : -1,
      x: pieces ? this.v(site.bf) : ""
    }
    let normal = ""
    let escape = ""
    body.get(0).set(escapedLocals.start)
    body.i32(0).set(escapedLocals.count)
    body.block((exit) => {
      this.loop(body, (again) => {
        this.atEnd(body, 0)
        body.brIf(exit)
        normal = this.escapedNormal(site, node, escapedLocals, again)
        // The control character?
        if (Option.isNone(option)) {
          this.atEnd(body, 0)
          body.brIf(exit)
          this.load(body, 0)
        } else {
          option.value.guard(body, 0)
          body.op(Op.i32Eqz).brIf(exit)
          option.value.unit(body, 0)
        }
        body.i32(node.control).op(Op.i32Ne).brIf(exit)
        this.advance(body, Option.match(option, { onNone: () => 1, onSome: (reader) => reader.width }))
        if (pieces) this.put(body, [() => body.i32(1)])
        escape = this.gen(node.escape, escapedLocals.x, body, site.fail, site.bf, site.d)
        body.get(escapedLocals.count).i32(1).op(Op.i32Add).set(escapedLocals.count)
        body.br(again)
      })
    })
    return this.escapedValue(site, node, escapedLocals, normal, escape)
  }

  /**
   * A segment of `normal`: one that consumed input continues the loop; one
   * that matched nothing, or failed with `Backtrack`, is dropped (with its
   * trace) for the control character to be tested.
   */
  private escapedNormal(site: Site, node: NodeOf<"Escaped">, escapedLocals: EscapedLocals, again: Label): string {
    const { b: body } = site
    let code = ""
    body.get(0).set(escapedLocals.seg).get(body.tp).set(escapedLocals.ts).i32(0).set(escapedLocals.ok)
    body.block((bad) => {
      if (escapedLocals.pieces) this.put(body, [() => body.i32(0)])
      const plain = this.plainStrings
      this.plainStrings = escapedLocals.internsWhole
      code = this.gen(node.normal, escapedLocals.x, body, bad, site.bf, site.d)
      this.plainStrings = plain
      body.i32(1).set(escapedLocals.ok)
    })
    body.get(escapedLocals.ok)
    body.if(
      () => {
        body
          .get(0)
          .get(escapedLocals.seg)
          .op(node.raw ? Op.i32Eq : Op.i32Ne)
        if (node.raw) {
          // `takeEscaped`: a segment that matched nothing is an error
          body.if(() => this.failWith(body, site.fail, Cut))
          body.br(again)
          return
        }
        body.if(() => {
          body.get(escapedLocals.count).i32(1).op(Op.i32Add).set(escapedLocals.count)
          body.get(escapedLocals.seg).set(escapedLocals.pieceStart)
          body.br(again)
        })
        body.get(escapedLocals.ts).set(body.tp)
      },
      () => {
        this.unlessBacktrack(body, site.fail)
        body.get(escapedLocals.seg).set(0).get(escapedLocals.ts).set(body.tp)
      }
    )
    return code
  }

  /** The trace and builder code of an `escaped`'s value, from its pieces' code. */
  private escapedValue(
    site: Site,
    node: NodeOf<"Escaped">,
    escapedLocals: EscapedLocals,
    normal: string,
    escape: string
  ): string {
    const { b: body, out } = site
    const enc = node.encoding
    if (out === "") return ""
    if (node.raw) {
      this.put(body, [() => body.get(escapedLocals.start), () => body.get(0)])
      if (enc !== undefined && this.kind === 1) return `${out}=${this.const(enc.text)}(I,T[i],T[i+1]);i+=2;`
      return `${out}=${this.kind === 0 ? "I.slice(T[i],T[i+1])" : "I.subarray(T[i],T[i+1])"};i+=2;`
    }
    body.get(escapedLocals.slot).get(escapedLocals.count).mem(Op.i32Store, 2, 0)
    const name = this.v(site.bf)
    const key = this.v(site.bf)
    const loop =
      `${out}="";for(${key}=0;${key}<${name};${key}++){` +
      `if(T[i++]===0){${normal}}else{${escape}}${out}+=${escapedLocals.x};}`
    if (!escapedLocals.internsWhole) {
      // Most strings are one segment without escapes
      return `${name}=T[i++];if(${name}===1&&T[i]===0){i++;${normal}${out}=${escapedLocals.x}}else{${loop}}`
    }
    // One piece, not an escape: its slice is followed by its cache slot and version
    body.get(escapedLocals.count).i32(1).op(Op.i32Eq)
    body.if(() => {
      body.get(escapedLocals.slot).mem(Op.i32Load, 2, 4).op(Op.i32Eqz)
      body.if(() => this.put(body, [() => this.internCall(body, escapedLocals.pieceStart), () => body.gget(group.w)]))
    })
    return `${name}=T[i++];if(${name}===1&&T[i]===0){i++;${this.interned(out, this.decodeSlice(enc))}}else{${loop}}`
  }

  // ---------------------------------------------------------------------------
  // Interned strings
  // ---------------------------------------------------------------------------

  /** The strings of the cache slots, and the version of the slot each was decoded from. */
  // Only read for a slot whose version the builder decoded, so the placeholders are never returned
  // Allocated when a grammar first interns a string
  private interning = false
  private internedStrings: Array<string> = []
  private internedVersions = /*#__PURE__*/ new Int32Array(0)
  private internIndex = -1

  /**
   * Builder code for a string slice traced as start, end, slot and version
   * (see `intern`): the string decoded from that slot's version if there is
   * one, else `decode`, which is then kept for the slot.
   */
  private interned(out: string, decode: string): string {
    if (!this.interning) {
      this.interning = true
      this.internedStrings = new globalThis.Array<string>(StringSlots).fill("")
      this.internedVersions = new Int32Array(StringSlots).fill(-1)
    }
    const ks = this.const(this.internedStrings)
    const kv = this.const(this.internedVersions)
    return (
      `${out}=T[i+2];if(${out}>=0&&${kv}[${out}]===T[i+3])${out}=${ks}[${out}];` +
      `else if(${out}>=0){${kv}[${out}]=T[i+3];${out}=${ks}[${out}]=${decode}}else ${out}=${decode};i+=4;`
    )
  }

  /**
   * `(start, end) -> slot`: the cache slot of the units of `[start, end)`,
   * or -1 if there are more than `MaxInterned`, with the slot's version in
   * `G.w`. A slot holds the units of the latest slice hashed to it, and its
   * version changes whenever they do, so every slice traced with a slot and
   * a version has the same units, and the same string: the builder decodes
   * it once per version. The cache outlives a parse, and backtracking can't
   * invalidate it.
   */
  private intern(): number {
    if (this.internIndex >= 0) return this.internIndex
    const [index, body] = this.reserve(Ty.pair, 2)
    this.internIndex = index
    const start = 0
    const end = 1
    const len = body.local()
    const localValue = body.local()
    const position = body.local()
    const addr = body.local()
    const ver = body.local()
    const width = this.kind === 0 ? 2 : 1
    const unitAt = (pos: () => void) =>
      this.kind === 0
        ? (pos(), body.i32(1).op(Op.i32Shl).mem(Op.i32Load16U, 1, Input))
        : (pos(), body.mem(Op.i32Load8U, 0, Input))
    const cached = (callback: () => void) => {
      body.get(addr)
      callback()
      if (width === 2) body.i32(1).op(Op.i32Shl)
      body.op(Op.i32Add)
      body.mem(width === 2 ? Op.i32Load16U : Op.i32Load8U, width === 2 ? 1 : 0, 8)
    }
    body.get(end).get(start).op(Op.i32Sub).tee(len).i32(MaxInterned).op(Op.i32GtU)
    body.if(() => body.i32(-1).op(Op.return))
    body.get(len).set(localValue)
    body.get(start).set(position)
    body.block((done) =>
      body.loop((again) => {
        body.get(position).get(end).op(Op.i32GeU).brIf(done)
        body.get(localValue).i32(31).op(Op.i32Mul)
        unitAt(() => body.get(position))
        body.op(Op.i32Add).set(localValue)
        body.get(position).i32(1).op(Op.i32Add).set(position)
        body.br(again)
      })
    )
    body
      .get(localValue)
      .get(localValue)
      .i32(10)
      .op(Op.i32ShrU)
      .op(Op.i32Xor)
      .i32(StringSlots - 1)
      .op(Op.i32And)
      .set(localValue)
    body.get(localValue).i32(SlotBytes).op(Op.i32Mul).i32(Strings).op(Op.i32Add).set(addr)
    // The same units?
    body.block((differ) => {
      body.get(addr).mem(Op.i32Load, 2, 4).get(len).op(Op.i32Ne).brIf(differ)
      body.i32(0).set(position)
      body.block((same) =>
        body.loop((again) => {
          body.get(position).get(len).op(Op.i32GeU).brIf(same)
          cached(() => body.get(position))
          unitAt(() => body.get(start).get(position).op(Op.i32Add))
          body.op(Op.i32Ne).brIf(differ)
          body.get(position).i32(1).op(Op.i32Add).set(position)
          body.br(again)
        })
      )
      body.get(addr).mem(Op.i32Load, 2, 0).gset(group.w)
      body.get(localValue).op(Op.return)
    })
    // No: install them under a new version
    body.get(addr).mem(Op.i32Load, 2, 0).i32(1).op(Op.i32Add).set(ver)
    body.get(addr).get(ver).mem(Op.i32Store, 2, 0)
    body.get(addr).get(len).mem(Op.i32Store, 2, 4)
    body.i32(0).set(position)
    body.block((done) =>
      body.loop((again) => {
        body.get(position).get(len).op(Op.i32GeU).brIf(done)
        body.get(addr).get(position)
        if (width === 2) body.i32(1).op(Op.i32Shl)
        body.op(Op.i32Add)
        unitAt(() => body.get(start).get(position).op(Op.i32Add))
        body.mem(width === 2 ? Op.i32Store16 : Op.i32Store8, width === 2 ? 1 : 0, 8)
        body.get(position).i32(1).op(Op.i32Add).set(position)
        body.br(again)
      })
    )
    body.get(ver).gset(group.w)
    body.get(localValue)
    return index
  }

  // ---------------------------------------------------------------------------
  // Helper functions
  // ---------------------------------------------------------------------------

  /**
   * `(pos, end, len, tp, tlim) -> p | -1`: sets up the globals of a parse
   * and runs the root, in one call from JavaScript (setting a global from
   * JavaScript costs about as much as a call).
   */
  starter(root: number): number {
    const [index, body] = this.reserve(Ty.start, 5)
    body.get(1).gset(group.end).get(2).gset(group.len).get(3).gset(group.tp).get(4).gset(group.tlim)
    body.i32(0).gset(group.nv).i32(0).gset(group.mode)
    body.get(0).call(root)
    return index
  }

  /**
   * `(src, n) -> count`, for string input: widens the `n` bytes of UTF-8 at
   * `src`, which `TextEncoder#encodeInto` wrote, to the string's UTF-16
   * units at `Input`, sixteen ASCII bytes at a time with SIMD (where it is
   * available) and eight without. `encodeInto` writes each
   * lone surrogate as U+FFFD, which is one unit as well, so every unit is in
   * place; the units that are U+FFFD (or were a lone surrogate) are listed
   * as 32-bit indices from `(src + n + 3) & -4`, for JavaScript to copy from
   * the string. Returns their number.
   */
  widener(): number {
    const [index, body] = this.reserve(Ty.pair, 2)
    const src = 0
    const total = 1
    const end = body.local()
    const position = body.local()
    const localValue = body.local()
    const cp = body.local()
    const count = body.local()
    const list = body.local()
    const xValue = body.localI64()
    const byte = (at: number) => body.get(src).mem(Op.i32Load8U, 0, at)
    const cont = (at: number, shift: number) => {
      byte(at)
      body.i32(0x3f).op(Op.i32And)
      if (shift > 0) body.i32(shift).op(Op.i32Shl)
      body.op(Op.i32Or)
    }
    const unit = (delta: number, push: () => void) => {
      body.get(position).i32(1).op(Op.i32Shl)
      push()
      body.mem(Op.i32Store16, 1, Input + 2 * delta)
    }
    const step = (bytes: number, units: number, again: Label) => {
      body.get(src).i32(bytes).op(Op.i32Add).set(src)
      body.get(position).i32(units).op(Op.i32Add).set(position)
      body.br(again)
    }
    /** Spreads four bytes (the low 32 bits of `x`, shifted right by `shift`) to four 16-bit units. */
    const spread = (shift: number) => {
      body.get(xValue)
      if (shift > 0) body.i64(BigInt(shift)).op(Op.i64ShrU)
      body.i64(0xffffffffn).op(Op.i64And)
      body.tee(xValue).get(xValue).i64(16n).op(Op.i64Shl).op(Op.i64Or).i64(0x0000ffff0000ffffn).op(Op.i64And)
      body.tee(xValue).get(xValue).i64(8n).op(Op.i64Shl).op(Op.i64Or).i64(0x00ff00ff00ff00ffn).op(Op.i64And)
    }
    body.get(src).get(total).op(Op.i32Add).tee(end).i32(3).op(Op.i32Add).i32(-4).op(Op.i32And).set(list)
    body.block((done) =>
      body.loop((again) => {
        body.get(src).get(end).op(Op.i32GeU).brIf(done)
        // Eight ASCII bytes
        if (simd()) {
          // Sixteen ASCII bytes, with SIMD
          body.get(src).i32(16).op(Op.i32Add).get(end).op(Op.i32LeU)
          body.if(() => {
            body.get(src).simd(Simd.v128Load, 0, 0).simd(Simd.i8x16Bitmask).op(Op.i32Eqz)
            body.if(() => {
              body.get(position).i32(1).op(Op.i32Shl)
              body.get(src).simd(Simd.v128Load, 0, 0).simd(Simd.i16x8ExtendLowI8x16U).simd(Simd.v128Store, 0, Input)
              body.get(position).i32(1).op(Op.i32Shl)
              body
                .get(src)
                .simd(Simd.v128Load, 0, 0)
                .simd(Simd.i16x8ExtendHighI8x16U)
                .simd(Simd.v128Store, 0, Input + 16)
              step(16, 16, again)
            })
          })
        }
        body.get(src).i32(8).op(Op.i32Add).get(end).op(Op.i32LeU)
        body.if(() => {
          body.get(src).mem(Op.i64Load, 0, 0).tee(xValue).i64(-0x7f7f7f7f7f7f7f80n).op(Op.i64And).op(Op.i64Eqz)
          body.if(() => {
            const word = body.localI64()
            body.get(xValue).set(word)
            body.get(position).i32(1).op(Op.i32Shl)
            spread(0)
            body.mem(Op.i64Store, 0, Input)
            body.get(word).set(xValue)
            body.get(position).i32(1).op(Op.i32Shl)
            spread(32)
            body.mem(Op.i64Store, 0, Input + 8)
            step(8, 8, again)
          })
        })
        byte(0)
        body.tee(localValue).i32(0x80).op(Op.i32LtU)
        body.if(() => {
          unit(0, () => body.get(localValue))
          step(1, 1, again)
        })
        body.get(localValue).i32(0xe0).op(Op.i32LtU)
        body.if(() => {
          unit(0, () => {
            body.get(localValue).i32(0x1f).op(Op.i32And).i32(6).op(Op.i32Shl)
            cont(1, 0)
          })
          step(2, 1, again)
        })
        body.get(localValue).i32(0xf0).op(Op.i32LtU)
        body.if(() => {
          body.get(localValue).i32(0x0f).op(Op.i32And).i32(12).op(Op.i32Shl)
          cont(1, 6)
          cont(2, 0)
          body.tee(cp).i32(0xfffd).op(Op.i32Eq)
          body.if(() => {
            body.get(count).i32(2).op(Op.i32Shl).get(list).op(Op.i32Add).get(position).mem(Op.i32Store, 2, 0)
            body.get(count).i32(1).op(Op.i32Add).set(count)
          })
          unit(0, () => body.get(cp))
          step(3, 1, again)
        })
        body.get(localValue).i32(0x07).op(Op.i32And).i32(18).op(Op.i32Shl)
        cont(1, 12)
        cont(2, 6)
        cont(3, 0)
        body.i32(0x10000).op(Op.i32Sub).set(cp)
        unit(0, () => body.get(cp).i32(10).op(Op.i32ShrU).i32(0xd800).op(Op.i32Or))
        unit(1, () => body.get(cp).i32(0x3ff).op(Op.i32And).i32(0xdc00).op(Op.i32Or))
        step(4, 2, again)
      })
    )
    body.get(count)
    return index
  }

  /** The decoder of a built-in encoding: `(p) -> code point | -1 | -2`, the width in `G.w`. */
  private decoder(enc: Encoding<any>): number {
    const known = this.decoders.get(enc)
    if (known !== undefined) return known
    const [index, body] = this.reserve(Ty.rule)
    this.decoders.set(enc, index)
    const firstLocalValue = body.local()
    const secondLocalValue = body.local()
    const ret = (code: () => void, width: number) => {
      body.i32(width).gset(group.w)
      code()
      body.op(Op.return)
    }
    const fail = (code: number) => body.i32(code).op(Op.return)
    const at = (position: number) => this.load(body, 0, position)
    const inRange = (position: number) => this.end(body.get(0).i32(position).op(Op.i32Add)).op(Op.i32GeU)
    if (enc === string) {
      at(0)
      body.tee(firstLocalValue).i32(0xf800).op(Op.i32And).i32(0xd800).op(Op.i32Ne)
      body.if(() => ret(() => body.get(firstLocalValue), 1))
      body.get(firstLocalValue).i32(0xdbff).op(Op.i32LeU)
      body.if(() => {
        inRange(1)
        body.if(() => fail(-2))
        at(1)
        body.tee(secondLocalValue).i32(0xfc00).op(Op.i32And).i32(0xdc00).op(Op.i32Eq)
        body.if(() => ret(() => pair(body, firstLocalValue, secondLocalValue), 2))
      })
      fail(-1)
    } else if (enc === utf16le || enc === utf16be) {
      const [lo, hi] = enc === utf16le ? [0, 1] : [1, 0]
      const unitAt = (position: number) => {
        at(position + lo)
        at(position + hi)
        body.i32(8).op(Op.i32Shl, Op.i32Or)
      }
      inRange(1)
      body.if(() => fail(-2))
      unitAt(0)
      body.tee(firstLocalValue).i32(0xf800).op(Op.i32And).i32(0xd800).op(Op.i32Ne)
      body.if(() => ret(() => body.get(firstLocalValue), 2))
      body.get(firstLocalValue).i32(0xdbff).op(Op.i32GtU)
      body.if(() => fail(-1))
      inRange(3)
      body.if(() => fail(-2))
      unitAt(2)
      body.tee(secondLocalValue).i32(0xfc00).op(Op.i32And).i32(0xdc00).op(Op.i32Eq)
      body.if(() => ret(() => pair(body, firstLocalValue, secondLocalValue), 4))
      fail(-1)
    } else {
      // UTF-8, as `decodeUtf8`
      const localValue = body.local()
      const value = body.local()
      const cont = (length: number) => body.get(length).i32(0xc0).op(Op.i32And).i32(0x80).op(Op.i32Ne)
      /** Fails unless the second byte, in `d`, may follow the lead byte: `left` and `b` are the leads with a range of their own. */
      const second = (left: readonly [number, number, number], scores: readonly [number, number, number]) => {
        body.get(firstLocalValue).i32(left[0]).op(Op.i32Eq)
        body.ifI32(
          () => body.get(secondLocalValue).i32(left[1]).op(Op.i32Sub).i32(left[2]).op(Op.i32GtU),
          () => {
            body.get(firstLocalValue).i32(scores[0]).op(Op.i32Eq)
            body.ifI32(
              () => body.get(secondLocalValue).i32(scores[1]).op(Op.i32Sub).i32(scores[2]).op(Op.i32GtU),
              () => cont(secondLocalValue)
            )
          }
        )
        body.if(() => fail(-1))
      }
      /** Reads the continuation byte `left` into local `right`, failing if it is missing or malformed. */
      const next = (left: number, right: number) => {
        inRange(left)
        body.if(() => fail(-2))
        at(left)
        body.set(right)
        cont(right)
        body.if(() => fail(-1))
      }
      at(0)
      body.tee(firstLocalValue).i32(0x80).op(Op.i32LtU)
      body.if(() => ret(() => body.get(firstLocalValue), 1))
      body.get(firstLocalValue).i32(0xc2).op(Op.i32LtU)
      body.if(() => fail(-1))
      inRange(1)
      body.if(() => fail(-2))
      at(1)
      body.set(secondLocalValue)
      body.get(firstLocalValue).i32(0xe0).op(Op.i32LtU)
      body.if(() => {
        cont(secondLocalValue)
        body.if(() => fail(-1))
        ret(() => {
          body.get(firstLocalValue).i32(0x1f).op(Op.i32And).i32(6).op(Op.i32Shl)
          body.get(secondLocalValue).i32(0x3f).op(Op.i32And).op(Op.i32Or)
        }, 2)
      })
      body.get(firstLocalValue).i32(0xf0).op(Op.i32LtU)
      body.if(() => {
        // Overlong (E0 80..9F) and surrogates (ED A0..BF)
        second([0xe0, 0xa0, 0x1f], [0xed, 0x80, 0x1f])
        next(2, localValue)
        ret(() => {
          body.get(firstLocalValue).i32(0x0f).op(Op.i32And).i32(12).op(Op.i32Shl)
          body.get(secondLocalValue).i32(0x3f).op(Op.i32And).i32(6).op(Op.i32Shl).op(Op.i32Or)
          body.get(localValue).i32(0x3f).op(Op.i32And).op(Op.i32Or)
        }, 3)
      })
      body.get(firstLocalValue).i32(0xf5).op(Op.i32LtU)
      body.if(() => {
        // Overlong (F0 80..8F) and above U+10FFFF (F4 90..BF)
        second([0xf0, 0x90, 0x2f], [0xf4, 0x80, 0x0f])
        next(2, localValue)
        next(3, value)
        ret(() => {
          body.get(firstLocalValue).i32(0x07).op(Op.i32And).i32(18).op(Op.i32Shl)
          body.get(secondLocalValue).i32(0x3f).op(Op.i32And).i32(12).op(Op.i32Shl).op(Op.i32Or)
          body.get(localValue).i32(0x3f).op(Op.i32And).i32(6).op(Op.i32Shl).op(Op.i32Or)
          body.get(value).i32(0x3f).op(Op.i32And).op(Op.i32Or)
        }, 4)
      })
      fail(-1)
    }
    return index
  }

  /**
   * `scanFloatString` / `scanFloatBytes` at `p`: returns where the number
   * ends, with its value in `G.f`; -1 when the text doesn't start like a
   * decimal number; -2 when the float parser fails there. Numbers with more
   * than 15 significant digits or an exponent beyond ±22 are converted by
   * the JavaScript scan, so the value is always `Number`'s.
   */
  private scanFloat(enc: Enc): number {
    const known = enc === undefined ? this.tokenFloatScanner : (this.floatScanners.get(enc) ?? -1)
    if (known >= 0) return known
    const [index, body] = this.reserve(Ty.rule)
    if (enc === undefined) this.tokenFloatScanner = index
    else this.floatScanners.set(enc, index)
    // Decimal notation is ASCII: one unit per character in every encoding read here
    const currentUndefined = enc === undefined ? undefined : this.reader(enc)
    const width = currentUndefined?.width ?? 1
    const unit = (offset: number) =>
      currentUndefined === undefined ? this.load(body, offset) : currentUndefined.unit(body, offset)
    const position = 0
    const firstLocalValue = body.local()
    const digits = body.local()
    const e10 = body.local()
    const secondLocalValue = body.local()
    const innerIndex = body.local()
    const neg = body.local()
    const start = body.local()
    const high = body.localF64()
    const low = body.localF64()
    const firstLocalF64Value = body.localF64()
    const isDigit = () => body.get(firstLocalValue).i32(48).op(Op.i32Sub).i32(9).op(Op.i32LeU)
    /** `c = unit(k)`, or -1 if there is no whole unit at `offset` */
    const read = (offset: number) => {
      if (currentUndefined === undefined) this.end(body.get(offset)).op(Op.i32LtU)
      else currentUndefined.guard(body, offset)
      body.ifI32(
        () => unit(offset),
        () => body.i32(-1)
      )
      body.set(firstLocalValue)
    }
    const adv = (length: number) => body.get(length).i32(width).op(Op.i32Add).set(length)
    const inc = (length: number) => body.get(length).i32(1).op(Op.i32Add).set(length)
    const digit = (frac: boolean) => {
      body.get(digits).i32(15).op(Op.i32LtU)
      body.if(
        () => {
          body.get(firstLocalValue).i32(48).op(Op.i32Ne).get(high).f64(0).op(Op.f64Ne).op(Op.i32Or)
          body.if(() => {
            body
              .get(high)
              .f64(10)
              .op(Op.f64Mul)
              .get(firstLocalValue)
              .i32(48)
              .op(Op.i32Sub)
              .op(Op.f64ConvertI32U)
              .op(Op.f64Add)
            body.set(high)
            inc(digits)
          })
          if (frac) body.get(e10).i32(1).op(Op.i32Sub).set(e10)
        },
        () => {
          // Digits 16 to 19 go to `low`; the rest only scale the number
          const addLow = () =>
            body
              .get(low)
              .f64(10)
              .op(Op.f64Mul)
              .get(firstLocalValue)
              .i32(48)
              .op(Op.i32Sub)
              .op(Op.f64ConvertI32U)
              .op(Op.f64Add)
              .set(low)
          body.get(digits).i32(19).op(Op.i32LtU)
          if (frac) {
            body.if(() => {
              addLow()
              body.get(e10).i32(1).op(Op.i32Sub).set(e10)
            })
          } else body.if(addLow, () => inc(e10))
          inc(digits)
        }
      )
    }
    body.get(position).set(start)
    read(position)
    body.get(firstLocalValue).i32(45).op(Op.i32Eq).get(firstLocalValue).i32(43).op(Op.i32Eq).op(Op.i32Or)
    body.if(
      () => {
        body.get(position).i32(width).op(Op.i32Add).set(innerIndex)
        read(innerIndex)
        isDigit()
        body.get(firstLocalValue).i32(46).op(Op.i32Eq).op(Op.i32Or).op(Op.i32Eqz)
        body.if(() => body.i32(-1).op(Op.return))
        adv(position)
      },
      () => {
        isDigit()
        body.get(firstLocalValue).i32(46).op(Op.i32Eq).op(Op.i32Or).op(Op.i32Eqz)
        body.if(() => body.i32(-1).op(Op.return))
      }
    )
    body.get(firstLocalValue).i32(46).op(Op.i32Ne)
    body.if(
      () => {
        body.loop((more) => {
          digit(false)
          adv(position)
          read(position)
          isDigit()
          body.brIf(more)
        })
        body.get(firstLocalValue).i32(46).op(Op.i32Eq)
        body.if(() => {
          adv(position)
          read(position)
        })
      },
      () => {
        adv(position)
        read(position)
        isDigit()
        body.op(Op.i32Eqz)
        body.if(() => body.i32(-2).op(Op.return))
      }
    )
    body.block((done) =>
      body.loop((more) => {
        isDigit()
        body.op(Op.i32Eqz).brIf(done)
        digit(true)
        adv(position)
        read(position)
        body.br(more)
      })
    )
    body.get(firstLocalValue).i32(32).op(Op.i32Or).i32(101).op(Op.i32Eq)
    body.if(() => {
      body.get(position).i32(width).op(Op.i32Add).set(innerIndex)
      read(innerIndex)
      body.get(firstLocalValue).i32(45).op(Op.i32Eq).set(neg)
      body.get(neg).get(firstLocalValue).i32(43).op(Op.i32Eq).op(Op.i32Or)
      body.if(() => {
        adv(innerIndex)
        read(innerIndex)
      })
      isDigit()
      body.if(() => {
        body.i32(0).set(secondLocalValue)
        body.loop((more) => {
          body.get(secondLocalValue).i32(1000000).op(Op.i32LtS)
          body.if(() =>
            body
              .get(secondLocalValue)
              .i32(10)
              .op(Op.i32Mul)
              .get(firstLocalValue)
              .i32(48)
              .op(Op.i32Sub)
              .op(Op.i32Add)
              .set(secondLocalValue)
          )
          adv(innerIndex)
          read(innerIndex)
          isDigit()
          body.brIf(more)
        })
        body
          .get(e10)
          .i32(0)
          .get(secondLocalValue)
          .op(Op.i32Sub)
          .get(secondLocalValue)
          .get(neg)
          .op(Op.select)
          .op(Op.i32Add)
          .set(e10)
        body.get(innerIndex).set(position)
      })
    })
    // The value
    unit(start)
    body.i32(45).op(Op.i32Eq).set(neg)
    body.get(high).f64(0).op(Op.f64Eq)
    body.if(() => {
      body.f64(-0).f64(0).get(neg).op(Op.select).gset(group.f)
      body.get(position).op(Op.return)
    })
    /** `exact[k]`, for `k` in local `length` (or `-l` when `negate`). */
    const pow = (length: number, negate = false) => {
      if (negate) body.i32(0).get(length).op(Op.i32Sub)
      else body.get(length)
      body.i32(3).op(Op.i32Shl).mem(Op.f64Load, 3, Pow10)
    }
    // As `decimal` (internal/numbers.ts): the same double operations, so the same doubles
    const ph = body.localF64()
    const pl = body.localF64()
    const secondLocalF64Value = body.localF64()
    const ah = body.localF64()
    const al = body.localF64()
    const bh = body.localF64()
    const bl = body.localF64()
    const wh = body.localF64()
    const wl = body.localF64()
    const xh = body.localF64()
    const xl = body.localF64()
    const pp = body.localF64()
    const err = body.localF64()
    const lowDigits = body.local()
    /** `twoProduct(a, b)`: `ph + pl` is exactly `a * b`. */
    const twoProduct = (left: () => void, right: () => void) => {
      left()
      right()
      body.op(Op.f64Mul).set(ph)
      body.f64(134217729)
      left()
      body.op(Op.f64Mul).set(secondLocalF64Value)
      body.get(secondLocalF64Value).get(secondLocalF64Value)
      left()
      body.op(Op.f64Sub).op(Op.f64Sub).set(ah)
      left()
      body.get(ah).op(Op.f64Sub).set(al)
      body.f64(134217729)
      right()
      body.op(Op.f64Mul).set(secondLocalF64Value)
      body.get(secondLocalF64Value).get(secondLocalF64Value)
      right()
      body.op(Op.f64Sub).op(Op.f64Sub).set(bh)
      right()
      body.get(bh).op(Op.f64Sub).set(bl)
      body.get(ah).get(bh).op(Op.f64Mul).get(ph).op(Op.f64Sub)
      body.get(ah).get(bl).op(Op.f64Mul).op(Op.f64Add)
      body.get(al).get(bh).op(Op.f64Mul).op(Op.f64Add)
      body.get(al).get(bl).op(Op.f64Mul).op(Op.f64Add).set(pl)
    }
    body.block((slow) => {
      body.get(digits).i32(19).op(Op.i32GtU).brIf(slow)
      body.get(e10).i32(22).op(Op.i32Add).i32(44).op(Op.i32GtU).brIf(slow)
      body.get(digits).i32(15).op(Op.i32LeU)
      body.if(
        () => {
          // Up to 15 digits: one exact multiplication or division (Clinger's fast path)
          body.get(e10).i32(0).op(Op.i32Eq)
          body.if(
            () => body.get(high).set(firstLocalF64Value),
            () => {
              body.get(e10).i32(0).op(Op.i32GtS)
              body.if(
                () => {
                  body.get(high)
                  pow(e10)
                  body.op(Op.f64Mul).set(firstLocalF64Value)
                },
                () => {
                  body.get(high)
                  pow(e10, true)
                  body.op(Op.f64Div).set(firstLocalF64Value)
                }
              )
            }
          )
        },
        () => {
          // 16 to 19 digits: double-double, kept when its error bound rounds to one double
          body.get(digits).i32(15).op(Op.i32Sub).set(lowDigits)
          twoProduct(
            () => body.get(high),
            () => pow(lowDigits)
          )
          body.get(ph).get(low).op(Op.f64Add).set(wh)
          body.get(pl).get(low).get(wh).get(ph).op(Op.f64Sub).op(Op.f64Sub).op(Op.f64Add).set(wl)
          body.get(e10).i32(0).op(Op.i32GeS)
          body.if(
            () => {
              pow(e10)
              body.set(pp)
              twoProduct(
                () => body.get(wh),
                () => body.get(pp)
              )
              body.get(ph).set(xh)
              body.get(pl).get(wl).get(pp).op(Op.f64Mul).op(Op.f64Add).set(xl)
            },
            () => {
              pow(e10, true)
              body.set(pp)
              body.get(wh).get(pp).op(Op.f64Div).set(xh)
              twoProduct(
                () => body.get(xh),
                () => body.get(pp)
              )
              body
                .get(wh)
                .get(ph)
                .op(Op.f64Sub)
                .get(pl)
                .op(Op.f64Sub)
                .get(wl)
                .op(Op.f64Add)
                .get(pp)
                .op(Op.f64Div)
                .set(xl)
            }
          )
          body.get(xh).get(xl).op(Op.f64Add).set(firstLocalF64Value)
          body
            .get(xh)
            .op(Op.f64Abs)
            .f64(1 / 2 ** 96)
            .op(Op.f64Mul)
            .set(err)
          body.get(xh).get(xl).get(err).op(Op.f64Add).op(Op.f64Add).get(firstLocalF64Value).op(Op.f64Ne).brIf(slow)
          body.get(xh).get(xl).get(err).op(Op.f64Sub).op(Op.f64Add).get(firstLocalF64Value).op(Op.f64Ne).brIf(slow)
        }
      )
      body.get(firstLocalF64Value).op(Op.f64Neg).get(firstLocalF64Value).get(neg).op(Op.select).gset(group.f)
      body.get(position).op(Op.return)
    })
    // Anything else: `Number`, in JavaScript
    body.get(start).get(position).call(Imp.float).gset(group.f)
    body.get(position)
    return index
  }
}

const unitsOf = (text: string): Array<number> =>
  globalThis.Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))

const utf8Encoder = /*#__PURE__*/ new TextEncoder()

/** The powers of ten that doubles represent exactly, as stored at `Pow10`. */
const powersOfTen: Uint8Array = /*#__PURE__*/ new Uint8Array(
  /*#__PURE__*/ new Float64Array(/*#__PURE__*/ globalThis.Array.from({ length: 23 }, (_, index) => 10 ** index)).buffer
)

// -----------------------------------------------------------------------------
// Building and running
// -----------------------------------------------------------------------------

/** Runtime helpers of the builder (`R`). */
const fromCharCode = String.fromCharCode

/**
 * The text of ASCII bytes. Short ones are built from their codes, about a
 * third faster than `utf8.text`, which tests every byte for a longer
 * sequence; long ones are decoded by `TextDecoder`.
 */
const ascii = (bytes: Uint8Array, start: number, end: number): string => {
  const difference = end - start
  if (difference > 24) return utf8.text(bytes, start, end)
  if (difference <= 4) {
    if (difference === 0) return ""
    if (difference === 1) return charOf(bytes[start] ?? outOfBounds(start))
    if (difference === 2)
      return fromCharCode(bytes[start] ?? outOfBounds(start), bytes[start + 1] ?? outOfBounds(start + 1))
    if (difference === 3)
      return fromCharCode(
        bytes[start] ?? outOfBounds(start),
        bytes[start + 1] ?? outOfBounds(start + 1),
        bytes[start + 2] ?? outOfBounds(start + 2)
      )
    return fromCharCode(
      bytes[start] ?? outOfBounds(start),
      bytes[start + 1] ?? outOfBounds(start + 1),
      bytes[start + 2] ?? outOfBounds(start + 2),
      bytes[start + 3] ?? outOfBounds(start + 3)
    )
  }
  let charCode = fromCharCode(
    bytes[start] ?? outOfBounds(start),
    bytes[start + 1] ?? outOfBounds(start + 1),
    bytes[start + 2] ?? outOfBounds(start + 2),
    bytes[start + 3] ?? outOfBounds(start + 3)
  )
  for (let index = start + 4; index < end; index++) charCode += charOf(bytes[index] ?? outOfBounds(index))
  return charCode
}

const runtime = { some: Option.some, none: Option.none, charOf, isPlainKey, addEntry, flushEntries, ascii }

/** A parser's value, as steps return it. */
type Value = ReturnType<Step>

/**
 * The generated builder. `bind` gives it the views of the memory, the
 * input and the state of a parse (again whenever the memory grows, which
 * replaces the views), `unbind` drops them; then `root` builds the value of
 * the root and `value` that of value island `w`, from the trace at index `i`.
 */
interface Builder {
  readonly bind: (
    t: Int32Array,
    f: Float64Array,
    input: string | Uint8Array,
    end: number,
    values: Array<Value>,
    state: State<any>
  ) => void
  readonly unbind: () => void
  readonly root: (i: number) => Value
  readonly value: (w: number, i: number) => Value
}

/** The state outside a parse: islands only run during one. */
const idle = /*#__PURE__*/ new State("")

const compileWasm = (root: ParserLike, kind: 0 | 1): Result.Result<Compiled, string> => {
  const wasmCompiler = new WasmCompiler(kind)
  wasmCompiler.countRefs(root)
  const rootIndex = wasmCompiler.rule(root, true)
  wasmCompiler.flush()
  const widen = kind === 0 ? wasmCompiler.widener() : -1
  const start = wasmCompiler.starter(rootIndex)
  if (wasmCompiler.functions.some(([, body]) => body.invalid)) return Result.fail("a branch to a label out of scope")
  const globals = [
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: I32, init: 0 },
    { type: F64, init: 0 }
  ]
  const tables = new Uint8Array(wasmCompiler.tables.length * TableSize)
  wasmCompiler.tables.forEach((table, index) => tables.set(table, index * TableSize))
  const bytes = encodeModule({
    types: [
      { params: [I32], results: [I32] },
      { params: [I32, I32], results: [I32] },
      { params: [], results: [I32] },
      { params: [I32, I32], results: [F64] },
      { params: [I32, I32, I32, I32, I32], results: [I32] }
    ],
    imports: [
      ["env", "island", Ty.pair],
      ["env", "grow", Ty.grow],
      ["env", "test", Ty.pair],
      ["env", "float", Ty.toF64],
      ["env", "check", Ty.pair]
    ],
    memoryPages: 2,
    functions: wasmCompiler.functions,
    globals,
    exports: [
      ["root", 0, rootIndex],
      ...(widen < 0 ? [] : [["widen", 0, widen] as const]),
      ["start", 0, start],
      ["mode", 3, group.mode],
      ["end", 3, group.end],
      ["len", 3, group.len],
      ["tp", 3, group.tp],
      ["tlim", 3, group.tlim],
      ["nv", 3, group.nv]
    ],
    data: [
      [0, tables],
      [Pow10, powersOfTen]
    ]
  })
  const source =
    `"use strict";let T,F,I,E,V,S,N=0;${wasmCompiler.builders.join("")}${wasmCompiler.valueFns.join("")}` +
    `const W=[${wasmCompiler.valueFns.map((_, index) => `w${index}`).join(",")}];` +
    `return{bind(t,f,inp,e,vals,s){T=t;F=f;I=inp;E=e;V=vals;S=s},unbind(){T=F=I=V=S=void 0},` +
    `root(i){return b${rootIndex}(i)},value(w,i){return W[w](i)}}`
  const build: Builder = new globalThis.Function("C", "R", source)(wasmCompiler.constants, runtime)
  return run(root, wasmCompiler, bytes, kind, build, source)
}

/** What a parse calls in an instance of a module: its functions are typed by the module's own type section. */
interface Entries {
  readonly widen: Function
  readonly start: Function
  readonly mode: WebAssembly.Global
}

/** A global of a module's exports. */
const exportedGlobal = (exports: WebAssembly.Exports, name: string): Result.Result<WebAssembly.Global, string> => {
  const exportValue = exports[name]
  return exportValue instanceof WebAssembly.Global ? Result.succeed(exportValue) : Result.fail(`no global ${name}`)
}

const run = (
  root: ParserLike,
  wasmCompiler: WasmCompiler,
  bytes: Uint8Array<ArrayBuffer>,
  kind: 0 | 1,
  build: Builder,
  source: string
): Result.Result<Compiled, string> => {
  let memory = new WebAssembly.Memory({ initial: 2 })
  // `memory.buffer` is slow to read: its size, as of the latest growth
  let size = memory.buffer.byteLength
  let i32 = new Int32Array(memory.buffer)
  let f64 = new Float64Array(memory.buffer)
  let u8 = new Uint8Array(memory.buffer)
  const views = () => {
    i32 = new Int32Array(memory.buffer)
    f64 = new Float64Array(memory.buffer)
    u8 = new Uint8Array(memory.buffer)
  }
  /**
   * Grows the memory to at least `bytes`, doubling it: false when that is
   * more than {@link MaxMemory}, or more than the engine will give.
   */
  const reserve = (bytes: number): boolean => {
    const pages = pagesToGrow(size, bytes, limits.maxMemory)
    if (pages <= 0) return pages === 0
    // `grow` throws a `RangeError` when the engine cannot allocate the pages
    const grown = Result.try(() => memory.grow(pages))
    if (Result.isFailure(grown)) return false
    size = memory.buffer.byteLength
    views()
    return true
  }
  const steps: Array<Step> = wasmCompiler.islands.map(
    ({ parser }) => jitBackend.build(parser, kind, false).step ?? parser.step
  )
  const used = wasmCompiler.islands.map(({ used }) => used)
  const tests = wasmCompiler.tests
  const checks = wasmCompiler.checks
  let state: State<any> = idle
  const values: Array<Value> = []
  const env = {
    island: (id: number, pos: number): number => {
      const currentState = state
      currentState.pos = pos
      const value = (steps[id] ?? outOfBounds(id))(currentState)
      if (value === Fail) return currentState.mode === "Cut" ? -2 : -1
      if (used[id]) values.push(value)
      return currentState.pos
    },
    // Doubles the memory, returning the new limit of the trace
    grow: (): number => {
      if (size >= limits.maxMemory || !reserve(Math.min(size * 2, limits.maxMemory))) throw new MemoryExhausted()
      // The views changed
      build.bind(i32, f64, state.input, state.end, values, state)
      return size - Slack
    },
    test: (id: number, cp: number): number => (tests[id] ?? outOfBounds(id))(cp),
    // A value island: the value of its parser, built from its trace at `from`, and the callback
    check: (id: number, from: number): number => {
      const currentState = state
      // `from` is a byte offset below 2 GiB (`MaxMemory`); unsigned all the same, were it ever not
      const value = (checks[id] ?? outOfBounds(id))(build.value(id, from >>> 2))
      if (value === Fail) {
        currentState.mode = "Backtrack"
        return 0
      }
      values.push(value)
      return 1
    },
    // The value of the float text at `[start, end)`, which is ASCII: one byte each, or a
    // byte and a zero byte in UTF-16
    float: (start: number, end: number): number => {
      const input: string | Uint8Array = state.input
      return toFloat(
        Predicate.isString(input) ? input.slice(start, end) : latin1.text(input, start, end).replace(/\0/g, "")
      )
    }
  }
  const module = new WebAssembly.Module(bytes)
  /** The entry points of an instance of the module over `mem`. */
  const instantiate = (mem: WebAssembly.Memory): Result.Result<Entries, string> => {
    const exported = new WebAssembly.Instance(module, { env: { ...env, mem } }).exports
    const rootFn = exported.root
    if (!Predicate.isFunction(rootFn)) return Result.fail("no root function")
    const widenFn = kind === 0 ? exported.widen : rootFn
    if (!Predicate.isFunction(widenFn)) return Result.fail("no widen function")
    const startFn = exported.start
    if (!Predicate.isFunction(startFn)) return Result.fail("no start function")
    return Result.map(exportedGlobal(exported, "mode"), (mode) => ({ widen: widenFn, start: startFn, mode }))
  }
  const first = instantiate(memory)
  if (Result.isFailure(first)) return Result.fail(first.failure)
  let entries = first.success
  let busy = false
  /** The JIT's step for the parser, built on first use. */
  let fallback: Step = (value) => {
    fallback = jitBackend.build(root, kind, false).step ?? root.step
    return fallback(value)
  }
  /** Copies the input into memory, scans it and builds the value. */
  /**
   * Copies a string's UTF-16 units into memory, at `staging` for its UTF-8
   * (see `widener`): standard `ArrayBuffer` views and `TextEncoder`, so the
   * same code runs everywhere, and a memory backed by a `SharedArrayBuffer`
   * would take it as well.
   */
  const copyString = (input: string, staging: number) => {
    const { written } = utf8Encoder.encodeInto(input, u8.subarray(staging, staging + 3 * input.length))
    const replaced: number = entries.widen(staging, written)
    if (replaced === 0) return
    // U+FFFD in the string, or a lone surrogate that `encodeInto` replaced by it: its unit, as it is
    const view = new DataView(memory.buffer)
    const list = (staging + written + 3) >> 2
    for (let row = 0; row < replaced; row++) {
      const at = i32[list + row] ?? outOfBounds(list + row)
      view.setUint16(Input + 2 * at, input.charCodeAt(at), true)
    }
  }
  /** The string whose units are in memory, if any (`""`: none). */
  let copied = ""
  const parse = (value: State<any>): Value => {
    const input: string | Uint8Array = value.input
    const count = input.length
    // Strings are staged where the trace goes (see `layout`)
    const { reserve: needed, traceStart } = layout(count, kind)
    if (!reserve(needed)) throw new MemoryExhausted()
    if (Predicate.isString(input)) {
      // Strings never change: one already in memory (parsed again, or from another offset) stays there
      if (input !== copied) {
        copied = ""
        copyString(input, traceStart)
        copied = input
      }
    } else {
      // Bytes may change between parses: copy what the scan can read, from the cursor to the end
      u8.set(value.pos === 0 && value.end === count ? input : input.subarray(value.pos, value.end), Input + value.pos)
    }
    values.length = 0
    state = value
    build.bind(i32, f64, input, value.end, values, value)
    const startValue: number = entries.start(value.pos, value.end, count, traceStart, size - Slack)
    if (startValue < 0) {
      value.mode = entries.mode.value === Cut ? "Cut" : "Backtrack"
      return Fail
    }
    value.pos = startValue
    return build.root(traceStart >>> 2)
  }
  /**
   * Gives the module a new memory of the initial size, dropping the one a
   * large parse grew (and the string it held). An instance is bound to its
   * memory, so the module is instantiated again; its data segments fill
   * the tables in.
   */
  const release = () => {
    const fresh = new WebAssembly.Memory({ initial: 2 })
    const next = instantiate(fresh)
    // The module instantiated once already, with these imports; were it to fail, the grown memory stays
    if (Result.isFailure(next)) return
    memory = fresh
    size = fresh.buffer.byteLength
    views()
    copied = ""
    entries = next.success
  }
  /** The bytes copied by the latest parse: parsing them again from further on is a driver at work. */
  let lastBytes: Uint8Array = new Uint8Array(0)
  /** The state of the parse `parsePending` runs: `Result.try` takes a function without arguments. */
  let pending: State<any> = idle
  const parsePending = () => parse(pending)
  const step: Step = (value) => {
    // A callback that parses with the same parser, while this one runs, runs the JIT
    if (busy) return fallback(value)
    const input: string | Uint8Array = value.input
    if (!Predicate.isString(input)) {
      // Bytes can change, so they are copied on every parse; a driver parsing one token at a time
      // from a large buffer would copy the rest of it for each token, where the JIT copies nothing
      const again = input === lastBytes && value.pos > 0 && value.end - value.pos > LargeRest
      lastBytes = input
      if (again) return fallback(value)
    }
    busy = true
    // Whatever happens (a callback may throw), the next parse starts afresh
    pending = value
    const from = value.pos
    const mode = value.mode
    const hintOffset = value.hintOffset
    const hintExpected = value.hintExpected
    const result = Result.try(parsePending)
    build.unbind()
    state = idle
    pending = idle
    busy = false
    values.length = 0
    if (size > ReleaseAbove) release()
    if (Result.isFailure(result)) {
      // The input, or its trace, needs more memory than there is: the JIT parses it in place
      if (result.failure instanceof MemoryExhausted) {
        // The state goes back to what it was when this run started, so the JIT's run is the only one
        // it shows. A compiled run records no failures or checkpoints (`state.compiledRun`) and is never
        // used with a tracer, recovery or a syntax builder; what an island's step can have written is
        // the cursor, the mode and a hint
        value.rewind(from)
        value.mode = mode
        value.hintOffset = hintOffset
        value.hintExpected = hintExpected
        return fallback(value)
      }
      throw result.failure
    }
    return result.success
  }
  return Result.succeed({
    backend: "wasm",
    step,
    guarded: false,
    fallbacks: wasmCompiler.fallbacks,
    error: undefined,
    source
  })
}

/**
 * The WebAssembly compiler as a backend. Streaming builds, array input and
 * environments without `WebAssembly` or `new Function` use the JIT, as does
 * a parser whose module fails to build.
 */
export const backend: Backend = {
  build: (parserLike, kind, resumable) => {
    if (resumable || kind === 2 || !supported()) return jitBackend.build(parserLike, kind, resumable)
    // `compileWasm` fails when the module can't be built here; a throw is a bug, and both use the JIT
    const built = Result.flatMap(
      Result.try(() => compileWasm(parserLike, kind)),
      (result) => result
    )
    return Result.match(built, {
      onSuccess: (compiled) => compiled,
      onFailure: (error) => ({ ...jitBackend.build(parserLike, kind, resumable), wasmError: error })
    })
  }
}

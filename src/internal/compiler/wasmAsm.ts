import { numberAt } from "../array.js"
/**
 * A small WebAssembly assembler for the WASM compiler: function bodies with
 * structured labels, and the binary module around them. It writes only the
 * instructions and sections that compiler uses.
 */

/** Value types. */
export const I32 = 0x7f
export const I64 = 0x7e
export const F64 = 0x7c
export const V128 = 0x7b
const Void = 0x40

/** Opcodes used by the compiler. */
export const Op = {
  unreachable: 0x00,
  block: 0x02,
  loop: 0x03,
  if: 0x04,
  else: 0x05,
  end: 0x0b,
  br: 0x0c,
  brIf: 0x0d,
  brTable: 0x0e,
  return: 0x0f,
  call: 0x10,
  drop: 0x1a,
  select: 0x1b,
  localGet: 0x20,
  localSet: 0x21,
  localTee: 0x22,
  globalGet: 0x23,
  globalSet: 0x24,
  i32Load: 0x28,
  i64Load: 0x29,
  f64Load: 0x2b,
  i32Load8U: 0x2d,
  i32Load16U: 0x2f,
  i32Store: 0x36,
  i64Store: 0x37,
  i32Store8: 0x3a,
  i32Store16: 0x3b,
  f64Store: 0x39,
  i32Const: 0x41,
  i64Const: 0x42,
  f64Const: 0x44,
  i32Eqz: 0x45,
  i32Eq: 0x46,
  i32Ne: 0x47,
  i32LtS: 0x48,
  i32LtU: 0x49,
  i32GtS: 0x4a,
  i32GtU: 0x4b,
  i32LeS: 0x4c,
  i32LeU: 0x4d,
  i32GeS: 0x4e,
  i32GeU: 0x4f,
  i64Eqz: 0x50,
  i64Ne: 0x52,
  f64Eq: 0x61,
  f64Ne: 0x62,
  i32Add: 0x6a,
  i32Sub: 0x6b,
  i32Mul: 0x6c,
  i32And: 0x71,
  i32Or: 0x72,
  i32Xor: 0x73,
  i32Shl: 0x74,
  i32ShrU: 0x76,
  i32Ctz: 0x68,
  i64And: 0x83,
  i64Or: 0x84,
  i64Shl: 0x86,
  i64ShrU: 0x88,
  f64Abs: 0x99,
  f64Neg: 0x9a,
  f64Add: 0xa0,
  f64Sub: 0xa1,
  f64Mul: 0xa2,
  f64Div: 0xa3,
  f64ConvertI32U: 0xb8
} as const

/** Unsigned LEB128. */
export const uleb = (count: number, out: Array<number> = []): Array<number> => {
  let shifted = count >>> 0
  do {
    let masked = shifted & 0x7f
    shifted >>>= 7
    if (shifted !== 0) masked |= 0x80
    out.push(masked)
  } while (shifted !== 0)
  return out
}

/** Signed LEB128 of a 32-bit integer. */
export const sleb = (count: number, out: Array<number> = []): Array<number> => {
  let combined = count | 0
  for (;;) {
    const masked = combined & 0x7f
    combined >>= 7
    if ((combined === 0 && (masked & 0x40) === 0) || (combined === -1 && (masked & 0x40) !== 0)) {
      out.push(masked)
      return out
    }
    out.push(masked | 0x80)
  }
}

/** SIMD opcodes, after the `0xfd` prefix. */
export const Simd = {
  v128Load: 0x00,
  v128Store: 0x0b,
  v128Const: 0x0c,
  i8x16Swizzle: 0x0e,
  i8x16Splat: 0x0f,
  i8x16Eq: 0x23,
  i8x16Ne: 0x24,
  v128Not: 0x4d,
  v128And: 0x4e,
  v128Or: 0x50,
  v128AnyTrue: 0x53,
  i8x16AllTrue: 0x63,
  i8x16Bitmask: 0x64,
  i8x16ShrU: 0x6d,
  i8x16RelaxedSwizzle: 0x100,
  i16x8ExtendLowI8x16U: 0x89,
  i16x8ExtendHighI8x16U: 0x8a
} as const

/** Signed LEB128 of a 64-bit integer. */
const sleb64 = (count: bigint, out: Array<number>): Array<number> => {
  let intN = BigInt.asIntN(64, count)
  for (;;) {
    const numberValue = Number(intN & 0x7fn)
    intN >>= 7n
    if ((intN === 0n && (numberValue & 0x40) === 0) || (intN === -1n && (numberValue & 0x40) !== 0)) {
      out.push(numberValue)
      return out
    }
    out.push(numberValue | 0x80)
  }
}

/** A branch target: a block, a loop or an `if`. */
export class Label {
  readonly _label = true
}

/**
 * The body of a function being written: its code, its locals (after the
 * parameters) and the stack of labels that branches refer to.
 */
export class Body {
  readonly code: Array<number> = []
  /** The types of the locals after the parameters. */
  private readonly types: Array<number> = []
  private readonly labels: Array<Label> = []
  private next: number
  /** Trace writes since the last check that dominates the code that follows (see the compiler). */
  writes = 0
  /** The local holding the trace pointer, in the compiler's rule functions. */
  tp = -1
  /** The local holding the end of the input, in the compiler's rule functions (-1: read the global). */
  endLocal = -1

  constructor(readonly params: number) {
    this.next = params
  }

  /** A new local of type `i32`. */
  local(): number {
    this.types.push(I32)
    return this.next++
  }

  /** A new local of type `i64`. */
  localI64(): number {
    this.types.push(I64)
    return this.next++
  }

  /** A new local of type `v128`. */
  localV128(): number {
    this.types.push(V128)
    return this.next++
  }

  /** A new local of type `f64`. */
  localF64(): number {
    this.types.push(F64)
    return this.next++
  }

  /** The locals declaration, in index order (runs of one type each). */
  locals(): Array<number> {
    const groups: Array<[number, number]> = []
    for (const type of this.types) {
      const last = groups[groups.length - 1]
      if (last !== undefined && last[1] === type) last[0]++
      else groups.push([1, type])
    }
    const out = uleb(groups.length)
    for (const [count, type] of groups) {
      uleb(count, out)
      out.push(type)
    }
    return out
  }

  op(...bytes: ReadonlyArray<number>): this {
    for (const byte of bytes) this.code.push(byte)
    return this
  }

  i32(count: number): this {
    this.code.push(Op.i32Const)
    sleb(count, this.code)
    return this
  }

  i64(count: bigint): this {
    this.code.push(Op.i64Const)
    sleb64(count, this.code)
    return this
  }

  f64(xValue: number): this {
    this.code.push(Op.f64Const)
    const bytes = new Uint8Array(new Float64Array([xValue]).buffer)
    for (const byte of bytes) this.code.push(byte)
    return this
  }

  get(length: number): this {
    this.code.push(Op.localGet)
    uleb(length, this.code)
    return this
  }

  set(length: number): this {
    this.code.push(Op.localSet)
    uleb(length, this.code)
    return this
  }

  tee(length: number): this {
    this.code.push(Op.localTee)
    uleb(length, this.code)
    return this
  }

  gget(group: number): this {
    this.code.push(Op.globalGet)
    uleb(group, this.code)
    return this
  }

  gset(group: number): this {
    this.code.push(Op.globalSet)
    uleb(group, this.code)
    return this
  }

  call(value: number): this {
    this.code.push(Op.call)
    uleb(value, this.code)
    return this
  }

  /** `v128.const` of sixteen bytes. */
  v128(bytes: ArrayLike<number>): this {
    this.code.push(0xfd)
    uleb(Simd.v128Const, this.code)
    for (let index = 0; index < 16; index++) this.code.push((bytes[index] ?? 0) & 0xff)
    return this
  }

  /** A SIMD instruction, with a memory access's alignment and offset for loads and stores. */
  simd(op: number, align = -1, offset = 0): this {
    this.code.push(0xfd)
    uleb(op, this.code)
    if (align >= 0) {
      uleb(align, this.code)
      uleb(offset, this.code)
    }
    return this
  }

  /** A memory access with an alignment exponent and a constant offset. */
  mem(op: number, align: number, offset: number): this {
    this.code.push(op)
    uleb(align, this.code)
    uleb(offset, this.code)
    return this
  }

  /** `block ... end`: a branch to its label exits the block. */
  block(body: (exit: Label) => void): this {
    return this.structured(Op.block, body)
  }

  /** `loop ... end`: a branch to its label restarts the loop. */
  loop(body: (again: Label) => void): this {
    return this.structured(Op.loop, body)
  }

  /** `if ... (else ...) end` on the `i32` at the top of the stack. */
  if(then: () => void, otherwise?: () => void): this {
    this.code.push(Op.if, Void)
    this.labels.push(new Label())
    then()
    if (otherwise !== undefined) {
      this.code.push(Op.else)
      otherwise()
    }
    this.labels.pop()
    this.code.push(Op.end)
    return this
  }

  /** `if (result i32) ... else ... end`. */
  ifI32(then: () => void, otherwise: () => void): this {
    this.code.push(Op.if, I32)
    this.labels.push(new Label())
    then()
    this.code.push(Op.else)
    otherwise()
    this.labels.pop()
    this.code.push(Op.end)
    return this
  }

  private structured(op: number, body: (label: Label) => void): this {
    const label = new Label()
    this.code.push(op, Void)
    this.labels.push(label)
    body(label)
    this.labels.pop()
    this.code.push(Op.end)
    return this
  }

  /**
   * Whether a branch went to a label out of scope: a bug in the compiler,
   * which then refuses the function (see the WebAssembly compiler).
   */
  invalid = false

  private depth(label: Label): number {
    const index = this.labels.lastIndexOf(label)
    if (index < 0) this.invalid = true
    return this.labels.length - 1 - index
  }

  br(label: Label): this {
    this.code.push(Op.br)
    uleb(this.depth(label), this.code)
    return this
  }

  brIf(label: Label): this {
    this.code.push(Op.brIf)
    uleb(this.depth(label), this.code)
    return this
  }

  /** `br_table`: `targets[i]` for the index at the top of the stack, `otherwise` out of range. */
  brTable(targets: ReadonlyArray<Label>, otherwise: Label): this {
    this.code.push(Op.brTable)
    uleb(targets.length, this.code)
    for (const target of targets) uleb(this.depth(target), this.code)
    uleb(this.depth(otherwise), this.code)
    return this
  }
}

/** A function type: parameter and result types. */
export interface FuncType {
  readonly params: ReadonlyArray<number>
  readonly results: ReadonlyArray<number>
}

/** A global: its type, whether it is mutable, and its initial value. */
export interface Global {
  readonly type: number
  readonly init: number
}

/** What a module is made of. */
export interface ModuleSpec {
  readonly types: ReadonlyArray<FuncType>
  /** Imported functions: module, name, type index. */
  readonly imports: ReadonlyArray<readonly [string, string, number]>
  /** The imported memory (module "env", name "mem"). */
  readonly memoryPages: number
  /** Defined functions: type index and body. */
  readonly functions: ReadonlyArray<readonly [number, Body]>
  readonly globals: ReadonlyArray<Global>
  /** Exported functions and globals: name, kind (0 function, 3 global), index. */
  readonly exports: ReadonlyArray<readonly [string, 0 | 3, number]>
  /** Active data segments: offset and bytes. */
  readonly data: ReadonlyArray<readonly [number, Uint8Array]>
}

const utf8Encoder = /*#__PURE__*/ new TextEncoder()

/** Appends `bytes` to `out`. */
const append = (out: Array<number>, bytes: ArrayLike<number>): void => {
  for (let index = 0; index < bytes.length; index++) out.push(numberAt(bytes, index))
}

/** Appends a name: its length and its UTF-8 bytes. */
const name = (out: Array<number>, text: string): void => {
  const bytes = utf8Encoder.encode(text)
  uleb(bytes.length, out)
  append(out, bytes)
}

/** Appends a section: its id, its size, the number of its items and the items `write` appends. */
const section = <A>(
  out: Array<number>,
  id: number,
  items: ReadonlyArray<A>,
  write: (body: Array<number>, item: A) => void
) => {
  const body = uleb(items.length)
  for (const item of items) write(body, item)
  out.push(id)
  uleb(body.length, out)
  append(out, body)
}

const f64Bytes = (xValue: number): Uint8Array => new Uint8Array(new Float64Array([xValue]).buffer)

/** The binary module. */
export const encodeModule = (spec: ModuleSpec): Uint8Array<ArrayBuffer> => {
  const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  section(out, 1, spec.types, (body, funcType) => {
    body.push(0x60)
    uleb(funcType.params.length, body)
    append(body, funcType.params)
    uleb(funcType.results.length, body)
    append(body, funcType.results)
  })
  const memory: readonly [string, string, number] = ["env", "mem", -1]
  section(out, 2, [...spec.imports, memory], (body, [message, text, target]) => {
    name(body, message)
    name(body, text)
    if (target < 0) body.push(0x02, 0x00, ...uleb(spec.memoryPages))
    else body.push(0x00, ...uleb(target))
  })
  section(out, 3, spec.functions, (body, [target]) => uleb(target, body))
  section(out, 6, spec.globals, (body, global) => {
    if (global.type === F64) {
      body.push(F64, 0x01, Op.f64Const)
      append(body, f64Bytes(global.init))
    } else {
      body.push(I32, 0x01, Op.i32Const)
      sleb(global.init, body)
    }
    body.push(Op.end)
  })
  section(out, 7, spec.exports, (body, [text, kind, index]) => {
    name(body, text)
    body.push(kind)
    uleb(index, body)
  })
  section(out, 10, spec.functions, (body, [, fn]) => {
    const locals = fn.locals()
    uleb(locals.length + fn.code.length + 1, body)
    append(body, locals)
    append(body, fn.code)
    body.push(Op.end)
  })
  section(out, 11, spec.data, (body, [offset, bytes]) => {
    body.push(0x00, Op.i32Const)
    sleb(offset, body)
    body.push(Op.end)
    uleb(bytes.length, body)
    append(body, bytes)
  })
  return new Uint8Array(out)
}

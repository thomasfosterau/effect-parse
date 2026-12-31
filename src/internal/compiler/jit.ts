/**
 * The JIT: emits JavaScript source for a parser's description and builds
 * it with `new Function`.
 *
 * Every rule (the root, every `suspend` target and every non-leaf parser
 * with several parents) becomes a function `f(p)` taking the cursor and
 * returning the value, or `Fail`, leaving the new cursor in the register
 * `P`. Everything else is inlined as straight-line code, with labelled
 * blocks for failure. The cursor is a local; the input and its end are
 * hoisted into locals. Failures only set `state.mode`, as in the closure
 * compiler.
 *
 * Nodes without an inline form run their closure-compiled steps (which run
 * the interpreter for what they can't compile) on the shared state, with
 * `state.pos` kept in sync.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type { Encoding } from "../../Encoding.js"
import type { State } from "../../Input.js"
import { Fail } from "../../Input.js"
import type { Node, NodeOf, ParserLike } from "../node.js"
import { addEntry, flushEntries, fromEntries, isPlainKey } from "../entries.js"
import { Defer, NodeId, nodeOf, scansFloat } from "../node.js"
import { floatScan, floatTexts, scanFloatBytes, scanFloatString, toFloat } from "../numbers.js"
import { compileAny } from "../tokens.js"
import { Key } from "../key.js"
import * as Resume from "../resume.js"
import * as Stack from "../stack.js"
import {
  ShortText,
  charOf,
  fastLimit,
  latin1,
  string,
  textIn,
  utf16be,
  utf16le,
  utf8,
  utf8Text,
  validate
} from "../text.js"
import type { ClosureCompiler, CompiledRoot, Fallback, Step } from "./closure.js"
import { backend as closureBackend, createClosureCompiler, scanKey } from "./closure.js"
import { buildsEntries, pairOf } from "./entries.js"
import { countInlined, countRefs, isLeaf, isLetter, isSmall, lowerAscii, selectorOf } from "./graph.js"
import type { Backend } from "./registry.js"
import type { First } from "./first.js"
import { planAlt, Strict } from "./first.js"
import type { CharSet } from "./sets.js"
import { acceptTable, kindOfEncoding, reachesAbove, TableSize, textSet, tokenSet } from "./sets.js"
import { nextStop, SearchHead, StopCache, stopChars } from "./search.js"

import { at as arrayAt, outOfBounds, recordAt } from "../array.js"
/** Helpers available to generated code as `R`. */
const runtime = {
  StopCache,
  nextStop,
  take: Resume.take,
  save: Resume.save,
  has: Resume.has,
  Done: Resume.Done,
  /** Records the result of a resumed repetition (see `Resume.done`). */
  done: (state: State<any>, key: Key, entry: number, value: unknown, pos: number): void =>
    Resume.save(state, key, entry, new Resume.Done(value, pos)),
  isStackOverflow: Stack.isStackOverflow,
  tooDeep: Stack.tooDeep,
  some: Option.some,
  none: Option.none,
  charOf,
  scanFloatString,
  scanFloatBytes,
  isPlainKey,
  addEntry,
  flushEntries,
  /** `Text.taken`: the text of `[start, end)`, or `Fail` if it is malformed. */
  textOf: (enc: Encoding<any>, fast: number, state: State<any>, start: number, end: number): string | typeof Fail => {
    const input = state.input
    let currentStart = start
    // SAFETY: input kind 0 is a string input
    if (state.inputKind === 0)
      while (currentStart < end && (input as string).charCodeAt(currentStart) < fast) currentStart++
    // SAFETY: `Text` parsers are compiled natively, and so call this, on string (0) and byte (1) inputs only
    else
      while (currentStart < end && ((input as Uint8Array)[currentStart] ?? outOfBounds(currentStart)) < fast)
        currentStart++
    if (currentStart < end && validate(enc, state, currentStart, end) < 0) {
      state.mode = "Backtrack"
      return Fail
    }
    return textIn(enc, state, start, end)
  },
  utf8Text
}

let checked: FunctionConstructor | undefined
let supported = false

/**
 * Whether `new Function` works here (it doesn't under a Content Security
 * Policy). Checked once, and again if `globalThis.Function` is replaced.
 */
export const jitSupported = (): boolean => {
  if (checked !== globalThis.Function) {
    checked = globalThis.Function
    const fn = checked
    supported = Result.getOrElse(
      Result.try(() => fn("return true")() === true),
      () => false
    )
  }
  return supported
}

const BT = `$S.mode="Backtrack";`

const builtinEncodings: ReadonlySet<Encoding<any>> = /*#__PURE__*/ new Set([string, utf8, utf16le, utf16be, latin1])

/** How many units past the cursor a single token can depend on (see the closure compiler). */
const Margin = 4

/** How generated code reads the code units of an encoding (see `Emitter.reader`). */
interface Reader {
  readonly width: number
  readonly fast: number
  readonly guard: (i: string) => string
  readonly unit: (i: string) => string
}

/** Per generated function: its local variables. */
class Fn {
  readonly vars: Array<string> = []
}

/** The inclusive ranges of 1s in a table. */
const runsOf = (table: Uint8Array): Array<[number, number]> => {
  const out: Array<[number, number]> = []
  for (let index = 0; index < table.length; index++) {
    if (table[index] !== 1) continue
    let innerIndex = index
    while (innerIndex + 1 < table.length && table[innerIndex + 1] === 1) innerIndex++
    out.push([index, innerIndex])
    index = innerIndex
  }
  return out
}

/** A JavaScript expression testing `value` against ranges, or `undefined` if too long. */
const rangeTest = (runs: ReadonlyArray<readonly [number, number]>, value: string): string | undefined => {
  if (Array.isReadonlyArrayEmpty(runs)) return "false"
  if (runs.length > 4) return undefined
  return runs
    .map(([first, second]) => (first === second ? `${value}===${first}` : `(${value}>=${first}&&${value}<=${second})`))
    .join("||")
}

/** The inclusive ranges of `[0, size)` where `table[c] === value`. */
const runsWhere = (table: Uint8Array, size: number, value: 0 | 1): Array<[number, number]> => {
  const out: Array<[number, number]> = []
  for (let index = 0; index < size; index++) {
    if (table[index] !== value) continue
    let innerIndex = index
    while (innerIndex + 1 < size && table[innerIndex + 1] === value) innerIndex++
    out.push([index, innerIndex])
    index = innerIndex
  }
  return out
}

/** How many comparisons it takes to test a run of `[0, size)`. */
const runCost = ([first, second]: readonly [number, number], size: number): number =>
  first === second || first === 0 || second === size - 1 ? 1 : 2

/**
 * A JavaScript expression testing whether `value`, known to be in `[0, size)`,
 * is accepted by `table`, or `undefined` if that takes too many comparisons.
 * It tests the accepted runs or the rejected ones, whichever is cheaper:
 * `c!==34&&c!==92&&c>=32` rather than three two-sided ranges.
 */
const tableTest = (table: Uint8Array, value: string, size: number): string | undefined => {
  const accept = runsWhere(table, size, 1)
  const reject = runsWhere(table, size, 0)
  if (Array.isReadonlyArrayEmpty(accept)) return "false"
  if (Array.isReadonlyArrayEmpty(reject)) return "true"
  const cost = (runs: ReadonlyArray<readonly [number, number]>) =>
    runs.reduce((total, run) => total + runCost(run, size), 0)
  const acceptCost = cost(accept)
  const rejectCost = cost(reject)
  if (Math.min(acceptCost, rejectCost) > 6) return undefined
  const terms =
    acceptCost <= rejectCost
      ? accept
          .map(([first, second]) =>
            first === second
              ? `${value}===${first}`
              : first === 0
                ? `${value}<=${second}`
                : second === size - 1
                  ? `${value}>=${first}`
                  : `(${value}>=${first}&&${value}<=${second})`
          )
          .join("||")
      : reject
          .map(([first, second]) =>
            first === second
              ? `${value}!==${first}`
              : first === 0
                ? `${value}>${second}`
                : second === size - 1
                  ? `${value}<${first}`
                  : `(${value}<${first}||${value}>${second})`
          )
          .join("&&")
  return `(${terms})`
}

/**
 * A repetition that builds its own result (see `Emitter.entries`): `init`
 * starts it, `element(fail, check)` parses one element, runs `check` (the
 * repetition's loop check) and adds the element, and `finish` ends it.
 */
interface Collect {
  readonly init: string
  readonly element: (fail: string, check: string) => string
  readonly finish: string
  /** The variable holding the result. */
  readonly value: string
  /** In a resumable build: more fields of a checkpoint (`name:variable,`), and the code restoring them from `cp`. */
  readonly saved: string
  readonly restore: string
}

class Emitter {
  readonly constants: Array<unknown> = []
  private readonly constantIndex = new Map<unknown, number>()
  readonly functions: Array<string> = []
  /** Declarations of the steps of `combinator` parsers, which run once the module's variables exist. */
  readonly steps: Array<string> = []
  private readonly combinators = new Map<Node, string>()
  private readonly rules: readonly [Map<ParserLike, string>, Map<ParserLike, string>] = [new Map(), new Map()]
  private readonly refs: WeakMap<ParserLike, number>
  /** How many parsers have been inlined (see `countInlined`). */
  private inlined = 0
  private readonly closure: ClosureCompiler
  private next = 0

  constructor(
    readonly root: ParserLike,
    readonly kind: 0 | 1 | 2,
    readonly resumable = false
  ) {
    this.closure = createClosureCompiler(kind, resumable)
    this.refs = countRefs(root)
  }

  get fallbacks(): ReadonlyArray<Fallback> {
    return this.closure.fallbacks
  }

  const(value: unknown): string {
    let index = this.constantIndex.get(value)
    if (index === undefined) {
      index = this.constants.length
      this.constants.push(value)
      this.constantIndex.set(value, index)
    }
    return `c${index}`
  }

  /** The text of `[start, p)` in `enc`: UTF-8 decodes through the state's ASCII run (see `utf8Text`). */
  text(enc: Encoding<any>, start: string): string {
    const text = `${this.const(enc.text)}(I,${start},p)`
    // Short strings are built by hand, which no run helps
    return enc === utf8 ? `(p-${start}>${ShortText}?R.utf8Text($S,${start},p):${text})` : text
  }

  /**
   * A count or bound as source text. Every number a description contributes
   * to the generated source is written here, so nothing but a non-negative
   * integer can reach it: a bound is a `number` only in the types, and a
   * string written as given would run as code.
   */
  num(count: number): string {
    if (!Number.isSafeInteger(count) || count < 0)
      throw new TypeError("effect-parse: a compiled bound must be a non-negative integer")
    return String(count)
  }

  /** A JavaScript literal for simple values, otherwise a constant. */
  lit(value: unknown): string {
    if (value === undefined) return "void 0"
    if (value === null || Predicate.isBoolean(value)) return String(value)
    if (Predicate.isNumber(value) && Number.isFinite(value) && !Object.is(value, -0)) return String(value)
    if (Predicate.isString(value) && value.length < 64) return JSON.stringify(value)
    return this.const(value)
  }

  v(fn: Fn): string {
    const name = `v${this.next++}`
    fn.vars.push(name)
    return name
  }

  label(): string {
    return `L${this.next++}`
  }

  unit(id: string): string {
    return this.kind === 0 ? `I.charCodeAt(${id})` : `I[${id}]`
  }

  /**
   * How generated code reads an encoding's code units: units below `fast`
   * are whole code points, `width` input units long. `guard(i)` says that a
   * whole unit is available at `i`.
   */
  reader(enc: Encoding<any>): Reader {
    if (enc === utf16le || enc === utf16be) {
      const [lo, hi] = enc === utf16le ? ["", "+1"] : ["+1", ""]
      return {
        width: 2,
        fast: 0xd800,
        guard: (id) => `${id}+1<E`,
        unit: (id) => `(I[${id}${lo}]|I[${id}${hi}]<<8)`
      }
    }
    return {
      width: 1,
      fast: enc.unit === 1 ? fastLimit(enc) : 0,
      guard: (id) => `${id}<E`,
      unit: (id) => this.unit(id)
    }
  }

  /** The function implementing a rule, generating it on first use. */
  rule(parserLike: ParserLike, used: boolean): string {
    const rules = this.rules[used ? 1 : 0]
    let name = rules.get(parserLike)
    if (name !== undefined) return name
    name = `f${this.next++}`
    rules.set(parserLike, name)
    const fn = new Fn()
    const out = used ? this.v(fn) : null
    const done = this.label()
    const body = this.inline(parserLike, used, out, `break ${done};`, fn, 0)
    this.functions.push(
      `function ${name}(p){const I=$I,E=$E${this.resumable ? ",L=$L" : ""};${Array.isArrayNonEmpty(fn.vars) ? `let ${fn.vars.join(",")};` : ""}` +
        `${done}:{${body}P=p;return ${out ?? "void 0"}}return F}`
    )
    return name
  }

  /**
   * Code for `parserLike`: on success it falls through with `parserLike` advanced and, when
   * `out` is given, the value in `out`; on failure it runs `fail`.
   */
  gen(parserLike: ParserLike, used: boolean, out: string | null, fail: string, fn: Fn, depth: number): string {
    const node = nodeOf(parserLike)
    if (Predicate.isTagged(node, "Suspend")) return this.call(this.rule(node.resolve(), used), out, fail)
    if (!isLeaf(node) && (((this.refs.get(parserLike) ?? 0) > 1 && !isSmall(parserLike)) || depth > 32)) {
      return this.call(this.rule(parserLike, used), out, fail)
    }
    return this.inline(parserLike, used, out, fail, fn, depth)
  }

  /**
   * In a resumable build: token code (which fails by breaking out of `bad`)
   * that read within `lookahead` units of the end of a partial input re-runs
   * interpreted, since it may have to report `Incomplete` there. Token code
   * leaves `parserLike` where it stopped reading, even when it fails.
   */
  private partialSafe(
    parserLike: ParserLike,
    code: string,
    bad: string,
    lookahead: number,
    out: string | null,
    fail: string,
    fn: Fn
  ): string {
    const ahead = Math.max(lookahead, Margin)
    const st = this.v(fn)
    const ok = this.v(fn)
    const text = this.v(fn)
    const leaf = this.label()
    // A scan that ran out of input in an earlier attempt resumes from its checkpoint, interpreted
    const key = scanKey(parserLike)
    const resumes = key === undefined ? "" : `if(p>L||!R.has($S,${this.const(key)},p))`
    return (
      `${st}=p;${ok}=false;${leaf}:{${resumes}{${bad}:{${code}${ok}=true;}` +
      `if(!$S.partial||p+${ahead}<=E){if(${ok})break ${leaf};${fail}}}` +
      `p=${st};$S.pos=p;${text}=${this.const(parserLike.step)}($S);if(${text}===F){${fail}}p=$S.pos;${out === null ? "" : `${out}=${text};`}}`
    )
  }

  /**
   * Token code for string and byte input, or the parser's step for input
   * the code can't read. In a resumable build, code that read within
   * `lookahead` units of the end of a partial input re-runs interpreted.
   */
  private leaf(
    parserLike: ParserLike,
    node: NodeOf<"Any" | "Literal" | "OneOf" | "TakeWhile">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    lookahead: number = Margin
  ): string {
    if (!this.native(node.encoding)) return this.delegate(parserLike, used, out, fail, fn)
    if (!this.resumable) return this.token(node, out, fail, fn) ?? this.delegate(parserLike, used, out, fail, fn)
    const bad = this.label()
    const code = this.token(node, out, `break ${bad};`, fn)
    if (code === undefined) return this.delegate(parserLike, used, out, fail, fn)
    return this.partialSafe(parserLike, code, bad, lookahead, out, fail, fn)
  }

  /** Whether a token parser reads array input as such (`Token`'s, on an array). */
  private array(enc: Encoding<any> | undefined): boolean {
    return this.kind === 2 && enc === undefined
  }

  /**
   * Token code for array input, built by `code` with its failure code. Its
   * set's predicate (or membership test) is called on the element, as the
   * interpreter calls it. In a resumable build, code that read the last
   * element of a partial input re-runs interpreted.
   */
  private arrayLeaf(
    parserLike: ParserLike,
    code: (fail: string) => string,
    out: string | null,
    fail: string,
    fn: Fn
  ): string {
    if (!this.resumable) return code(fail)
    const bad = this.label()
    return this.partialSafe(parserLike, code(`break ${bad};`), bad, 1, out, fail, fn)
  }

  private arrayAny(out: string | null, fail: string): string {
    return `if(p>=E){${BT}${fail}}${out === null ? "" : `${out}=I[p];`}p++;`
  }

  private arrayOneOf(node: NodeOf<"OneOf">, out: string | null, fail: string): string {
    const constText = this.const(compileAny(node.set).forCode.token)
    return `if(p>=E||${constText}(I[p])===${node.negate === true}){${BT}${fail}}${out === null ? "" : `${out}=I[p];`}p++;`
  }

  private arrayTakeWhile(node: NodeOf<"TakeWhile">, out: string | null, fail: string, fn: Fn): string {
    const constText = this.const(compileAny(node.set).forCode.token)
    const st = this.v(fn)
    const max = node.max === Infinity ? "" : `&&p-${st}<${this.num(node.max)}`
    return (
      `${st}=p;while(p<E${max}&&${constText}(I[p])!==${node.negate === true})p++;` +
      (node.min > 0 ? `if(p-${st}<${this.num(node.min)}){${BT}${fail}}` : "") +
      (out === null ? "" : `${out}=I.slice(${st},p);`)
    )
  }

  call(name: string, out: string | null, fail: string): string {
    if (out === null) return `if(${name}(p)===F){${fail}}p=P;`
    return `${out}=${name}(p);if(${out}===F){${fail}}p=P;`
  }

  /** Runs the closure-compiled step of `parserLike` on the shared state. */
  delegate(parserLike: ParserLike, used: boolean, out: string | null, fail: string, fn: Fn): string {
    const step = this.const(this.closure.compile(parserLike, used))
    const currentOut = out ?? this.v(fn)
    return `$S.pos=p;${currentOut}=${step}($S);if(${currentOut}===F){${fail}}p=$S.pos;`
  }

  private native(enc: Encoding<any> | undefined): boolean {
    return enc === undefined ? this.kind !== 2 : kindOfEncoding(enc) === this.kind
  }

  inline(parserLike: ParserLike, used: boolean, out: string | null, fail: string, fn: Fn, depth: number): string {
    this.inlined = countInlined(this.inlined)
    const node = nodeOf(parserLike)
    const set = (value: string) => (out === null ? "" : `${out}=${value};`)
    const sum = depth + 1
    switch (node._tag) {
      case "Succeed":
        return set(this.lit(node.value))
      case "Sync":
        return used ? set(`${this.const(node.evaluate)}()`) : ""
      case "Fail":
        return `$S.mode=${JSON.stringify(node.mode)};${fail}`
      case "Eof":
        return (
          `if(p<E){${BT}${fail}}` +
          // `eof`'s own failure: `Incomplete`, needing one more unit
          (this.resumable ? `if($S.partial){$S.incomplete(1);${fail}}` : "") +
          set("void 0")
        )
      case "Location":
        return set("p")
      case "RestLen":
        return set("E-p")
      case "Suspend":
        return this.call(this.rule(node.resolve(), used), out, fail)
      case "Any":
        if (this.array(node.encoding))
          return this.arrayLeaf(parserLike, (field) => this.arrayAny(out, field), out, fail, fn)
        return this.leaf(parserLike, node, used, out, fail, fn)
      case "OneOf":
        if (this.array(node.encoding))
          return this.arrayLeaf(parserLike, (field) => this.arrayOneOf(node, out, field), out, fail, fn)
        return this.leaf(parserLike, node, used, out, fail, fn)
      case "TakeWhile":
        if (this.array(node.encoding))
          return this.arrayLeaf(parserLike, (field) => this.arrayTakeWhile(node, out, field, fn), out, fail, fn)
        return this.leaf(parserLike, node, used, out, fail, fn)
      case "Literal":
        return this.leaf(parserLike, node, used, out, fail, fn, node.literal.length * 4)
      case "Escaped": {
        if (!this.native(node.encoding)) return this.delegate(parserLike, used, out, fail, fn)
        return this.escaped(parserLike, node, out, fail, fn, sum)
      }
      case "Map": {
        if (!used) return this.gen(node.self, false, null, fail, fn, sum)
        if (node.f === toFloat && out !== null) {
          const code = this.float(node, out, fail, fn, sum)
          if (code !== undefined) return code
        }
        // Streaming builds too: their checkpoints hold the object built so far
        if (node.f === fromEntries && out !== null && buildsEntries(node.self)) {
          return this.entries(node.self, out, fail, fn, sum)
        }
        const text = this.v(fn)
        return this.gen(node.self, true, text, fail, fn, sum) + set(`${this.const(node.f)}(${text})`)
      }
      case "As":
        return this.gen(node.self, false, null, fail, fn, sum) + (used ? set(this.lit(node.value)) : "")
      case "Tap": {
        const currentOut = out ?? this.v(fn)
        return this.gen(node.self, true, currentOut, fail, fn, sum) + `${this.const(node.f)}(${currentOut});`
      }
      case "TryMap":
      case "FilterMap": {
        const text = this.v(fn)
        const raw = this.v(fn)
        const [tag, field] = Predicate.isTagged(node, "TryMap") ? ["Success", "success"] : ["Some", "value"]
        return (
          this.gen(node.self, true, text, fail, fn, sum) +
          `${raw}=${this.const(node.f)}(${text});if(${raw}._tag!=="${tag}"){${BT}${fail}}${set(`${raw}.${field}`)}`
        )
      }
      case "FastPath": {
        // The fast path runs on the state; when it defers, the grammar runs from where it started
        const st = this.v(fn)
        const currentOut = out ?? this.v(fn)
        const done = this.label()
        return (
          `${st}=p;$S.pos=p;${currentOut}=${this.const(node.fast)}($S);` +
          `${done}:{if(${currentOut}!==${this.const(Defer)}){p=$S.pos;break ${done}}p=${st};` +
          `${this.gen(node.self, used, out, fail, fn, sum)}}`
        )
      }
      case "MapOrFail": {
        const text = this.v(fn)
        const currentOut = out ?? this.v(fn)
        return (
          this.gen(node.self, true, text, fail, fn, sum) +
          `${currentOut}=${this.const(node.f)}(${text});if(${currentOut}===F){${BT}${fail}}`
        )
      }
      case "Filter": {
        const currentOut = out ?? this.v(fn)
        return (
          this.gen(node.self, true, currentOut, fail, fn, sum) +
          `if(!${this.const(node.predicate)}(${currentOut})){${BT}${fail}}`
        )
      }
      case "FlatMap": {
        const text = this.v(fn)
        const currentOut = out ?? this.v(fn)
        this.closure.note(parserLike, node, "the parser returned by the function runs interpreted")
        return (
          this.gen(node.self, true, text, fail, fn, sum) +
          `$S.pos=p;${currentOut}=${this.const(node.f)}(${text}).step($S);if(${currentOut}===F){${fail}}p=$S.pos;`
        )
      }
      case "Taken": {
        if (node.encoding !== undefined && !this.native(node.encoding))
          return this.delegate(parserLike, used, out, fail, fn)
        const st = this.v(fn)
        const body = `${st}=p;` + this.gen(node.self, false, null, fail, fn, sum)
        if (out === null && node.encoding === undefined) return body
        if (node.encoding === undefined) {
          return (
            body +
            set(this.kind === 0 ? `I.slice(${st},p)` : this.kind === 1 ? `I.subarray(${st},p)` : `$S.slice(${st},p)`)
          )
        }
        const currentOut = out ?? this.v(fn)
        const enc = this.const(node.encoding)
        return (
          body + `${currentOut}=R.textOf(${enc},${fastLimit(node.encoding)},$S,${st},p);if(${currentOut}===F){${fail}}`
        )
      }
      case "WithTaken":
      case "WithSpan": {
        const st = this.v(fn)
        const text = this.v(fn)
        const extra = Predicate.isTagged(node, "WithSpan") ? `{start:${st},end:p}` : `$S.slice(${st},p)`
        return `${st}=p;` + this.gen(node.self, true, text, fail, fn, sum) + set(`[${text},${extra}]`)
      }
      case "MapSpan": {
        if (!used) return this.gen(node.self, false, null, fail, fn, sum)
        const st = this.v(fn)
        const text = this.v(fn)
        return (
          `${st}=p;` + this.gen(node.self, true, text, fail, fn, sum) + set(`${this.const(node.f)}(${text},${st},p)`)
        )
      }
      case "Span": {
        const st = this.v(fn)
        return `${st}=p;` + this.gen(node.self, false, null, fail, fn, sum) + set(`{start:${st},end:p}`)
      }
      case "Mode": {
        const ok = this.label()
        const bad = this.label()
        return (
          `${ok}:{${bad}:{${this.gen(node.self, used, out, `break ${bad};`, fn, sum)}break ${ok};}` +
          `if($S.mode===${JSON.stringify(node.from)})$S.mode=${JSON.stringify(node.to)};${fail}}`
        )
      }
      case "Context":
      case "Expected":
      case "Quiet":
      case "MapError":
      case "OrFail":
      case "Trace":
      case "Syntax":
      case "RetryAfter":
        return this.gen(node.self, used, out, fail, fn, sum)
      case "ResumeAfter": {
        if (!used) return this.gen(node.self, false, null, fail, fn, sum)
        const text = this.v(fn)
        return this.gen(node.self, true, text, fail, fn, sum) + set(`R.some(${text})`)
      }
      case "Opt":
      case "OrElseSucceed": {
        const st = this.v(fn)
        const ok = this.label()
        const bad = this.label()
        const text = out === null ? null : this.v(fn)
        const some = Predicate.isTagged(node, "Opt") ? `R.some(${text})` : `${text}`
        const orElse = Predicate.isTagged(node, "Opt") ? "R.none()" : `${this.const(node.value)}()`
        return (
          `${st}=p;${ok}:{${bad}:{${this.gen(node.self, used, text, `break ${bad};`, fn, sum)}${set(some)}break ${ok};}` +
          `if($S.mode!=="Backtrack"){${fail}}p=${st};${set(orElse)}}`
        )
      }
      case "Peek": {
        const st = this.v(fn)
        return `${st}=p;${this.gen(node.self, used, out, fail, fn, sum)}p=${st};`
      }
      case "Not": {
        const st = this.v(fn)
        const ok = this.label()
        const bad = this.label()
        return (
          `${st}=p;${ok}:{${bad}:{${this.gen(node.self, false, null, `break ${bad};`, fn, sum)}p=${st};${BT}${fail}}` +
          `if($S.mode!=="Backtrack"){${fail}}p=${st};}${set("void 0")}`
        )
      }
      case "Seq":
        return this.seq(node, used, out, fail, fn, sum)
      case "Struct": {
        if (out === null) return node.parsers.map((parser) => this.gen(parser, false, null, fail, fn, sum)).join("")
        const vars = node.parsers.map(() => this.v(fn))
        const code = node.parsers
          .map((parser, index) => this.gen(parser, true, vars[index] ?? outOfBounds(index), fail, fn, sum))
          .join("")
        if (node.keys.includes("__proto__")) {
          return (
            code +
            `${out}={};` +
            node.keys
              .map((key, index) => `${out}[${JSON.stringify(key)}]=${vars[index] ?? outOfBounds(index)};`)
              .join("")
          )
        }
        return (
          code +
          `${out}={${node.keys.map((key, index) => `${JSON.stringify(key)}:${vars[index] ?? outOfBounds(index)}`).join(",")}};`
        )
      }
      case "SeqWith": {
        if (out === null) return node.parsers.map((parser) => this.gen(parser, false, null, fail, fn, sum)).join("")
        const vars = node.parsers.map(() => this.v(fn))
        const code = node.parsers
          .map((parser, index) => this.gen(parser, true, vars[index] ?? outOfBounds(index), fail, fn, sum))
          .join("")
        return code + `${out}=${this.const(node.f)}(${vars.join(",")});`
      }
      case "ZipWith": {
        if (out === null)
          return this.gen(node.self, false, null, fail, fn, sum) + this.gen(node.that, false, null, fail, fn, sum)
        const firstText = this.v(fn)
        const secondText = this.v(fn)
        return (
          this.gen(node.self, true, firstText, fail, fn, sum) +
          this.gen(node.that, true, secondText, fail, fn, sum) +
          `${out}=${this.const(node.f)}(${firstText},${secondText});`
        )
      }
      case "Alt":
        return this.alt(node, used, out, fail, fn, sum)
      case "Dispatch":
        return this.dispatch(parserLike, node, used, out, fail, fn, sum)
      case "Repeat":
      case "Fold": {
        // A run of a character set whose characters are not kept is a `takeWhile`
        const run =
          out === null && Predicate.isTagged(node, "Repeat")
            ? this.repeatRun(parserLike, node, fail, fn, sum)
            : undefined
        return run ?? this.repeat(node, used, out, fail, fn, sum)
      }
      case "Separated":
        return this.separated(node, used, out, fail, fn, sum)
      case "SeparatedFold":
        return this.separatedFold(node, used, out, fail, fn, sum)
      case "RepeatTill":
        return this.repeatTill(node, used, out, fail, fn, sum)
      case "Combinator": {
        const currentOut = out ?? this.v(fn)
        return `$S.pos=p;${currentOut}=${this.combinator(node)}($S);if(${currentOut}===F){${fail}}p=$S.pos;`
      }
      case "Take":
        // In a resumable build, the closure compiler's step reports how much more is needed
        if (this.resumable || node.encoding !== undefined || this.kind === 2)
          return this.delegate(parserLike, used, out, fail, fn)
        return this.take(node, out, fail, fn)
      case "TillLineEnding":
        // A streaming scan keeps its checkpoints in the parser's own step
        if (this.resumable || node.encoding !== undefined || this.kind === 2)
          return this.delegate(parserLike, used, out, fail, fn)
        return this.tillLineEnding(out, fail, fn)
      case "Fixed": {
        // On bytes, read inline; at the end of the input, the step reports it
        if (this.kind !== 1) return this.delegate(parserLike, used, out, fail, fn)
        const read = used ? `${out ?? this.v(fn)}=${this.const(node.read)}(I,p,$S);` : ""
        return `if(E-p>=${this.num(node.size)}){${read}p+=${this.num(node.size)}}else{${this.delegate(parserLike, used, out, fail, fn)}}`
      }
      default:
        return this.delegate(parserLike, used, out, fail, fn)
    }
  }

  /**
   * `Ascii.float` and `Text.float` (`map(floatText, toFloat)`): numbers in
   * decimal notation are matched and converted in one pass by
   * `scanFloatString` or `scanFloatBytes`, without slicing the input; the
   * rest (`nan`, `inf`, failures before a digit) runs the parser. Returns
   * `undefined` when this does not apply.
   */
  private float(node: NodeOf<"Map">, out: string, fail: string, fn: Fn, delta: number): string | undefined {
    if (!floatTexts.has(node.self) || this.kind === 2) return undefined
    if (!scansFloat(node.self, (enc) => this.native(enc))) return undefined
    const text = this.v(fn)
    const scan = this.const(floatScan)
    // Near the end of a partial input, the parser may have to report `Incomplete`
    const near = this.resumable ? `||$S.partial&&${scan}.read+${Margin}>E` : ""
    return (
      `${out}=${this.kind === 0 ? "R.scanFloatString" : "R.scanFloatBytes"}(I,p,E);` +
      `if(${out}===void 0${near}){${this.gen(node.self, true, text, fail, fn, delta)}${out}=${this.const(toFloat)}(${text})}` +
      `else if(${out}===F){${BT}${fail}}else p=${scan}.end;`
    )
  }

  seq(node: NodeOf<"Seq">, used: boolean, out: string | null, fail: string, fn: Fn, delta: number): string {
    const output = node.output
    if (out === null || !used)
      return node.parsers.map((parser) => this.gen(parser, false, null, fail, fn, delta)).join("")
    if (Predicate.isNumber(output)) {
      return node.parsers
        .map((parser, index) => this.gen(parser, index === output, index === output ? out : null, fail, fn, delta))
        .join("")
    }
    const keep = (index: number) => output === "tuple" || output.includes(index)
    const vars = node.parsers.map((_, index) => (keep(index) ? this.v(fn) : null))
    const code = node.parsers
      .map((parser, index) => this.gen(parser, keep(index), arrayAt(vars, index), fail, fn, delta))
      .join("")
    return code + `${out}=[${vars.filter((value) => value !== null).join(",")}];`
  }

  /** A test that the unit `url` may start `first` (false for -1, the end of the input). */
  private startTest(first: First, url: string): string {
    const runs = runsOf(first.units)
    const small = rangeTest(runs, url)
    const low = small ?? `${this.const(first.units)}[${url}]===1`
    if (!first.high) return small !== undefined ? `(${low})` : `(${url}<${TableSize}&&${low})`
    return `(${url}>=${TableSize}||${low})`
  }

  alt(node: NodeOf<"Alt">, used: boolean, out: string | null, fail: string, fn: Fn, delta: number): string {
    const parsers = node.parsers
    if (Array.isReadonlyArrayEmpty(parsers)) return `${BT}${fail}`
    if (parsers.length === 1) return this.gen(parsers[0] ?? outOfBounds(0), used, out, fail, fn, delta)
    const firsts = this.kind === 2 ? undefined : parsers.map((parser) => this.closure.firsts.of(parser))
    const prune = firsts !== undefined && planAlt(firsts) !== undefined
    const st = this.v(fn)
    const url = prune ? this.v(fn) : ""
    const done = this.label()
    // Near the end of a partial input, no branch is skipped: it may be incomplete rather than fail
    const read = this.resumable ? `$S.partial&&p+${Margin}>E?-2:p<E?${this.unit("p")}:-1` : `p<E?${this.unit("p")}:-1`
    let code = `${st}=p;${prune ? `${url}=${read};` : ""}${done}:{`
    parsers.forEach((parser, index) => {
      const bad = this.label()
      const branch =
        `${bad}:{${this.gen(parser, used, out, `break ${bad};`, fn, delta)}break ${done};}` +
        `if($S.mode!=="Backtrack"){${fail}}p=${st};`
      const first = firsts?.[index]
      code +=
        prune && first !== undefined && first.mode === Strict
          ? `if(${this.resumable ? `${url}===-2||` : ""}${this.startTest(first, url)}){${branch}}`
          : branch
    })
    return code + `${BT}${fail}}`
  }

  dispatch(
    parserLike: ParserLike,
    node: NodeOf<"Dispatch">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number
  ): string {
    const choose = this.const(node.choose)
    if (node.cases === undefined) {
      // The general path: run the selector, choose, then run the case's step
      this.closure.note(parserLike, node, "the parser returned by the function of cases runs interpreted")
      const st = this.v(fn)
      const key = this.v(fn)
      const query = this.v(fn)
      const currentOut = out ?? this.v(fn)
      return (
        `${st}=p;${this.gen(node.selector, true, key, fail, fn, delta)}${query}=${choose}(${key});` +
        `if(${query}===void 0){p=${st};${BT}${fail}}$S.pos=p;${currentOut}=${query}.step($S);` +
        `if(${currentOut}===F){${fail}}p=$S.pos;`
      )
    }
    // The cases are known: number them, and run the chosen one inline
    const cases = new Map<ParserLike, number>()
    for (const key of Reflect.ownKeys(node.cases)) {
      const recordAtResult = recordAt(node.cases, key)
      if (!cases.has(recordAtResult)) cases.set(recordAtResult, cases.size)
    }
    if (node.otherwise !== undefined && !cases.has(node.otherwise)) cases.set(node.otherwise, cases.size)
    const index = this.const(cases)
    // `inline`: the cases' code goes here; otherwise (a fallback next to the
    // switch on units below, which inlines them already) they are called as rules
    const general = (inline: boolean): string => {
      const st = this.v(fn)
      const key = this.v(fn)
      const query = this.v(fn)
      const sw = this.label()
      let code =
        `${st}=p;${this.gen(node.selector, true, key, fail, fn, delta)}${query}=${choose}(${key});` +
        `if(${query}===void 0){p=${st};${BT}${fail}}${sw}:switch(${index}.get(${query})){`
      for (const [current, position] of cases) {
        const body = inline
          ? this.gen(current, used, out, fail, fn, delta)
          : this.call(this.rule(current, used), out, fail)
        code += `case ${position}:{${body}break ${sw};}`
      }
      // Unreachable unless the record of cases changed after `dispatch` read it
      const currentOut = out ?? this.v(fn)
      return code + `default:{$S.pos=p;${currentOut}=${query}.step($S);if(${currentOut}===F){${fail}}p=$S.pos;}}`
    }
    const { node: sel, peek } = selectorOf(node.selector)
    if (!Predicate.isTagged(sel, "Any") || !this.native(sel.encoding)) return general(true)
    const enc = sel.encoding
    const currentUndefined = enc === undefined ? undefined : this.reader(enc)
    const limit =
      currentUndefined === undefined ? (this.kind === 0 ? 0xd800 : TableSize) : Math.min(currentUndefined.fast, 0xd800)
    const size = Math.min(limit, TableSize)
    if (size === 0) return general(true)
    // Group the units by the case they select
    const groups = new Map<ParserLike, Array<number>>()
    for (let unit = 0; unit < size; unit++) {
      const chooseResult = node.choose(enc === undefined && this.kind === 1 ? unit : charOf(unit))
      if (chooseResult === undefined) continue
      let group = groups.get(chooseResult)
      if (group === undefined) groups.set(chooseResult, (group = []))
      group.push(unit)
    }
    const url = this.v(fn)
    const sw = this.label()
    // A unit cut short by the end of the input takes the general path
    const read =
      currentUndefined === undefined
        ? `p<E?${this.unit("p")}:-1`
        : `${currentUndefined.guard("p")}?${currentUndefined.unit("p")}:p<E?${size}:-1`
    // Near the end of a partial input, the general path handles incomplete units
    const near = this.resumable ? `$S.partial&&p+${Margin}>E?${size}:` : ""
    let code = `${url}=${near}${read};${sw}:switch(${url}){`
    for (const [query, units] of groups) {
      code +=
        units.map((unit) => `case ${unit}:`).join("") +
        `{${peek ? "" : `p+=${currentUndefined?.width ?? 1};`}${this.gen(query, used, out, fail, fn, delta)}break ${sw};}`
    }
    code += `case -1:{${BT}${fail}}default:{if(${url}<${size}){${BT}${fail}}${general(false)}}}`
    return code
  }

  /**
   * A repetition whose elements are not kept, rewritten to scan a run of a
   * character set in one loop instead of one element at a time:
   *
   * - `repeat(oneOf(S), range)` matches what `takeWhile(S, range)` matches,
   *   stopping, failing and reporting `Incomplete` where it does, so it
   *   compiles as that `takeWhile`, with the repetition's own step as the
   *   fallback near the end of a partial input.
   * - `repeat(alt(oneOf(S), ...rest))` with `min` at most 1 and no `max`
   *   matches what `repeat(alt(takeWhile(S, { min: 1 }), ...rest))` matches:
   *   a run of `S` is a run of one-character elements, and the counts that
   *   differ only matter for other ranges. The first branch is a synthetic
   *   `takeWhile` node; outside resumable builds, which never run its step.
   *
   * Returns `undefined` when neither applies.
   */
  private repeatRun(
    parserLike: ParserLike,
    node: NodeOf<"Repeat">,
    fail: string,
    fn: Fn,
    delta: number
  ): string | undefined {
    if (this.kind === 2) return undefined
    const element = nodeOf(node.self)
    if (Predicate.isTagged(element, "OneOf") && this.native(element.encoding)) {
      const { encoding, negate, set } = element
      return this.leaf(
        parserLike,
        { _tag: "TakeWhile", set, negate, encoding, min: node.min, max: node.max },
        false,
        null,
        fail,
        fn
      )
    }
    if (this.resumable || node.min > 1 || node.max !== Infinity || !Predicate.isTagged(element, "Alt")) return undefined
    const [first, ...rest] = element.parsers
    const head = first === undefined ? undefined : nodeOf(first)
    if (
      head === undefined ||
      !Predicate.isTagged(head, "OneOf") ||
      !this.native(head.encoding) ||
      Array.isReadonlyArrayEmpty(rest)
    ) {
      return undefined
    }
    const run = synthetic(
      { _tag: "TakeWhile", set: head.set, negate: head.negate, encoding: head.encoding, min: 1, max: Infinity },
      node.self.step
    )
    const alt = synthetic({ _tag: "Alt", parsers: [run, ...rest] }, node.self.step)
    return this.repeat({ ...node, self: alt }, false, null, fail, fn, delta)
  }

  repeat(
    node: NodeOf<"Repeat"> | NodeOf<"Fold">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number,
    collect?: Collect
  ): string {
    const { max, min } = node
    const loop = this.label()
    const bad = this.label()
    const name = this.v(fn)
    const st = this.v(fn)
    const isFold = Predicate.isTagged(node, "Fold")
    const cond = isFold ? node.while : undefined
    const keep = out !== null && used && collect === undefined
    // `while` needs the accumulator even when the output is unused
    const tracked = keep || cond !== undefined
    const text = tracked ? this.v(fn) : null
    const acc = out !== null && keep ? out : this.v(fn)
    let init = collect?.init ?? ""
    let add = ""
    if (tracked) {
      if (isFold) {
        init = `${acc}=${this.const(node.init)}();`
        add = `${acc}=${this.const(node.f)}(${acc},${text});`
      } else {
        init = `${acc}=[];`
        add = `${acc}.push(${text});`
      }
    }
    const check = `if(p===${st}){$S.mode="Cut";${fail}}`
    const bound = max === Infinity ? "" : `${name}<${this.num(max)}`
    const currentUndefined = this.resumable ? this.resumePoint(fn) : undefined
    // A checkpoint holds the result so far: the accumulator, or what `collect` builds
    const held = collect?.value ?? acc
    const save =
      currentUndefined === undefined
        ? ""
        : `if($S.mode==="Incomplete"&&$S.resume!==void 0)R.save($S,${currentUndefined.key},${currentUndefined.entry},{acc:${held},${collect?.saved ?? ""}count:${name},pos:${st}});`
    // With `collect`, the element adds itself once the loop check passed
    const element =
      collect === undefined
        ? `${this.gen(node.self, tracked, text, `break ${bad};`, fn, delta)}${check}${add}`
        : collect.element(`break ${bad};`, check)
    const stop =
      cond === undefined
        ? ""
        : `if(${min > 0 ? `${name}>=${this.num(min)}&&` : ""}!${this.const(cond)}(${acc}))break ${loop};`
    const body =
      `${loop}:for(;${bound};${name}++){${stop}${st}=p;` +
      `${bad}:{${element}continue ${loop};}` +
      `${save}if($S.mode!=="Backtrack"${min > 0 ? `||${name}<${this.num(min)}` : ""}){${fail}}p=${st};break ${loop};}`
    if (currentUndefined === undefined) return `${init}${name}=0;${body}${collect?.finish ?? ""}`
    return currentUndefined.wrap(
      held,
      `${held}=cp.acc;${collect?.restore ?? ""}${name}=cp.count;p=cp.pos;`,
      `${init}${name}=0;`,
      `${body}${collect?.finish ?? ""}`
    )
  }

  /**
   * In a resumable build, a repetition entered at `entry` may restart from a
   * checkpoint (`restore`, with the checkpoint in `cp`), or return the result
   * of a `Done` one; a resumed repetition records its result when it ends.
   */
  private resumePoint(fn: Fn) {
    const key = this.const(new Key())
    const entry = this.v(fn)
    const resumed = this.v(fn)
    const done = this.label()
    return {
      key,
      entry,
      resumed,
      wrap: (value: string, restore: string, fresh: string, body: string) =>
        `${entry}=p;${resumed}=false;${done}:{if($S.resume!==void 0){const cp=R.take($S,${key},p);` +
        `if(cp instanceof R.Done){p=cp.pos;${value}=cp.value;break ${done};}` +
        `if(cp!==void 0){${restore}${resumed}=true;}}if(!${resumed}){${fresh}}${body}` +
        `if(${resumed})R.done($S,${key},${entry},${value},p);}`
    }
  }

  separated(
    node: NodeOf<"Separated">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number,
    collect?: Collect
  ): string {
    const { max, min } = node
    const keep = out !== null && used && collect === undefined
    if (max === 0) return collect !== undefined ? collect.init + collect.finish : keep ? `${out}=[];` : ""
    const text = keep ? this.v(fn) : null
    const acc = out !== null && keep ? out : this.v(fn)
    const name = this.v(fn)
    const st = this.v(fn)
    const done = this.label()
    const loop = this.label()
    const push = keep ? `${acc}.push(${text});` : ""
    const currentUndefined = this.resumable ? this.resumePoint(fn) : undefined
    // A checkpoint holds the result so far: the accumulator, or what `collect` builds
    const held = collect?.value ?? acc
    const save =
      currentUndefined === undefined
        ? ""
        : `if($S.mode==="Incomplete"&&$S.resume!==void 0)R.save($S,${currentUndefined.key},${currentUndefined.entry},{acc:${held},${collect?.saved ?? ""}count:${name},pos:${st}});`
    // Runs `body`; on its failure, stops the repetition (or fails if `fatal`)
    const attempt = (body: (fail: string) => string, success: string, fatal: string, checkpoint: string) => {
      const ok = this.label()
      const bad = this.label()
      return (
        `${ok}:{${bad}:{${body(`break ${bad};`)}${success}break ${ok};}` +
        `${checkpoint}if($S.mode!=="Backtrack"${fatal}){${fail}}p=${st};break ${done};}`
      )
    }
    const self = (field: string) =>
      collect === undefined ? this.gen(node.self, keep, text, field, fn, delta) : collect.element(field, "")
    const sep = (field: string) => this.gen(node.separator, false, null, field, fn, delta)
    const check = `if(p===${st}){$S.mode="Cut";${fail}}`
    const first =
      `${collect?.init ?? (keep ? `${acc}=[];` : "")}${name}=0;${st}=p;` +
      attempt(self, `${push}${name}++;`, min > 0 ? "||true" : "", "")
    const rest =
      `${loop}:while(${max === Infinity ? "true" : `${name}<${this.num(max)}`}){${st}=p;` +
      attempt(sep, "", `||${name}<${this.num(min)}`, save) +
      check +
      attempt(self, `${push}${name}++;continue ${loop};`, `||${name}<${this.num(min)}`, save) +
      `}`
    if (currentUndefined === undefined) return `${done}:{${first}${rest}}${collect?.finish ?? ""}`
    // `done` ends the repetition; the checkpoint wrapper records the result after it
    return currentUndefined.wrap(
      held,
      `${held}=cp.acc;${collect?.restore ?? ""}${name}=cp.count;p=cp.pos;`,
      "",
      `${done}:{if(!${currentUndefined.resumed}){${first}}${rest}}${collect?.finish ?? ""}`
    )
  }

  /** `separatedFoldl1` and `separatedFoldr1`. */
  private separatedFold(
    node: NodeOf<"SeparatedFold">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number
  ): string {
    const { op, right, self, separator } = node
    if (out === null || !used) {
      // Without its value, it matches what `separated` does
      return this.separated({ _tag: "Separated", self, separator, min: 1, max: Infinity }, false, null, fail, fn, delta)
    }
    const st = this.v(fn)
    const text = this.v(fn)
    const left = this.v(fn)
    const done = this.label()
    // A right fold waits for the last element; only a left fold keeps checkpoints
    const values = right ? this.v(fn) : ""
    const seps = right ? this.v(fn) : ""
    const currentUndefined = this.resumable && !right ? this.resumePoint(fn) : undefined
    const save =
      currentUndefined === undefined
        ? ""
        : `if($S.mode==="Incomplete"&&$S.resume!==void 0)R.save($S,${currentUndefined.key},${currentUndefined.entry},{acc:${out},pos:${st}});`
    // Runs `q`; on its failure, ends the fold before the separator
    const attempt = (parserLike: ParserLike, value: string) => {
      const ok = this.label()
      const bad = this.label()
      return (
        `${ok}:{${bad}:{${this.gen(parserLike, true, value, `break ${bad};`, fn, delta)}break ${ok};}` +
        `${save}if($S.mode!=="Backtrack"){${fail}}p=${st};break ${done};}`
      )
    }
    const first = this.gen(self, true, out, fail, fn, delta) + (right ? `${values}=[${out}];${seps}=[];` : "")
    const add = right
      ? `${seps}.push(${text});${values}.push(${left});`
      : `${out}=${this.const(op)}(${out},${text},${left});`
    const loop =
      `${done}:for(;;){${st}=p;${attempt(separator, text)}` +
      `if(p===${st}){$S.mode="Cut";${fail}}${attempt(self, left)}${add}}`
    if (right) {
      return (
        `${first}${loop}${out}=${values}[${values}.length-1];` +
        `for(let i=${seps}.length-1;i>=0;i--)${out}=${this.const(op)}(${values}[i],${seps}[i],${out});`
      )
    }
    return currentUndefined === undefined
      ? first + loop
      : currentUndefined.wrap(out, `${out}=cp.acc;p=cp.pos;`, first, loop)
  }

  private repeatTill(
    node: NodeOf<"RepeatTill">,
    used: boolean,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number
  ): string {
    const { end, max, min, self } = node
    const keep = out !== null && used
    const st = this.v(fn)
    const name = this.v(fn)
    const acc = keep ? this.v(fn) : null
    const text = keep ? this.v(fn) : null
    const right = keep ? this.v(fn) : null
    const loop = this.label()
    const bad = this.label()
    const atEnd =
      `${bad}:{${this.gen(end, keep, right, `break ${bad};`, fn, delta)}${keep ? `${out}=[${acc},${right}];` : ""}break ${loop};}` +
      `if($S.mode!=="Backtrack"){${fail}}p=${st};` +
      (max === Infinity ? "" : `if(${name}>=${this.num(max)}){${fail}}`)
    return (
      `${keep ? `${acc}=[];` : ""}${name}=0;${loop}:for(;;){${st}=p;` +
      `${min > 0 ? `if(${name}>=${this.num(min)}){${atEnd}}` : atEnd}` +
      `${this.gen(self, keep, text, fail, fn, delta)}if(p===${st}){$S.mode="Cut";${fail}}` +
      `${keep ? `${acc}.push(${text});` : ""}${name}++;}`
    )
  }

  /**
   * The step of a `combinator`, built once with the generated module from
   * steps over its parsers' rules. A rule reads the input and end of the
   * running parse, so a combinator that narrows `state.end` while it runs a
   * step gets the closure compiler's step instead, built on first use.
   */
  private combinator(node: NodeOf<"Combinator">): string {
    let name = this.combinators.get(node)
    if (name !== undefined) return name
    name = `k${this.next++}`
    this.combinators.set(node, name)
    const { kind, resumable } = this
    const steps = node.parsers.map((parser) => {
      let closure: Step | undefined
      const short = this.const((state: State<any>) =>
        (closure ??= createClosureCompiler(kind, resumable).compile(parser, true))(state)
      )
      return `s=>{if(s!==$S||s.end!==$E)return ${short}(s);const v=${this.rule(parser, true)}(s.pos);if(v!==F)s.pos=P;return v}`
    })
    this.steps.push(`const ${name}=${this.const(node.build)}([${steps.join(",")}]);`)
    return name
  }

  /**
   * `map(self, Object.fromEntries)`, where `buildsEntries(self)`: builds the
   * object directly, assigning each entry as it is parsed (see
   * `internal/entries.ts`), without the pairs and their array. `cut`,
   * `preceded`, `terminated` and diagnostics around the repetition are
   * compiled as usual around it.
   */
  private entries(parserLike: ParserLike, out: string, fail: string, fn: Fn, delta: number): string {
    const node = nodeOf(parserLike)
    if (Predicate.isTagged(node, "Mode")) {
      const ok = this.label()
      const bad = this.label()
      return (
        `${ok}:{${bad}:{${this.entries(node.self, out, `break ${bad};`, fn, delta)}break ${ok};}` +
        `if($S.mode===${JSON.stringify(node.from)})$S.mode=${JSON.stringify(node.to)};${fail}}`
      )
    }
    if (Predicate.isTagged(node, "Seq")) {
      // SAFETY: `buildsEntries` passes through a sequence only when it keeps one output, by index
      const output = node.output as number
      return node.parsers
        .map((parser, index) =>
          index === output ? this.entries(parser, out, fail, fn, delta) : this.gen(parser, false, null, fail, fn, delta)
        )
        .join("")
    }
    if (Predicate.isTagged(node, "Repeat") || Predicate.isTagged(node, "Separated")) {
      const pair = pairOf(node.self)
      if (pair === undefined) {
        // Not reached (`buildsEntries` found the pair): build the pairs, then the object
        const text = this.v(fn)
        return this.gen(parserLike, true, text, fail, fn, delta) + `${out}=${this.const(fromEntries)}(${text});`
      }
      const deferred = this.v(fn)
      const key = this.v(fn)
      const value = this.v(fn)
      const collect: Collect = {
        init: `${out}={};${deferred}=void 0;`,
        element: (field, check) =>
          pair.parsers
            .map((parser, index) =>
              this.gen(
                parser,
                index === pair.key || index === pair.value,
                index === pair.key ? key : index === pair.value ? value : null,
                field,
                fn,
                delta
              )
            )
            .join("") +
          check +
          `if(${deferred}===void 0&&R.isPlainKey(${key}))${out}[${key}]=${value};` +
          `else ${deferred}=R.addEntry(${out},${deferred},${key},${value});`,
        finish: `if(${deferred}!==void 0)R.flushEntries(${out},${deferred});`,
        value: out,
        // A streaming build's checkpoint holds the object so far, with its deferred entries
        saved: `def:${deferred},`,
        restore: `${deferred}=cp.def;`
      }
      return Predicate.isTagged(node, "Repeat")
        ? this.repeat(node, true, out, fail, fn, delta, collect)
        : this.separated(node, true, out, fail, fn, delta, collect)
    }
    // SAFETY: the other nodes `buildsEntries` passes through are diagnostics, which all wrap a `self`
    return this.entries((node as { readonly self: ParserLike }).self, out, fail, fn, delta)
  }

  // ---------------------------------------------------------------------------
  // Tokens
  // ---------------------------------------------------------------------------

  /** An expression: is the unit `character`, known to be below `size` (at most `TableSize`), accepted? */
  private member(accept: Uint8Array, character: string, size: number = TableSize): string {
    return tableTest(accept, character, size) ?? `${this.const(accept)}[${character}]===1`
  }

  /** An expression: is the code point `character` (at least `TableSize`) accepted? */
  private memberHigh(set: CharSet, negate: boolean, character: string): string {
    if (set.ranges !== undefined && !set.ranges.some(([, bound]) => bound >= TableSize))
      return negate ? "true" : "false"
    return `${this.const(set.test)}(${character})!==${negate}`
  }

  /**
   * An expression: does a `Text` set accept the unit `character`, known to be below
   * `r.fast`? Code points from `TableSize` up are tested by the set's
   * function, unless its ranges show they are all rejected.
   */
  private textAccepts(reader: Reader, cs: CharSet, accept: Uint8Array, negate: boolean, character: string): string {
    if (reader.fast <= TableSize) return `(${this.member(accept, character, reader.fast)})`
    const member = this.member(accept, character)
    if (reachesAbove(cs, TableSize))
      return `(${character}<${TableSize}?${member}:${this.const(cs.test)}(${character})!==${negate})`
    return negate ? `(${character}>=${TableSize}||${member})` : `(${character}<${TableSize}&&${member})`
  }

  /**
   * An expression: does a `Text` set reject `character`, a code point that `decode`
   * returned? The built-in encodings only decode code points from `r.fast`
   * up there.
   */
  private textRejectsDecoded(
    enc: Encoding<any>,
    reader: Reader,
    cs: CharSet,
    negate: boolean,
    character: string
  ): string {
    if (reader.fast > 0 && builtinEncodings.has(enc) && !reachesAbove(cs, reader.fast)) return String(!negate)
    return `${this.const(cs.test)}(${character})===${negate}`
  }

  token(
    node: NodeOf<"Any" | "Literal" | "OneOf" | "TakeWhile">,
    out: string | null,
    fail: string,
    fn: Fn
  ): string | undefined {
    const set = (value: string) => (out === null ? "" : `${out}=${value};`)
    const enc = node.encoding
    // SAFETY: `leaf`, the only caller, checks `native` first, which never holds on array input (kind 2)
    const kind = this.kind as 0 | 1
    const failBT = `{${BT}${fail}}`
    switch (node._tag) {
      case "Any": {
        if (enc === undefined) {
          if (kind === 1) return `if(p>=E)${failBT}${set("I[p]")}p++;`
          const text = this.v(fn)
          return (
            `if(p>=E)${failBT}${text}=I.charCodeAt(p);` +
            `if(${text}>=55296&&${text}<=56319&&p+1<I.length&&(I.charCodeAt(p+1)&64512)===56320){${set("I.slice(p,p+2)")}p+=2}` +
            `else{${set("I[p]")}p++}`
          )
        }
        const reader = this.reader(enc)
        const character = this.v(fn)
        const dec = `${this.const(enc.decode)}(I,p,E)`
        return (
          `if(p>=E)${failBT}` +
          (reader.fast > 0
            ? `if(${reader.guard("p")}&&(${character}=${reader.unit("p")})<${reader.fast}){${set(`R.charOf(${character})`)}p+=${reader.width}}else`
            : "") +
          `{${character}=${dec};if(${character}<0)${failBT}${set(`R.charOf(${character})`)}p+=${this.const(enc.width)}(${character})}`
        )
      }
      case "Literal": {
        const lit = node.literal
        if (enc !== undefined) {
          if (node.caseless) return undefined
          // SAFETY: a `Literal` with an encoding is a `Text` literal, which records the string it encodes
          const encoded = enc.encode(lit as string)
          return (
            this.literalUnits(
              Predicate.isString(encoded) ? unitsOf(encoded) : globalThis.Array.from(encoded),
              false,
              fail
            ) + set(this.lit(lit))
          )
        }
        const literalKind = Predicate.isString(lit) ? 0 : lit instanceof Uint8Array ? 1 : 2
        let codes: Array<number>
        if (Predicate.isString(lit))
          codes = kind === 0 ? unitsOf(lit) : globalThis.Array.from(new TextEncoder().encode(lit))
        else if (kind === 1 && lit instanceof Uint8Array) codes = globalThis.Array.from(lit)
        else return undefined
        const len = codes.length
        const value =
          !node.caseless && literalKind === kind
            ? this.lit(lit)
            : kind === 0
              ? `I.slice(p-${len},p)`
              : `I.subarray(p-${len},p)`
        return this.literalUnits(codes, node.caseless, fail) + set(value)
      }
      case "OneOf": {
        const negate = node.negate
        const cs = enc === undefined ? tokenSet(node.set, kind) : textSet(node.set)
        const accept = acceptTable(cs, negate)
        const character = this.v(fn)
        const value = (len: string) => (this.kind === 0 ? `I.slice(p,p+${len})` : `I[p]`)
        if (enc === undefined) {
          if (kind === 1)
            return `if(p>=E)${failBT}${character}=I[p];if(!(${this.member(accept, character)}))${failBT}${set("I[p]")}p++;`
          const cp = this.v(fn)
          if (!negate && this.memberHigh(cs, negate, cp) === "false") {
            return `if(p>=E)${failBT}${character}=I.charCodeAt(p);if(${character}>=${TableSize}||!(${this.member(accept, character)}))${failBT}${set("I[p]")}p++;`
          }
          return (
            `if(p>=E)${failBT}${character}=I.charCodeAt(p);` +
            `if(${character}<${TableSize}){if(!(${this.member(accept, character)}))${failBT}${set("I[p]")}p++}` +
            `else{${cp}=${character};if(${character}>=55296&&${character}<=56319&&p+1<I.length){const d=I.charCodeAt(p+1);` +
            `if((d&64512)===56320)${cp}=((${character}-55296)<<10)+(d-56320)+65536}` +
            `if(!(${this.memberHigh(cs, negate, cp)}))${failBT}` +
            `if(${cp}>65535){${set(value("2"))}p+=2}else{${set("I[p]")}p++}}`
          )
        }
        const reader = this.reader(enc)
        return (
          `if(p>=E)${failBT}` +
          (reader.fast > 0
            ? `if(${reader.guard("p")}&&(${character}=${reader.unit("p")})<${reader.fast}){if(!${this.textAccepts(reader, cs, accept, negate, character)})${failBT}${set(`R.charOf(${character})`)}p+=${reader.width}}else`
            : "") +
          `{${character}=${this.const(enc.decode)}(I,p,E);if(${character}<0||${this.textRejectsDecoded(enc, reader, cs, negate, character)})${failBT}` +
          `${set(`R.charOf(${character})`)}p+=${this.const(enc.width)}(${character})}`
        )
      }
      case "TakeWhile":
        return this.takeWhile(node, out, fail, fn)
    }
  }

  /** `Token.take`: so many bytes, or code points of a string (with lenient surrogates). */
  private take(node: NodeOf<"Take">, out: string | null, fail: string, fn: Fn): string {
    const count = this.num(node.count)
    const st = this.v(fn)
    if (this.kind === 1) {
      return `if(E-p<${count}){${BT}${fail}}${out === null ? "" : `${out}=I.subarray(p,p+${count});`}p+=${count};`
    }
    const name = this.v(fn)
    return (
      `${st}=p;for(${name}=0;${name}<${count}&&p<E;${name}++)` +
      `p+=(I.charCodeAt(p)&64512)===55296&&p+1<I.length&&(I.charCodeAt(p+1)&64512)===56320?2:1;` +
      `if(${name}<${count}){${BT}${fail}}${out === null ? "" : `${out}=I.slice(${st},p);`}`
    )
  }

  /** `Ascii.tillLineEnding`: up to `\n` or `\r\n`; a `\r` alone fails. */
  private tillLineEnding(out: string | null, fail: string, fn: Fn): string {
    const st = this.v(fn)
    const character = this.v(fn)
    const slice = this.kind === 0 ? `I.slice(${st},p)` : `I.subarray(${st},p)`
    const scan =
      this.kind === 0
        ? this.stopSearch([10, 13], st, character, "", fn)
        : `${st}=p;while(p<E&&(${character}=I[p])!==10&&${character}!==13)p++;`
    return (
      `${scan}if(p<E&&${this.unit("p")}===13&&(p+1>=E||${this.unit("p+1")}!==10)){${BT}${fail}}` +
      (out === null ? "" : `${out}=${slice};`)
    )
  }

  /** Matches literal units at `p`, advancing past them. */
  private literalUnits(codes: ReadonlyArray<number>, caseless: boolean, fail: string): string {
    const len = codes.length
    if (len === 0) return ""
    const test = (code: number, index: number) => {
      const at = this.unit(index === 0 ? "p" : `p+${index}`)
      if (caseless && isLetter(code)) return `(${at}|32)===${lowerAscii(code)}`
      return `${at}===${code}`
    }
    if (len <= 8) {
      // Bounded, though a read past the end would match nothing: one such read makes V8 compile every
      // read of the site for a result that may be NaN or undefined, a third slower
      return `if(!(${len === 1 ? "p<E" : `p+${len}<=E`}&&${codes.map(test).join("&&")})){${BT}${fail}}p+=${len};`
    }
    if (this.kind === 0 && !caseless) {
      const str = String.fromCharCode(...codes)
      return `if(!I.startsWith(${JSON.stringify(str)},p)){${BT}${fail}}p+=${len};`
    }
    const expect = this.const(Uint8Array.from(caseless ? codes.map(lowerAscii) : codes))
    const lower = caseless ? `${this.const(lowerAscii)}` : ""
    return `if(E-p<${len}){${BT}${fail}}for(let i=0;i<${len};i++)if(${lower}(${this.unit("p+i")})!==${expect}[i]){${BT}${fail}}p+=${len};`
  }

  private takeWhile(node: NodeOf<"TakeWhile">, out: string | null, fail: string, fn: Fn): string {
    const enc = node.encoding
    const { max, min, negate } = node
    // SAFETY: called from `token` only, whose `kind` is not 2
    const kind = this.kind as 0 | 1
    const cs = enc === undefined ? tokenSet(node.set, kind) : textSet(node.set)
    const accept = acceptTable(cs, negate)
    const st = this.v(fn)
    const character = this.v(fn)
    const name = this.v(fn)
    const loop = this.label()
    const counted = max !== Infinity || min > 1
    const count = counted ? `${name}++;` : ""
    const bound = max !== Infinity ? `&&${name}<${this.num(max)}` : ""
    const slice = enc !== undefined ? this.text(enc, st) : kind === 0 ? `I.slice(${st},p)` : `I.subarray(${st},p)`
    const finish =
      (min > 0 ? `if(${counted ? name : `p-${st}`}<${this.num(min)}){${BT}${fail}}` : "") +
      (out === null ? "" : `${out}=${slice};`)
    const head = `${st}=p;${counted ? `${name}=0;` : ""}${loop}:while(p<E${bound}){${character}=${this.unit("p")};`
    const member = this.member(accept, character)
    if (kind === 1 && (enc === undefined || fastLimit(enc) >= TableSize)) {
      // Bytes, one token each
      return `${head}if(!(${member}))break;p++;${count}}${finish}`
    }
    if (enc !== undefined) {
      // Text: inline the encoding's single-unit code points, decode the rest
      const reader = this.reader(enc)
      // The loop condition already checks a unit of width 1
      const guard = reader.width === 1 ? "" : `${reader.guard("p")}&&`
      return (
        `${st}=p;${counted ? `${name}=0;` : ""}${loop}:while(p<E${bound}){` +
        (reader.fast > 0
          ? `if(${guard}(${character}=${reader.unit("p")})<${reader.fast}){if(!${this.textAccepts(reader, cs, accept, negate, character)})break ${loop};p+=${reader.width}}else`
          : "") +
        `{${character}=${this.const(enc.decode)}(I,p,E);if(${character}<0||${this.textRejectsDecoded(enc, reader, cs, negate, character)})break ${loop};` +
        `p+=${this.const(enc.width)}(${character})}${count}}${finish}`
      )
    }
    const stops = negate && !counted ? stopChars(cs) : undefined
    if (stops !== undefined) return this.stopSearch(stops, st, character, finish, fn)
    const fast = 0xd800
    const small = TableSize
    const highTest = (value: string) => this.memberHigh(cs, negate, value)
    // Token on strings: code points, with lenient surrogates
    const cp = this.v(fn)
    const never = highTest(character) === "false"
    // Every code point from `TableSize` up is accepted: without a count,
    // surrogate pairs can be skipped a unit at a time
    const always = highTest(character) === "true"
    const rest =
      never && !negate
        ? `break;`
        : always && !counted
          ? `p++;`
          : `if(${character}<${fast}||${character}>56319){if(!(${highTest(character)}))break ${loop};p++}` +
            `else{${cp}=${character};if(p+1<I.length){const d=I.charCodeAt(p+1);if((d&64512)===56320)${cp}=((${character}-55296)<<10)+(d-56320)+65536}` +
            `if(!(${highTest(cp)}))break ${loop};p+=${cp}>65535?2:1}`
    return `${head}if(${character}<${small}){if(!(${member}))break;p++}else ${rest}${count}}${finish}`
  }

  /**
   * `Token.takeTill` on a string, of one to `MaxStops` characters that are
   * whole code points: the set accepts every other unit, surrogates
   * included, so the run ends at the first stop character. The first
   * `SearchHead` units are tested one at a time, which beats a native
   * search on short runs; a longer run ends at the next occurrence that
   * `nextStop` finds with `indexOf`.
   */
  private stopSearch(stops: ReadonlyArray<number>, st: string, character: string, finish: string, fn: Fn): string {
    const hash = this.v(fn)
    const test = stops.map((stop) => `${character}!==${stop}`).join("&&")
    // One stop character is searched for inline: a run that doesn't find it ends at `E`, so it is
    // searched for once. Several are searched for through `nextStop`'s cache, so that one which
    // doesn't occur isn't searched for again, to the end of the input, on every run.
    const search =
      stops.length === 1
        ? `{p=I.indexOf(${JSON.stringify(String.fromCharCode(stops[0] ?? outOfBounds(0)))},p);if(p<0)p=E}`
        : `p=R.nextStop(${this.const(new StopCache(stops.map((stop) => String.fromCharCode(stop))))},$S,p);`
    // A cached search costs more than a plain one, so it waits for a longer run
    const head = stops.length === 1 ? SearchHead : 2 * SearchHead
    return (
      `${st}=p;${hash}=p+${head}<E?p+${head}:E;` +
      `while(p<${hash}&&(${character}=I.charCodeAt(p),${test}))p++;` +
      // A run that ends right after the head needs no search
      `if(p===${hash}&&p<E&&(${character}=I.charCodeAt(p),${test}))${search}${finish}`
    )
  }

  /**
   * `escaped`. In a resumable build it keeps the closure compiler's
   * checkpoints: where the next segment starts and, unless raw, the text
   * so far, saved when a segment or an escape runs out of input.
   */
  escaped(
    parserLike: ParserLike,
    node: NodeOf<"Escaped">,
    out: string | null,
    fail: string,
    fn: Fn,
    delta: number
  ): string {
    const enc = node.encoding
    const ctrl = node.control
    const rd = enc === undefined ? undefined : this.reader(enc)
    if (rd !== undefined && !(ctrl < rd.fast)) return this.delegate(parserLike, !node.raw, out, fail, fn)
    const raw = node.raw
    const currentUndefined = this.resumable ? this.resumePoint(fn) : undefined
    const acc = raw ? null : (out ?? this.v(fn))
    const text = raw ? null : this.v(fn)
    const right = this.v(fn)
    const st = currentUndefined?.entry ?? this.v(fn)
    const okv = this.v(fn)
    const loop = this.label()
    const bad = this.label()
    /** Saves the checkpoint of a segment starting at `pos`, when the parse ran out of input. */
    const save = (pos: string) =>
      currentUndefined === undefined
        ? ""
        : `if($S.mode==="Incomplete"&&$S.resume!==void 0)R.save($S,${currentUndefined.key},${currentUndefined.entry},${raw ? pos : `{out:${acc},pos:${pos}}`});`
    const normal = this.gen(node.normal, !raw, text, `break ${bad};`, fn, delta)
    const escape = this.gen(node.escape, !raw, text, `${save(right)}${fail}`, fn, delta)
    const onNormal = raw
      ? `if(p===${right}){$S.mode="Cut";${fail}}continue ${loop};`
      : `if(p!==${right}){${acc}+=${text};continue ${loop}}`
    const slice = enc !== undefined ? this.text(enc, st) : this.kind === 0 ? `I.slice(${st},p)` : `I.subarray(${st},p)`
    const ctrlTest =
      rd === undefined
        ? `p<E&&${this.unit("p")}===${this.num(ctrl)}`
        : `${rd.guard("p")}&&${rd.unit("p")}===${this.num(ctrl)}`
    // In a resumable build, running out of a partial input (not stopping
    // before a non-control character) leaves the text incomplete
    const stop = currentUndefined === undefined ? loop : this.label()
    const loopCode =
      `${loop}:while(p<E){${right}=p;${okv}=false;` +
      `${bad}:{${normal}${okv}=true;}` +
      `if(${okv}){${onNormal}}else{if($S.mode!=="Backtrack"){${save(right)}${fail}}p=${right}}` +
      `if(${ctrlTest}){p+=${rd?.width ?? 1};${escape}${raw ? "" : `${acc}+=${text};`}}else break ${stop};}`
    const body =
      currentUndefined === undefined
        ? loopCode
        : `${stop}:{${loopCode}if($S.partial){$S.incomplete(0);${save("p")}${fail}}}`
    if (currentUndefined === undefined) {
      return `${raw ? `${st}=p;` : `${acc}="";`}${body}${raw && out !== null ? `${out}=${slice};` : ""}`
    }
    // `acc` is set unless raw
    if (acc !== null) return currentUndefined.wrap(acc, `${acc}=cp.out;p=cp.pos;`, `${acc}="";`, body)
    const value = out ?? this.v(fn)
    return currentUndefined.wrap(value, "p=cp;", "", `${body}${value}=${out === null ? "void 0" : slice};`)
  }
}

/**
 * A parser that exists only as a description, for the rewrites of
 * `Emitter.repeatRun`. `step` is never run on the paths they compile (the
 * token code of a native `takeWhile`, and alternatives inline), so it is
 * the step of the repetition's element, which describes the same language
 * when its value is unused.
 */
const synthetic = (node: Node, step: Step): ParserLike => {
  const described: ParserLike & { readonly [NodeId]: Node } = { step, name: Option.none(), [NodeId]: node }
  return described
}

/** The UTF-16 code units of a string. */
const unitsOf = (text: string): Array<number> =>
  globalThis.Array.from({ length: text.length }, (_, index) => text.charCodeAt(index))

/** The source of a compiled parser, with the values it reads as `C`. */
interface Generated {
  readonly source: string
  readonly constants: ReadonlyArray<unknown>
  readonly fallbacks: ReadonlyArray<Fallback>
}

/**
 * Declares each of the values in `C` as a constant of its own, `c0`, `c1`, …:
 * V8 folds an immutable variable of the enclosing function into optimized
 * code, where an element of an array is loaded and checked on every use.
 */
const hoistConstants = (count: number): string =>
  count === 0
    ? ""
    : `const ${globalThis.Array.from({ length: count }, (_, index) => `c${index}=C[${index}]`).join(",")};`

/** Generates the source of a compiled parser, without building it. */
const generate = (root: ParserLike, kind: 0 | 1 | 2, resumable = false): Generated => {
  const emitter = new Emitter(root, kind, resumable)
  const main = emitter.rule(root, true)
  // Generated code reads past `end` expecting nothing to match there, which
  // holds when `end` is the input's length, as it is in the runners; other
  // states run the closure compiler's step, built on first use.
  let closure: Step | undefined
  const short = emitter.const((state: State<any>) =>
    (closure ??= createClosureCompiler(kind, resumable).compile(root, true))(state)
  )
  // `$L` is the highest offset with a checkpoint as the run starts (see
  // `Checkpoints.last`): one the run saves itself is missed, which only
  // costs a scan that runs again rather than resuming
  const source =
    `"use strict";${hoistConstants(emitter.constants.length)}let $I,$E,$S,$L,P;${emitter.functions.join("\n")}\n${emitter.steps.join("")}` +
    `return function run(state){if(state.end!==state.input.length)return ${short}(state);` +
    `const sI=$I,sE=$E,sS=$S,sL=$L,sP=P;$I=state.input;$E=state.end;$S=state;` +
    `$L=state.resume===void 0?-1:state.resume.last;` +
    `try{const v=${main}(state.pos);if(v!==F)state.pos=P;return v}` +
    // A call-stack overflow is a `TooDeep` failure, as `Stack.run` reports it
    `catch(e){if(!R.isStackOverflow(e))throw e;return R.tooDeep(state)}finally{$I=sI;$E=sE;$S=sS;$L=sL;P=sP}}`
  return { source, constants: emitter.constants, fallbacks: emitter.fallbacks }
}

/** A root parser compiled with `new Function`, with its generated source. */
interface JitCompiled extends CompiledRoot {
  readonly source: string
}

/**
 * Compiles a root parser for one input kind with `new Function`. The step
 * is the generated entry, which handles every state and reports call-stack
 * overflows itself.
 */
const compileJit = (root: ParserLike, kind: 0 | 1 | 2, resumable = false): JitCompiled => {
  const { constants, fallbacks, source } = generate(root, kind, resumable)
  // SAFETY: the generated source returns its `run` function, which takes a state and returns a value or `Fail`
  const step = globalThis.Function("C", "F", "R", source)(constants, Fail, runtime) as Step
  return { step, fallbacks, source }
}

/**
 * The JIT as a backend: generated code where `new Function` is allowed,
 * otherwise (or if generating fails) the closure compiler.
 */
export const backend: Backend = {
  build: (parserLike, kind, resumable) => {
    if (!jitSupported()) return closureBackend.build(parserLike, kind, resumable)
    return Result.match(
      Result.try(() => compileJit(parserLike, kind, resumable)),
      {
        onSuccess: ({ fallbacks, source, step }) => ({
          backend: "jit" as const,
          step,
          guarded: true,
          fallbacks,
          error: undefined,
          source
        }),
        // Fall back to the closure compiler, remembering why
        onFailure: (error) => ({ ...closureBackend.build(parserLike, kind, resumable), jitError: error })
      }
    )
  }
}

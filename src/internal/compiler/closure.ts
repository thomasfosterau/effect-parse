/**
 * The closure compiler: turns a parser's description into specialized
 * closures with the step signature. Compiled steps return a value, or
 * `Fail` with only `state.mode` set: no diagnostics are recorded.
 *
 * Nothing here generates code, so it works under a Content Security
 * Policy. Parsers that can't be compiled run their own (interpreted) steps
 * on the same state.
 */
import * as Predicate from "effect/Predicate"
import type { Encoding } from "../../Encoding.js"
import type { ErrMode, Input, State } from "../../Input.js"
import { Fail } from "../../Input.js"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type { Node, NodeOf, ParserLike } from "../node.js"
import { addEntry, flushEntries, fromEntries, isPlainKey } from "../entries.js"
import { Defer, labelOf, nodeOf, scansFloat } from "../node.js"
import { floatScan, floatTexts, scanFloatBytes, scanFloatString, toFloat } from "../numbers.js"
import { charOf, fastLimit, firstCodePoint, fold, textIn, utf16be, utf16le, utf8, utf8Text, validate } from "../text.js"
import { countTokens, indexOf, indexOfAny } from "../tokens.js"
import { tupleStep } from "../tuple.js"
import type { AltPlan } from "./first.js"
import { Key } from "../key.js"
import * as Resume from "../resume.js"
import type { Backend } from "./registry.js"
import type { EntryPair } from "./entries.js"
import { buildsEntries, pairOf } from "./entries.js"
import { FirstSets, planAlt } from "./first.js"
import { nextStop, SearchHead, StopCache, stopChars } from "./search.js"
import { acceptTable, kindOfEncoding, TableSize, textSet, tokenSet } from "./sets.js"

import { at as arrayAt, outOfBounds, recordAt } from "../array.js"
export type Step = (state: State<any>) => any

/** A parser that the compiler left to its interpreted step. */
export interface Fallback {
  readonly name: string | undefined
  readonly tag: Node["_tag"]
  readonly reason: string
}

/** The maximum number of distinct parsers compiled for one root. */
const maxNodes = 2048

const BT: ErrMode = "Backtrack"
const CUT: ErrMode = "Cut"
const INC: ErrMode = "Incomplete"

/**
 * How many units past the cursor a single token can depend on (a code
 * point is at most 4 units). In a partial parse, a token parser that read
 * no closer than this to the end of the input behaves exactly as on
 * complete input.
 */
const Margin = 4

/** The key a scan's interpreted step saves its streaming checkpoints under (see `internal/resume.ts`), if any. */
export const scanKey = (parserLike: ParserLike): Key | undefined => {
  const node = nodeOf(parserLike)
  return Predicate.isTagged(node, "TakeWhile") ||
    Predicate.isTagged(node, "TakeUntil") ||
    Predicate.isTagged(node, "TakeUntilAny")
    ? node.key
    : undefined
}

const lowerAscii = (code: number): number => (code >= 65 && code <= 90 ? code + 32 : code)

interface Slot {
  fn: Step | undefined
}

class Compiler {
  readonly used = new Map<ParserLike, Slot>()
  readonly unused = new Map<ParserLike, Slot>()
  readonly firsts: FirstSets
  readonly fallbacks: Array<Fallback> = []
  private readonly fellBack = new Set<ParserLike>()
  private budget = maxNodes

  /**
   * `resumable`: compile for streaming parses, which may be partial (see
   * `state.partial`) and keep checkpoints (see `internal/resume.ts`).
   */
  constructor(
    readonly kind: 0 | 1 | 2,
    readonly resumable = false
  ) {
    this.firsts = new FirstSets(kind)
  }

  /**
   * In a resumable build, runs the compiled token parser `step`, and falls
   * back to the interpreted one when it read within `lookahead` units of
   * the end of a partial input, where it might have to report `Incomplete`.
   * Compiled token parsers leave `state.pos` where they stopped reading,
   * even when they fail.
   */
  private partialSafe(parserLike: ParserLike, step: Step, lookahead: number): Step {
    if (!this.resumable) return step
    const interpreted = parserLike.step
    const ahead = Math.max(lookahead, Margin)
    const key = scanKey(parserLike)
    if (key !== undefined) {
      // A scan that ran out of input in an earlier attempt resumes from its checkpoint, interpreted
      return (state) => {
        if (Resume.has(state, key, state.pos)) return interpreted(state)
        if (!state.partial) return step(state)
        const start = state.pos
        const stepResult = step(state)
        if (state.pos + ahead <= state.end) return stepResult
        state.pos = start
        return interpreted(state)
      }
    }
    return (state) => {
      if (!state.partial) return step(state)
      const start = state.pos
      const stepResult = step(state)
      if (state.pos + ahead <= state.end) return stepResult
      state.pos = start
      return interpreted(state)
    }
  }

  /** Compiles `parserLike`; when `used` is false its output is not needed. */
  compile(parserLike: ParserLike, used: boolean): Step {
    const memo = used ? this.used : this.unused
    const slot = memo.get(parserLike)
    if (slot !== undefined) {
      if (slot.fn !== undefined) return slot.fn
      // A cycle through `suspend`: the slot is filled once the cycle is compiled, before any parse runs
      return (state) => (slot.fn ?? parserLike.step)(state)
    }
    const fresh: Slot = { fn: undefined }
    memo.set(parserLike, fresh)
    const node = nodeOf(parserLike)
    const fn =
      --this.budget < 0 ? this.fallback(parserLike, node, "node budget exceeded") : this.build(parserLike, node, used)
    fresh.fn = fn
    return fn
  }

  fallback(parserLike: ParserLike, node: Node, reason: string): Step {
    this.note(parserLike, node, reason)
    return parserLike.step
  }

  /** Records that (part of) `parserLike` runs interpreted. */
  note(parserLike: ParserLike, node: Node, reason: string): void {
    if (!this.fellBack.has(parserLike)) {
      this.fellBack.add(parserLike)
      this.fallbacks.push({ name: labelOf(parserLike), tag: node._tag, reason })
    }
  }

  /** Whether a token node reads this input kind natively. */
  private native(enc: Encoding<any> | undefined): boolean {
    return enc === undefined ? this.kind !== 2 : kindOfEncoding(enc) === this.kind
  }

  build(parserLike: ParserLike, node: Node, used: boolean): Step {
    switch (node._tag) {
      case "Opaque":
        return this.fallback(parserLike, node, "not describable (Parser.make, gen, ...)")
      case "Fixed":
        // `Binary`'s numbers: the step is already what a closure would be
        return parserLike.step
      case "Combinator":
        return node.build(node.parsers.map((parser) => this.compile(parser, true)))
      case "Succeed": {
        const value = node.value
        return () => value
      }
      case "Sync": {
        const evaluate = node.evaluate
        return used ? () => evaluate() : () => undefined
      }
      case "Fail": {
        const mode = node.mode
        return (state) => {
          state.mode = mode
          return Fail
        }
      }
      case "Eof":
        return (state) => {
          if (state.pos < state.end) {
            state.mode = BT
            return Fail
          }
          // `eof`'s own failure: `Incomplete`, needing one more unit
          if (state.partial) return state.incomplete(1)
          return undefined
        }
      case "Location":
        return (state) => state.pos
      case "RestLen":
        return (state) => state.end - state.pos
      case "Suspend":
        return this.compile(node.resolve(), used)
      case "Any":
      case "Literal":
      case "OneOf":
      case "Take":
      case "TakeWhile":
      case "TakeUntil":
      case "TakeUntilAny":
      case "Rest":
        if (!this.native(node.encoding)) return this.fallback(parserLike, node, "token parser on array input")
        return this.partialSafe(
          parserLike,
          node.encoding === undefined
            ? this.token(parserLike, node, used)
            : this.text(parserLike, node, node.encoding, used),
          marginOf(node)
        )
      case "TillLineEnding":
      case "Identifier":
      case "Bom":
        return this.fallback(parserLike, node, "leaf parser without a compiled form")
      case "Escaped":
        if (!this.native(node.encoding)) return this.fallback(parserLike, node, "token parser on array input")
        return this.escaped(node)
      case "Map": {
        if (!used) return this.compile(node.self, false)
        if (node.f === toFloat) {
          const step = this.float(node)
          if (step !== undefined) return step
        }
        // Streaming builds keep the array, which their checkpoints hold
        if (node.f === fromEntries && buildsEntries(node.self)) return this.entries(node.self)
        const compileResult = this.compile(node.self, true)
        const nodeF = node.f
        return (state) => {
          const value = compileResult(state)
          return value === Fail ? Fail : nodeF(value)
        }
      }
      case "As": {
        const step = this.compile(node.self, false)
        if (!used) return step
        const value = node.value
        return (state) => (step(state) === Fail ? Fail : value)
      }
      case "Tap": {
        const step = this.compile(node.self, true)
        const nodeF = node.f
        return (state) => {
          const value = step(state)
          if (value !== Fail) nodeF(value)
          return value
        }
      }
      case "TryMap": {
        const step = this.compile(node.self, true)
        const nodeF = node.f
        return (state) => {
          const value = step(state)
          if (value === Fail) return Fail
          const result = nodeF(value)
          if (Result.isSuccess(result)) return result.success
          state.mode = BT
          return Fail
        }
      }
      case "FilterMap": {
        const step = this.compile(node.self, true)
        const nodeF = node.f
        return (state) => {
          const value = step(state)
          if (value === Fail) return Fail
          const option = nodeF(value)
          if (Option.isSome(option)) return option.value
          state.mode = BT
          return Fail
        }
      }
      case "FastPath": {
        const step = this.compile(node.self, used)
        const fast = node.fast
        return (state) => {
          const start = state.pos
          const fastResult = fast(state)
          if (fastResult !== Defer) return fastResult
          state.pos = start
          return step(state)
        }
      }
      case "MapOrFail": {
        const step = this.compile(node.self, true)
        const nodeF = node.f
        return (state) => {
          const first = step(state)
          if (first === Fail) return Fail
          const second = nodeF(first)
          if (second === Fail) state.mode = BT
          return second
        }
      }
      case "Filter": {
        const step = this.compile(node.self, true)
        const predicate = node.predicate
        return (state) => {
          const value = step(state)
          if (value === Fail) return Fail
          if (predicate(value)) return value
          state.mode = BT
          return Fail
        }
      }
      case "FlatMap": {
        // The parser returned by `f` runs interpreted
        const step = this.compile(node.self, true)
        const nodeF = node.f
        this.note(parserLike, node, "the parser returned by the function runs interpreted")
        return (state) => {
          const value = step(state)
          return value === Fail ? Fail : nodeF(value).step(state)
        }
      }
      case "Taken":
        if (node.encoding !== undefined && !this.native(node.encoding)) {
          return this.fallback(parserLike, node, "Text parser on another input kind")
        }
        return this.taken(node, used)
      case "WithTaken": {
        const step = this.compile(node.self, true)
        return (state) => {
          const start = state.pos
          const value = step(state)
          return value === Fail ? Fail : [value, state.slice(start, state.pos)]
        }
      }
      case "MapSpan": {
        const step = this.compile(node.self, used)
        if (!used) return step
        const nodeF = node.f
        return (state) => {
          const start = state.pos
          const value = step(state)
          return value === Fail ? Fail : nodeF(value, start, state.pos)
        }
      }
      case "Span": {
        const step = this.compile(node.self, false)
        if (!used) return step
        return (state) => {
          const start = state.pos
          return step(state) === Fail ? Fail : { start, end: state.pos }
        }
      }
      case "WithSpan": {
        const step = this.compile(node.self, true)
        return (state) => {
          const start = state.pos
          const value = step(state)
          return value === Fail ? Fail : [value, { start, end: state.pos }]
        }
      }
      case "Mode": {
        const step = this.compile(node.self, used)
        const from = node.from
        const to = node.to
        return (state) => {
          const value = step(state)
          if (value === Fail && state.mode === from) state.mode = to
          return value
        }
      }
      case "Context":
      case "Expected":
      case "Quiet":
      case "MapError":
      case "OrFail":
      case "Trace":
      case "Syntax":
      case "RetryAfter":
        // Diagnostics only, or inactive outside parseRecoverable / tracing
        return this.compile(node.self, used)
      case "ResumeAfter": {
        const step = this.compile(node.self, used)
        if (!used) return step
        return (state) => {
          const value = step(state)
          return value === Fail ? Fail : Option.some(value)
        }
      }
      case "Opt":
      case "OrElseSucceed": {
        const step = this.compile(node.self, used)
        const orElse = !used ? undefined : Predicate.isTagged(node, "Opt") ? Option.none : node.value
        const some = used && Predicate.isTagged(node, "Opt")
        return (state) => {
          const start = state.pos
          const value = step(state)
          if (value !== Fail) return some ? Option.some(value) : value
          if (state.mode !== BT) return Fail
          state.pos = start
          return orElse === undefined ? undefined : orElse()
        }
      }
      case "Peek": {
        const step = this.compile(node.self, used)
        return (state) => {
          const start = state.pos
          const value = step(state)
          if (value !== Fail) state.pos = start
          return value
        }
      }
      case "Not": {
        const step = this.compile(node.self, false)
        return (state) => {
          const start = state.pos
          if (step(state) !== Fail) {
            state.pos = start
            state.mode = BT
            return Fail
          }
          if (state.mode !== BT) return Fail
          state.pos = start
          return undefined
        }
      }
      case "Seq":
        return this.seq(node, used)
      case "Struct": {
        const keys = node.keys
        const steps = node.parsers.map((parser) => this.compile(parser, used))
        const count = steps.length
        if (!used) return this.chain(steps)
        return (state) => {
          const out: Record<string, unknown> = {}
          for (let index = 0; index < count; index++) {
            const value = (steps[index] ?? outOfBounds(index))(state)
            if (value === Fail) return Fail
            out[keys[index] ?? outOfBounds(index)] = value
          }
          return out
        }
      }
      case "SeqWith": {
        const steps = node.parsers.map((parser) => this.compile(parser, used))
        if (!used) return this.chain(steps)
        return this.seqWith(steps, node.f)
      }
      case "ZipWith": {
        const c1 = this.compile(node.self, used)
        const c2 = this.compile(node.that, used)
        if (!used) return this.chain([c1, c2])
        const nodeF = node.f
        return (state) => {
          const first = c1(state)
          if (first === Fail) return Fail
          const second = c2(state)
          return second === Fail ? Fail : nodeF(first, second)
        }
      }
      case "Alt":
        return this.alt(node, used)
      case "Dispatch":
        return this.dispatch(parserLike, node, used)
      case "Repeat":
      case "Fold": {
        // A run of a character set whose characters are not kept scans as a `takeWhile`
        const element = Predicate.isTagged(node, "Repeat") && !used ? nodeOf(node.self) : undefined
        if (
          element !== undefined &&
          Predicate.isTagged(element, "OneOf") &&
          this.kind !== 2 &&
          this.native(element.encoding)
        ) {
          const { encoding, negate, set } = element
          const run: NodeOf<"TakeWhile"> = { _tag: "TakeWhile", set, negate, encoding, min: node.min, max: node.max }
          // The repetition's own step is the exact fallback near the end of a partial input
          return this.partialSafe(
            parserLike,
            encoding === undefined ? this.token(parserLike, run, false) : this.text(parserLike, run, encoding, false),
            Margin
          )
        }
        return this.repeat(node, used)
      }
      case "RepeatTill":
        return this.repeatTill(node)
      case "Separated":
        return this.separated(node, used)
      case "SeparatedFold":
        return this.separatedFold(node)
      case "Service":
      case "Provide":
        return this.fallback(parserLike, node, "services stay interpreted")
    }
  }

  /** `seqWith`: up to three parsers without an array of values. */
  seqWith(steps: ReadonlyArray<Step>, mapper: NodeOf<"SeqWith">["f"]): Step {
    const count = steps.length
    if (count === 0) return () => mapper()
    if (count === 1) {
      const c1 = steps[0] ?? outOfBounds(0)
      return (state) => {
        const value = c1(state)
        return value === Fail ? Fail : mapper(value)
      }
    }
    if (count === 2) {
      const c1 = steps[0] ?? outOfBounds(0)
      const c2 = steps[1] ?? outOfBounds(1)
      return (state) => {
        const first = c1(state)
        if (first === Fail) return Fail
        const second = c2(state)
        return second === Fail ? Fail : mapper(first, second)
      }
    }
    if (count === 3) {
      const c1 = steps[0] ?? outOfBounds(0)
      const c2 = steps[1] ?? outOfBounds(1)
      const c3 = steps[2] ?? outOfBounds(2)
      return (state) => {
        const first = c1(state)
        if (first === Fail) return Fail
        const second = c2(state)
        if (second === Fail) return Fail
        const third = c3(state)
        return third === Fail ? Fail : mapper(first, second, third)
      }
    }
    return (state) => {
      const values = new Array(count)
      for (let index = 0; index < count; index++) {
        const value = (steps[index] ?? outOfBounds(index))(state)
        if (value === Fail) return Fail
        values[index] = value
      }
      return mapper(...values)
    }
  }

  /** Runs steps in order, for their effect on the cursor only. */
  chain(steps: ReadonlyArray<Step>): Step {
    const count = steps.length
    if (count === 0) return () => undefined
    if (count === 1) return steps[0] ?? outOfBounds(0)
    if (count === 2) {
      const firstStep = steps[0] ?? outOfBounds(0)
      const secondStep = steps[1] ?? outOfBounds(1)
      return (state) => (firstStep(state) === Fail ? Fail : secondStep(state))
    }
    return (state) => {
      for (let index = 0; index < count; index++) if ((steps[index] ?? outOfBounds(index))(state) === Fail) return Fail
      return undefined
    }
  }

  seq(node: NodeOf<"Seq">, used: boolean): Step {
    const output = node.output
    const keep = (index: number) =>
      used && (output === "tuple" || output === index || (Array.isArray(output) && output.includes(index)))
    const steps = node.parsers.map((parser, index) => this.compile(parser, keep(index)))
    const count = steps.length
    if (!used) return this.chain(steps)
    if (output === "tuple") return tupleStep(steps)
    if (Predicate.isNumber(output)) {
      if (count === 2) {
        const firstStep = steps[0] ?? outOfBounds(0)
        const secondStep = steps[1] ?? outOfBounds(1)
        return output === 0
          ? (state) => {
              const item = firstStep(state)
              if (item === Fail) return Fail
              return secondStep(state) === Fail ? Fail : item
            }
          : (state) => (firstStep(state) === Fail ? Fail : secondStep(state))
      }
      return (state) => {
        let out: unknown
        for (let index = 0; index < count; index++) {
          const value = (steps[index] ?? outOfBounds(index))(state)
          if (value === Fail) return Fail
          if (index === output) out = value
        }
        return out
      }
    }
    const [i0, i1] = output
    return (state) => {
      let item: unknown
      let other: unknown
      for (let index = 0; index < count; index++) {
        const value = (steps[index] ?? outOfBounds(index))(state)
        if (value === Fail) return Fail
        if (index === i0) item = value
        else if (index === i1) other = value
      }
      return [item, other]
    }
  }

  /** The unit at the cursor, or -1 at the end of the input. */
  private unitReader(): (s: State<any>) => number {
    return this.kind === 0
      ? (state: State<string>) => (state.pos < state.end ? state.input.charCodeAt(state.pos) : -1)
      : (state: State<Uint8Array>) => (state.pos < state.end ? (state.input[state.pos] ?? outOfBounds(state.pos)) : -1)
  }

  alt(node: NodeOf<"Alt">, used: boolean): Step {
    const steps = node.parsers.map((parser) => this.compile(parser, used))
    const count = steps.length
    if (count === 0) {
      return (state) => {
        state.mode = BT
        return Fail
      }
    }
    if (count === 1) return steps[0] ?? outOfBounds(0)
    const plan: AltPlan | undefined =
      this.kind === 2 ? undefined : planAlt(node.parsers.map((parser) => this.firsts.of(parser)))
    if (plan === undefined) {
      return (state) => {
        const start = state.pos
        for (let index = 0; index < count; index++) {
          const value = (steps[index] ?? outOfBounds(index))(state)
          if (value !== Fail) return value
          if (state.mode !== BT) return Fail
          state.pos = start
        }
        state.mode = BT
        return Fail
      }
    }
    const lists = plan.lists.map((list) => list.map((index) => steps[index] ?? outOfBounds(index)))
    const { byUnit, end, high } = plan
    const unit = this.unitReader()
    const resumable = this.resumable
    return (state) => {
      // Near the end of a partial input, branches may be incomplete rather than fail
      const unitValue = resumable && state.partial && state.pos + Margin > state.end ? -2 : unit(state)
      const candidates =
        unitValue === -2
          ? steps
          : arrayAt(
              lists,
              unitValue < 0 ? end : unitValue < TableSize ? (byUnit[unitValue] ?? outOfBounds(unitValue)) : high
            )
      const start = state.pos
      for (let index = 0; index < candidates.length; index++) {
        const value = (candidates[index] ?? outOfBounds(index))(state)
        if (value !== Fail) return value
        if (state.mode !== BT) return Fail
        state.pos = start
      }
      state.mode = BT
      return Fail
    }
  }

  dispatch(parserLike: ParserLike, node: NodeOf<"Dispatch">, used: boolean): Step {
    const selector = this.compile(node.selector, true)
    const choose = node.choose
    const compiled = new Map<ParserLike, Step>()
    if (node.cases !== undefined) {
      for (const key of Reflect.ownKeys(node.cases)) {
        const recordAtResult = recordAt(node.cases, key)
        if (!compiled.has(recordAtResult)) compiled.set(recordAtResult, this.compile(recordAtResult, used))
      }
    }
    if (node.otherwise !== undefined && !compiled.has(node.otherwise)) {
      compiled.set(node.otherwise, this.compile(node.otherwise, used))
    }
    const general: Step = (state) => {
      const start = state.pos
      const key = selector(state)
      if (key === Fail) return Fail
      const chooseResult = choose(key)
      if (chooseResult === undefined) {
        state.pos = start
        state.mode = BT
        return Fail
      }
      return (compiled.get(chooseResult) ?? chooseResult.step)(state)
    }
    if (node.cases === undefined) {
      this.note(parserLike, node, "the parser returned by the function of cases runs interpreted")
      return general
    }
    // Switch on the next unit when the selector is `any` or `peek(any)`
    const top = nodeOf(node.selector)
    const peek = Predicate.isTagged(top, "Peek")
    const sel = peek ? nodeOf(top.self) : top
    if (!Predicate.isTagged(sel, "Any") || !this.native(sel.encoding)) return general
    const enc = sel.encoding
    // Units below `limit` are whole tokens, so the key is known in advance
    const limit = enc === undefined ? (this.kind === 0 ? 0xd800 : TableSize) : Math.min(fastLimit(enc), 0xd800)
    const size = Math.min(limit, TableSize)
    if (size === 0) return general
    const table: Array<Step | null> = []
    for (let value = 0; value < size; value++) {
      const key = enc === undefined && this.kind === 1 ? value : charOf(value)
      const chooseResult = choose(key)
      table.push(chooseResult === undefined ? null : (compiled.get(chooseResult) ?? chooseResult.step))
    }
    const unit = this.unitReader()
    const advance = peek ? 0 : 1
    const resumable = this.resumable
    return (state) => {
      if (resumable && state.partial && state.pos + Margin > state.end) return general(state)
      const unitValue = unit(state)
      if (unitValue < 0) {
        state.mode = BT
        return Fail
      }
      if (unitValue >= size) return general(state)
      const step = arrayAt(table, unitValue)
      if (step === null) {
        state.mode = BT
        return Fail
      }
      state.pos += advance
      return step(state)
    }
  }

  repeat(node: NodeOf<"Repeat"> | NodeOf<"Fold">, used: boolean): Step {
    const { max, min } = node
    // Bounded or not, the repetition checks progress below.
    const isFold = Predicate.isTagged(node, "Fold")
    const cond = isFold ? node.while : undefined
    const step = this.compile(node.self, used)
    const resumable = this.resumable
    const key = new Key()
    // The accumulator: an array, the fold's value, or nothing when unused (and unneeded by `while`)
    const tracked = used || cond !== undefined
    const init: () => unknown = !tracked ? () => undefined : isFold ? node.init : () => []
    const add: (acc: any, a: unknown) => unknown = !tracked
      ? (acc) => acc
      : isFold
        ? node.f
        : (acc, value) => {
            acc.push(value)
            return acc
          }
    return (state) => {
      const entry = state.pos
      let acc: unknown
      let count = 0
      let resumed = false
      if (resumable && state.resume !== undefined) {
        // SAFETY: only this loop saves checkpoints under `key`: `{ acc, count, pos }` when it runs out, a `Done` when it completes
        const cp = Resume.take(state, key, entry) as
          | Resume.Done
          | { acc: unknown; count: number; pos: number }
          | undefined
        if (cp instanceof Resume.Done) {
          state.pos = cp.pos
          return cp.value
        }
        if (cp !== undefined) {
          acc = cp.acc
          count = cp.count
          state.pos = cp.pos
          resumed = true
        }
      }
      if (!resumed) acc = init()
      for (; count < max; count++) {
        if (cond !== undefined && count >= min && !cond(acc)) break
        const start = state.pos
        const value = step(state)
        if (value === Fail) {
          if (state.mode === INC && state.resume !== undefined)
            Resume.save(state, key, entry, { acc, count, pos: start })
          if (state.mode !== BT || count < min) return Fail
          state.pos = start
          return resumed ? Resume.done(state, key, entry, true, acc) : acc
        }
        if (state.pos === start) {
          state.mode = CUT
          return Fail
        }
        acc = add(acc, value)
      }
      return resumed ? Resume.done(state, key, entry, true, acc) : acc
    }
  }

  /**
   * `map(self, Object.fromEntries)`, where `buildsEntries(self)`: builds the
   * object directly (see the JIT).
   */
  private entries(parserLike: ParserLike): Step {
    const node = nodeOf(parserLike)
    if (Predicate.isTagged(node, "Mode")) {
      const step = this.entries(node.self)
      const from = node.from
      const to = node.to
      return (state) => {
        const value = step(state)
        if (value === Fail && state.mode === from) state.mode = to
        return value
      }
    }
    if (Predicate.isTagged(node, "Seq")) {
      // SAFETY: `buildsEntries` passes through a sequence only when it keeps one output, by index
      const output = node.output as number
      const steps = node.parsers.map((parser, index) =>
        index === output ? this.entries(parser) : this.compile(parser, false)
      )
      return (state) => {
        let out: unknown
        for (let innerIndex = 0; innerIndex < steps.length; innerIndex++) {
          const value = (steps[innerIndex] ?? outOfBounds(innerIndex))(state)
          if (value === Fail) return Fail
          if (innerIndex === output) out = value
        }
        return out
      }
    }
    if (Predicate.isTagged(node, "Repeat") || Predicate.isTagged(node, "Separated")) {
      const pair = pairOf(node.self)
      if (pair !== undefined) return this.entriesLoop(node, pair)
      // Not reached (`buildsEntries` found the pair): build the pairs, then the object
      const step = this.compile(parserLike, true)
      return (state) => {
        const value = step(state)
        // SAFETY: a used `repeat` or `separated` returns the array of its elements, here the pairs
        return value === Fail ? Fail : fromEntries(value as Iterable<readonly [PropertyKey, unknown]>)
      }
    }
    // SAFETY: the other nodes `buildsEntries` passes through are diagnostics, which all wrap a `self`
    return this.entries((node as { readonly self: ParserLike }).self)
  }

  private entriesLoop(node: NodeOf<"Repeat"> | NodeOf<"Separated">, pair: EntryPair): Step {
    const parts = pair.parsers.map((parser, index) => this.compile(parser, index === pair.key || index === pair.value))
    const { key: ki, value: vi } = pair
    // Parses an entry and adds it to `acc`
    const entry = (state: State<any>, acc: EntriesAcc): boolean => {
      let key: unknown
      let value: unknown
      for (let innerIndex = 0; innerIndex < parts.length; innerIndex++) {
        const innerValue = (parts[innerIndex] ?? outOfBounds(innerIndex))(state)
        if (innerValue === Fail) return false
        if (innerIndex === ki) key = innerValue
        else if (innerIndex === vi) value = innerValue
      }
      acc.add(key, value)
      return true
    }
    const { max, min } = node
    // Bounded or not, the repetition checks progress below.
    // A streaming build's checkpoint holds the object built so far (see `repeat`)
    const resumable = this.resumable
    const site = new Key()
    if (Predicate.isTagged(node, "Repeat")) {
      return (state) => {
        const at = state.pos
        const cp = resumable && state.resume !== undefined ? resumeEntries(state, site, at) : undefined
        if (cp instanceof Resume.Done) return cp.value
        const resumed = cp !== undefined
        const acc = cp?.acc ?? new EntriesAcc()
        for (let count = cp?.count ?? 0; count < max; count++) {
          const start = state.pos
          let key: unknown
          let value: unknown
          let ok = true
          for (let innerIndex = 0; innerIndex < parts.length; innerIndex++) {
            const innerValue = (parts[innerIndex] ?? outOfBounds(innerIndex))(state)
            if (innerValue === Fail) {
              ok = false
              break
            }
            if (innerIndex === ki) key = innerValue
            else if (innerIndex === vi) value = innerValue
          }
          if (!ok) {
            return stopEntries(state, site, at, resumed, acc, count, start, min)
          }
          if (state.pos === start) {
            state.mode = CUT
            return Fail
          }
          acc.add(key, value)
        }
        return entriesDone(state, site, at, resumed, acc)
      }
    }
    const sep = this.compile(node.separator, false)
    return (state) => {
      const at = state.pos
      const cp = resumable && state.resume !== undefined ? resumeEntries(state, site, at) : undefined
      if (cp instanceof Resume.Done) return cp.value
      const resumed = cp !== undefined
      const acc = cp?.acc ?? new EntriesAcc()
      let count = cp?.count ?? 0
      if (!resumed) {
        if (max === 0) return acc.result()
        const start = state.pos
        if (!entry(state, acc)) {
          if (state.mode !== BT || min > 0) return Fail
          state.pos = start
          return acc.result()
        }
        count++
      }
      while (count < max) {
        const start = state.pos
        if (sep(state) === Fail) {
          return stopEntries(state, site, at, resumed, acc, count, start, min)
        }
        if (state.pos === start) {
          state.mode = CUT
          return Fail
        }
        if (!entry(state, acc)) {
          return stopEntries(state, site, at, resumed, acc, count, start, min)
        }
        count++
      }
      return entriesDone(state, site, at, resumed, acc)
    }
  }

  repeatTill(node: NodeOf<"RepeatTill">): Step {
    const { max, min } = node
    const step = this.compile(node.self, true)
    const end = this.compile(node.end, true)
    return (state) => {
      const acc: Array<unknown> = []
      while (true) {
        const start = state.pos
        if (acc.length >= min) {
          const endResult = end(state)
          if (endResult !== Fail) return [acc, endResult]
          if (state.mode !== BT) return Fail
          state.pos = start
          if (acc.length >= max) return Fail
        }
        const value = step(state)
        if (value === Fail) return Fail
        if (state.pos === start) {
          state.mode = CUT
          return Fail
        }
        acc.push(value)
      }
    }
  }

  separated(node: NodeOf<"Separated">, used: boolean): Step {
    const { max, min } = node
    // Bounded or not, the repetition checks progress below.
    const step = this.compile(node.self, used)
    const sep = this.compile(node.separator, false)
    const resumable = this.resumable
    const key = new Key()
    return (state) => {
      const entry = state.pos
      let acc: Array<unknown> | undefined
      let count = 0
      let resumed = false
      if (resumable && state.resume !== undefined) {
        // SAFETY: only this loop saves checkpoints under `key`: `{ acc, count, pos }` when it runs out, a `Done` when it completes
        const cp = Resume.take(state, key, entry) as
          | Resume.Done
          | { acc: Array<unknown>; count: number; pos: number }
          | undefined
        if (cp instanceof Resume.Done) {
          state.pos = cp.pos
          return cp.value
        }
        if (cp !== undefined) {
          acc = cp.acc
          count = cp.count
          state.pos = cp.pos
          resumed = true
        }
      }
      if (!resumed) {
        acc = used ? [] : undefined
        if (max === 0) return acc
        const start = state.pos
        const first = step(state)
        if (first === Fail) {
          if (state.mode !== BT || min > 0) return Fail
          state.pos = start
          return acc
        }
        acc?.push(first)
        count = 1
      }
      while (count < max) {
        const start = state.pos
        if (sep(state) === Fail) {
          if (state.mode === INC && state.resume !== undefined)
            Resume.save(state, key, entry, { acc, count, pos: start })
          if (state.mode !== BT || count < min) return Fail
          state.pos = start
          return resumed ? Resume.done(state, key, entry, true, acc) : acc
        }
        if (state.pos === start) {
          state.mode = CUT
          return Fail
        }
        const value = step(state)
        if (value === Fail) {
          if (state.mode === INC && state.resume !== undefined)
            Resume.save(state, key, entry, { acc, count, pos: start })
          if (state.mode !== BT || count < min) return Fail
          state.pos = start
          return resumed ? Resume.done(state, key, entry, true, acc) : acc
        }
        acc?.push(value)
        count++
      }
      return resumed ? Resume.done(state, key, entry, true, acc) : acc
    }
  }

  separatedFold(node: NodeOf<"SeparatedFold">): Step {
    const step = this.compile(node.self, true)
    const sep = this.compile(node.separator, true)
    const op = node.op
    const resumable = this.resumable
    const key = new Key()
    if (!node.right) {
      return (state) => {
        const entry = state.pos
        let acc: unknown
        let resumed = false
        if (resumable && state.resume !== undefined) {
          // SAFETY: only this loop saves checkpoints under `key`: `{ acc, pos }` when it runs out, a `Done` when it completes
          const cp = Resume.take(state, key, entry) as Resume.Done | { acc: unknown; pos: number } | undefined
          if (cp instanceof Resume.Done) {
            state.pos = cp.pos
            return cp.value
          }
          if (cp !== undefined) {
            acc = cp.acc
            state.pos = cp.pos
            resumed = true
          }
        }
        if (!resumed) {
          acc = step(state)
          if (acc === Fail) return Fail
        }
        while (true) {
          const start = state.pos
          const sepResult = sep(state)
          if (sepResult === Fail) {
            if (state.mode === INC && state.resume !== undefined) Resume.save(state, key, entry, { acc, pos: start })
            if (state.mode !== BT) return Fail
            state.pos = start
            return resumed ? Resume.done(state, key, entry, true, acc) : acc
          }
          if (state.pos === start) {
            state.mode = CUT
            return Fail
          }
          const value = step(state)
          if (value === Fail) {
            if (state.mode === INC && state.resume !== undefined) Resume.save(state, key, entry, { acc, pos: start })
            if (state.mode !== BT) return Fail
            state.pos = start
            return resumed ? Resume.done(state, key, entry, true, acc) : acc
          }
          acc = op(acc, sepResult, value)
        }
      }
    }
    return (state) => {
      const first = step(state)
      if (first === Fail) return Fail
      const values: Array<unknown> = [first]
      const seps: Array<unknown> = []
      while (true) {
        const start = state.pos
        const sepResult = sep(state)
        if (sepResult === Fail) {
          if (state.mode !== BT) return Fail
          state.pos = start
          break
        }
        if (state.pos === start) {
          state.mode = CUT
          return Fail
        }
        const value = step(state)
        if (value === Fail) {
          if (state.mode !== BT) return Fail
          state.pos = start
          break
        }
        seps.push(sepResult)
        values.push(value)
      }
      let acc = values[values.length - 1]
      for (let index = seps.length - 1; index >= 0; index--) acc = op(values[index], seps[index], acc)
      return acc
    }
  }

  // ---------------------------------------------------------------------------
  // Token parsers (`Token`, `Ascii`)
  // ---------------------------------------------------------------------------

  token(parserLike: ParserLike, node: TokenNode, used: boolean): Step {
    // SAFETY: `build` compiles a token node without an encoding only when `native` holds, that is when `kind` is not 2
    const kind = this.kind as 0 | 1
    switch (node._tag) {
      case "Any":
        if (kind === 1) {
          return (state: State<Uint8Array>) => {
            const pos = state.pos
            if (pos >= state.end) return fail(state)
            state.pos = pos + 1
            return state.input[pos]
          }
        }
        return (state) => {
          const pos = state.pos
          if (pos >= state.end) return fail(state)
          const str: string = state.input
          const code = str.charCodeAt(pos)
          if (
            code >= 0xd800 &&
            code <= 0xdbff &&
            pos + 1 < str.length &&
            (str.charCodeAt(pos + 1) & 0xfc00) === 0xdc00
          ) {
            state.pos = pos + 2
            return used ? str.slice(pos, pos + 2) : undefined
          }
          state.pos = pos + 1
          return used ? str[pos] : undefined
        }
      case "Literal":
        return this.tokenLiteral(parserLike, node)
      case "OneOf": {
        const set = tokenSet(node.set, kind)
        const negate = node.negate
        const accept = acceptTable(set, negate)
        const test = set.test
        if (kind === 1) {
          return (state: State<Uint8Array>) => {
            const pos = state.pos
            if (pos >= state.end) return fail(state)
            const inputEntry = state.input[pos] ?? outOfBounds(pos)
            if (accept[inputEntry] === 0) return fail(state)
            state.pos = pos + 1
            return inputEntry
          }
        }
        return (state) => {
          const pos = state.pos
          if (pos >= state.end) return fail(state)
          const str: string = state.input
          const code = str.charCodeAt(pos)
          if (code < TableSize) {
            if (accept[code] === 0) return fail(state)
            state.pos = pos + 1
            return used ? str[pos] : undefined
          }
          let cp = code
          if (code >= 0xd800 && code <= 0xdbff && pos + 1 < str.length) {
            const delta = str.charCodeAt(pos + 1)
            if ((delta & 0xfc00) === 0xdc00) cp = ((code - 0xd800) << 10) + (delta - 0xdc00) + 0x10000
          }
          if (test(cp) === negate) return fail(state)
          const len = cp > 0xffff ? 2 : 1
          state.pos = pos + len
          return !used ? undefined : len === 1 ? str[pos] : str.slice(pos, pos + 2)
        }
      }
      case "Take": {
        const count = node.count
        if (kind === 1) {
          return (state: State<Uint8Array>) => {
            const start = state.pos
            if (state.end - start < count) return failAt(state, state.end)
            state.pos = start + count
            return used ? state.input.subarray(start, start + count) : undefined
          }
        }
        return (state) => {
          const str: string = state.input
          const start = state.pos
          const end = state.end
          let currentStart = start
          let got = 0
          while (got < count && currentStart < end) {
            const code = str.charCodeAt(currentStart)
            currentStart +=
              code >= 0xd800 &&
              code <= 0xdbff &&
              currentStart + 1 < str.length &&
              (str.charCodeAt(currentStart + 1) & 0xfc00) === 0xdc00
                ? 2
                : 1
            got++
          }
          if (got < count) return failAt(state, currentStart)
          state.pos = currentStart
          return used ? str.slice(start, currentStart) : undefined
        }
      }
      case "TakeWhile":
        return this.tokenTakeWhile(node, used)
      case "TakeUntil":
      case "TakeUntilAny": {
        const { max, min } = node
        const bounded = min > 0 || max !== Infinity
        const search: (s: State<Input>, from: number) => number = Predicate.isTagged(node, "TakeUntil")
          ? (state, from) => indexOf(state, node.literal, from)
          : (state, from) => indexOfAny(state, node.literals, from)
        return (state) => {
          const start = state.pos
          const idx = search(state, start)
          if (idx < 0) return failAt(state, state.end)
          if (bounded) {
            const count = countTokens(state, start, idx)
            if (count < min || count > max) return failAt(state, idx)
          }
          state.pos = idx
          return used ? state.slice(start, idx) : undefined
        }
      }
      case "Rest":
        return (state) => {
          const start = state.pos
          state.pos = state.end
          return used ? state.slice(start, state.end) : undefined
        }
    }
  }

  tokenLiteral(parserLike: ParserLike, node: NodeOf<"Literal">): Step {
    const lit = node.literal
    const literalKind = Predicate.isString(lit) ? 0 : lit instanceof Uint8Array ? 1 : 2
    if (this.kind === 0) {
      if (!Predicate.isString(lit)) return this.fallback(parserLike, node, "byte or array literal on string input")
      const str = lit
      const len = str.length
      if (node.caseless) {
        const lowered = Array.from({ length: len }, (_, index) => lowerAscii(str.charCodeAt(index)))
        return (state) => {
          const pos = state.pos
          if (state.end - pos < len) return fail(state)
          const input: string = state.input
          for (let index = 0; index < len; index++) {
            if (lowerAscii(input.charCodeAt(pos + index)) !== lowered[index]) return fail(state)
          }
          state.pos = pos + len
          return input.slice(pos, pos + len)
        }
      }
      return stringLiteral(str, str)
    }
    const bytes = Predicate.isString(lit) ? new TextEncoder().encode(lit) : lit instanceof Uint8Array ? lit : undefined
    if (bytes === undefined) return this.fallback(parserLike, node, "array literal on byte input")
    const len = bytes.length
    const sameKind = literalKind === 1 && !node.caseless
    const expect = node.caseless ? Array.from(bytes, lowerAscii) : Array.from(bytes)
    const caseless = node.caseless
    return (state) => {
      const pos = state.pos
      if (state.end - pos < len) return fail(state)
      const input: Uint8Array = state.input
      for (let index = 0; index < len; index++) {
        const inputEntry = input[pos + index] ?? outOfBounds(pos + index)
        if ((caseless ? lowerAscii(inputEntry) : inputEntry) !== (expect[index] ?? outOfBounds(index)))
          return fail(state)
      }
      state.pos = pos + len
      return sameKind ? lit : input.subarray(pos, pos + len)
    }
  }

  tokenTakeWhile(node: NodeOf<"TakeWhile">, used: boolean): Step {
    // SAFETY: called from `token` only, whose `kind` is not 2
    const kind = this.kind as 0 | 1
    const { max, min, negate } = node
    const set = tokenSet(node.set, kind)
    const accept = acceptTable(set, negate)
    if (kind === 1) {
      return (state) => {
        const bytes: Uint8Array = state.input
        const start = state.pos
        const limit = max === Infinity ? state.end : Math.min(state.end, start + max)
        let currentStart = start
        while (currentStart < limit && accept[bytes[currentStart] ?? outOfBounds(currentStart)] === 1) currentStart++
        if (currentStart - start < min) return failAt(state, currentStart)
        state.pos = currentStart
        return used ? bytes.subarray(start, currentStart) : undefined
      }
    }
    const stops = negate && min <= 1 && max === Infinity ? stopChars(set) : undefined
    if (stops !== undefined) return stopTakeTill(stops, min, used)
    const test = set.test
    return (state) => {
      const str: string = state.input
      const start = state.pos
      const end = state.end
      let currentStart = start
      let count = 0
      while (count < max && currentStart < end) {
        const code = str.charCodeAt(currentStart)
        if (code < TableSize) {
          if (accept[code] === 0) break
          currentStart++
        } else if (code < 0xd800 || code > 0xdbff) {
          if (test(code) === negate) break
          currentStart++
        } else {
          let cp = code
          if (currentStart + 1 < str.length) {
            const delta = str.charCodeAt(currentStart + 1)
            if ((delta & 0xfc00) === 0xdc00) cp = ((code - 0xd800) << 10) + (delta - 0xdc00) + 0x10000
          }
          if (test(cp) === negate) break
          currentStart += cp > 0xffff ? 2 : 1
        }
        count++
      }
      if (count < min) return failAt(state, currentStart)
      state.pos = currentStart
      return used ? str.slice(start, currentStart) : undefined
    }
  }

  // ---------------------------------------------------------------------------
  // Text parsers, specialized per encoding
  // ---------------------------------------------------------------------------

  text(parserLike: ParserLike, node: TokenNode, enc: Encoding<any>, used: boolean): Step {
    const { fast, unitAt, width: unitWidth } = unitReader(this.kind, enc)
    const decode = enc.decode
    const width = enc.width
    // UTF-8 decodes through the state's ASCII run (see `utf8Text`)
    const toText: (s: State<any>, start: number, end: number) => string =
      enc === utf8 ? utf8Text : (state, start, end) => enc.text(state.input, start, end)
    switch (node._tag) {
      case "Any":
        return (state) => {
          const pos = state.pos
          const end = state.end
          if (pos >= end) return fail(state)
          const unitAtValue = unitAt(state.input, pos, end)
          if (unitAtValue < fast) {
            state.pos = pos + unitWidth
            return used ? charOf(unitAtValue) : undefined
          }
          const cp = decode(state.input, pos, end)
          if (cp < 0) return fail(state)
          state.pos = pos + width(cp)
          return used ? charOf(cp) : undefined
        }
      case "Literal": {
        // SAFETY: a `Literal` with an encoding is a `Text` literal, which records the string it encodes
        const lit = node.literal as string
        if (node.caseless) {
          const folded = Array.from(lit, (character) => fold(firstCodePoint(character)))
          const count = folded.length
          return (state) => {
            const start = state.pos
            const end = state.end
            const input = state.input
            let pos = start
            for (let index = 0; index < count; index++) {
              if (pos >= end) return failAt(state, pos)
              const unitAtValue = unitAt(input, pos, end)
              let cp: number
              if (unitAtValue < fast) {
                cp = unitAtValue
                pos += unitWidth
              } else {
                cp = decode(input, pos, end)
                if (cp < 0) return failAt(state, pos)
                pos += width(cp)
              }
              if (fold(cp) !== folded[index]) return failAt(state, pos)
            }
            state.pos = pos
            return used ? toText(state, start, pos) : undefined
          }
        }
        const encoded = enc.encode(lit)
        if (Predicate.isString(encoded)) return stringLiteral(encoded, lit)
        const bytes: Uint8Array = encoded
        const len = bytes.length
        if (len === 1) {
          const b0 = bytes[0]
          return (state: State<Uint8Array>) => {
            const pos = state.pos
            if (pos < state.end && state.input[pos] === b0) {
              state.pos = pos + 1
              return lit
            }
            return fail(state)
          }
        }
        return (state) => {
          const pos = state.pos
          if (state.end - pos < len) return fail(state)
          const input: Uint8Array = state.input
          for (let index = 0; index < len; index++) if (input[pos + index] !== bytes[index]) return fail(state)
          state.pos = pos + len
          return lit
        }
      }
      case "OneOf": {
        const set = textSet(node.set)
        const negate = node.negate
        const accept = acceptTable(set, negate)
        const test = set.test
        return (state) => {
          const pos = state.pos
          const end = state.end
          if (pos >= end) return fail(state)
          const unitAtValue = unitAt(state.input, pos, end)
          if (unitAtValue < fast && unitAtValue < TableSize) {
            if (accept[unitAtValue] === 0) return fail(state)
            state.pos = pos + unitWidth
            return used ? charOf(unitAtValue) : undefined
          }
          const cp = unitAtValue < fast ? unitAtValue : decode(state.input, pos, end)
          if (cp < 0 || test(cp) === negate) return fail(state)
          state.pos = pos + (unitAtValue < fast ? unitWidth : width(cp))
          return used ? charOf(cp) : undefined
        }
      }
      case "Take": {
        const count = node.count
        return (state) => {
          const start = state.pos
          const end = state.end
          const input = state.input
          let pos = start
          for (let got = 0; got < count; got++) {
            if (pos >= end) return failAt(state, pos)
            const unitAtValue = unitAt(input, pos, end)
            if (unitAtValue < fast) pos += unitWidth
            else {
              const cp = decode(input, pos, end)
              if (cp < 0) return failAt(state, pos)
              pos += width(cp)
            }
          }
          state.pos = pos
          return used ? toText(state, start, pos) : undefined
        }
      }
      case "TakeWhile": {
        const { max, min, negate } = node
        const set = textSet(node.set)
        const accept = acceptTable(set, negate)
        const test = set.test
        const loop: TextLoop = { max, min, negate, accept, test, small: Math.min(fast, TableSize), fast, used }
        // One function per kind of unit read, from its own source: a loop
        // shared by every encoding sees several readers once a program
        // parses more than one, and stops inlining them
        if (unitWidth === 2) return takeWhileUtf16(loop, enc === utf16le ? 0 : 1, enc)
        return this.kind === 0 ? takeWhileString(loop, enc) : takeWhileBytes(loop, enc)
      }
      case "TakeUntil":
      case "TakeUntilAny":
      case "Rest":
        return this.fallback(parserLike, node, "Text parser without a compiled form")
    }
  }

  taken(node: NodeOf<"Taken">, used: boolean): Step {
    const step = this.compile(node.self, false)
    const enc = node.encoding
    if (enc === undefined) {
      if (!used) return step
      if (this.kind === 0) {
        return (state: State<string>) => {
          const start = state.pos
          return step(state) === Fail ? Fail : state.input.slice(start, state.pos)
        }
      }
      return (state) => {
        const start = state.pos
        return step(state) === Fail ? Fail : state.slice(start, state.pos)
      }
    }
    // `Text.taken` checks that the text is well formed, then decodes it
    const { fast, unitAt, width } = unitReader(this.kind, enc)
    // UTF-8 decodes through the state's ASCII run (see `utf8Text`)
    const toText: (s: State<any>, start: number, end: number) => string =
      enc === utf8 ? utf8Text : (state, start, end) => enc.text(state.input, start, end)
    return (state) => {
      const start = state.pos
      if (step(state) === Fail) return Fail
      const end = state.pos
      const input = state.input
      let currentStart = start
      while (currentStart < end && unitAt(input, currentStart, end) < fast) currentStart += width
      if (currentStart < end && validate(enc, state, currentStart, end) < 0) return fail(state)
      return used ? toText(state, start, end) : undefined
    }
  }

  /**
   * `Ascii.float` and `Text.float` (`map(floatText, toFloat)`): numbers in
   * decimal notation are matched and converted in one pass, without
   * slicing the input; the rest runs the compiled parser (see the JIT).
   */
  private float(node: NodeOf<"Map">): Step | undefined {
    if (!floatTexts.has(node.self) || this.kind === 2) return undefined
    if (!scansFloat(node.self, (enc) => this.native(enc))) return undefined
    const step = this.compile(node.self, true)
    const scan = this.kind === 0 ? scanFloatString : scanFloatBytes
    const resumable = this.resumable
    return (state) => {
      const scanResult = scan(state.input, state.pos, state.end)
      // Near the end of a partial input, the parser may have to report `Incomplete`
      if (scanResult === undefined || (resumable && state.partial && floatScan.read + Margin > state.end)) {
        const target = step(state)
        return target === Fail ? Fail : toFloat(target)
      }
      if (scanResult === Fail) return fail(state)
      state.pos = floatScan.end
      return scanResult
    }
  }

  escaped(node: NodeOf<"Escaped">): Step {
    const raw = node.raw
    const normal = this.compile(node.normal, !raw)
    const escape = this.compile(node.escape, !raw)
    const enc = node.encoding
    const ctrl = node.control
    const kind = this.kind
    // Matches the control character, advancing past it
    let control: (s: State<any>) => boolean
    if (enc === undefined || (ctrl < fastLimit(enc) && ctrl < TableSize)) {
      control =
        kind === 0
          ? (state: State<string>) => {
              if (state.pos < state.end && state.input.charCodeAt(state.pos) === ctrl) {
                state.pos++
                return true
              }
              return false
            }
          : (state: State<Uint8Array>) => {
              if (state.pos < state.end && state.input[state.pos] === ctrl) {
                state.pos++
                return true
              }
              return false
            }
    } else if (ctrl < unitReader(kind, enc).fast) {
      const { unitAt, width } = unitReader(kind, enc)
      control = (state) => {
        if (state.pos < state.end && unitAt(state.input, state.pos, state.end) === ctrl) {
          state.pos += width
          return true
        }
        return false
      }
    } else {
      control = (state) => {
        if (state.pos >= state.end) return false
        const cp = enc.decode(state.input, state.pos, state.end)
        if (cp !== ctrl) return false
        state.pos += enc.width(cp)
        return true
      }
    }
    const resumable = this.resumable
    const key = new Key()
    /** Fails as incomplete, keeping a checkpoint in a streaming parse. */
    const incomplete = (state: State<any>, start: number, checkpoint: EscapedCheckpoint): typeof Fail => {
      if (state.resume !== undefined) Resume.save(state, key, start, checkpoint)
      state.mode = INC
      return Fail
    }
    if (raw) {
      const slice: (s: State<any>, start: number) => Input =
        enc === undefined
          ? (state, start) => state.slice(start, state.pos)
          : (state, start) => textIn(enc, state, start, state.pos)
      return (state) => {
        const start = state.pos
        let resumed = false
        if (resumable && state.resume !== undefined) {
          // SAFETY: only this raw loop saves checkpoints under `key`: the position it stopped at, or a `Done` when it completes
          const cp = Resume.take(state, key, start) as Resume.Done | Extract<EscapedCheckpoint, number> | undefined
          if (cp instanceof Resume.Done) {
            state.pos = cp.pos
            return cp.value
          }
          if (cp !== undefined) {
            state.pos = cp
            resumed = true
          }
        }
        while (state.pos < state.end) {
          const before = state.pos
          if (normal(state) !== Fail) {
            if (state.pos === before) {
              state.mode = CUT
              return Fail
            }
            continue
          }
          if (state.mode === INC) return incomplete(state, start, before)
          if (state.mode !== BT) return Fail
          state.pos = before
          if (control(state)) {
            if (escape(state) === Fail) return state.mode === INC ? incomplete(state, start, before) : Fail
          } else {
            return resumed ? Resume.done(state, key, start, true, slice(state, start)) : slice(state, start)
          }
        }
        if (state.partial) {
          // The text ran out of input: `escaped`'s own failure, needing more
          state.incomplete(0)
          return incomplete(state, start, state.pos)
        }
        return resumed ? Resume.done(state, key, start, true, slice(state, start)) : slice(state, start)
      }
    }
    return (state) => {
      const start = state.pos
      let out = ""
      let resumed = false
      if (resumable && state.resume !== undefined) {
        // SAFETY: only this loop saves checkpoints under `key`: `{ out, pos }` when it runs out, a `Done` when it completes
        const cp = Resume.take(state, key, start) as Resume.Done | Exclude<EscapedCheckpoint, number> | undefined
        if (cp instanceof Resume.Done) {
          state.pos = cp.pos
          return cp.value
        }
        if (cp !== undefined) {
          out = cp.out
          state.pos = cp.pos
          resumed = true
        }
      }
      while (state.pos < state.end) {
        const before = state.pos
        const normalResult = normal(state)
        if (normalResult !== Fail) {
          if (state.pos !== before) {
            out += normalResult
            continue
          }
        } else {
          if (state.mode === INC) return incomplete(state, start, { out, pos: before })
          if (state.mode !== BT) return Fail
          state.pos = before
        }
        if (control(state)) {
          const escapeResult = escape(state)
          if (escapeResult === Fail) return state.mode === INC ? incomplete(state, start, { out, pos: before }) : Fail
          out += escapeResult
        } else {
          return resumed ? Resume.done(state, key, start, true, out) : out
        }
      }
      if (state.partial) {
        // The text ran out of input: `escaped`'s own failure, needing more
        state.incomplete(0)
        return incomplete(state, start, { out, pos: state.pos })
      }
      return resumed ? Resume.done(state, key, start, true, out) : out
    }
  }
}

/** How far past the cursor a token parser may read: its literals' length in UTF-8 at most, or `Margin`. */
const marginOf = (node: TokenNode): number => {
  if (Predicate.isTagged(node, "Literal") || Predicate.isTagged(node, "TakeUntil")) return node.literal.length * 4
  if (Predicate.isTagged(node, "TakeUntilAny")) return Math.max(0, ...node.literals.map((lit) => lit.length)) * 4
  return Margin
}

type TokenNode = NodeOf<"Any" | "Literal" | "OneOf" | "Take" | "TakeWhile" | "TakeUntil" | "TakeUntilAny" | "Rest">

/**
 * Where a compiled `escaped` that ran out of input resumes: the position
 * (`takeEscaped`, which slices the input), or the text unescaped so far and
 * the position after it.
 */
type EscapedCheckpoint = number | { readonly out: string; readonly pos: number }

const fail = (state: State<any>): typeof Fail => {
  state.mode = BT
  return Fail
}

/** Fails, leaving the cursor at `pos`: how far a token parser read (see `partialSafe`). */
/** The settings of a compiled `Text` `takeWhile` loop. */
interface TextLoop {
  readonly max: number
  readonly min: number
  readonly negate: boolean
  /** 1 where a code below `small` is accepted (see `acceptTable`). */
  readonly accept: Uint8Array
  readonly test: (code: number) => boolean
  readonly small: number
  /** Units below it are whole code points. */
  readonly fast: number
  readonly used: boolean
}

// `takeWhile` for each kind of unit read. The three loops differ only in
// how they read a unit; they are written out because a single loop calling
// a reader, or branching on one, measured slower (see `text`).

const takeWhileString = (loop: TextLoop, enc: Encoding<string>): Step => {
  const { accept, fast, max, min, negate, small, test, used } = loop
  const { decode, text, width } = enc
  return (state) => {
    const input: string = state.input
    const start = state.pos
    const end = state.end
    let currentStart = start
    let count = 0
    while (count < max && currentStart < end) {
      const code = input.charCodeAt(currentStart)
      if (code < small) {
        if (accept[code] === 0) break
        currentStart++
      } else if (code < fast) {
        if (test(code) === negate) break
        currentStart++
      } else {
        const cp = decode(input, currentStart, end)
        if (cp < 0 || test(cp) === negate) break
        currentStart += width(cp)
      }
      count++
    }
    if (count < min) return failAt(state, currentStart)
    state.pos = currentStart
    return used ? text(input, start, currentStart) : undefined
  }
}

const takeWhileBytes = (loop: TextLoop, enc: Encoding<Uint8Array>): Step => {
  const { accept, max, min, negate, small, test, used } = loop
  const { decode, text, width } = enc
  return (state) => {
    const input: Uint8Array = state.input
    const start = state.pos
    const end = state.end
    let currentStart = start
    let count = 0
    while (count < max && currentStart < end) {
      const inputEntry = input[currentStart] ?? outOfBounds(currentStart)
      // A byte below `fast` is below `small` too, as `small` is `fast` or the table size
      if (inputEntry < small) {
        if (accept[inputEntry] === 0) break
        currentStart++
      } else {
        const cp = decode(input, currentStart, end)
        if (cp < 0 || test(cp) === negate) break
        currentStart += width(cp)
      }
      count++
    }
    if (count < min) return failAt(state, currentStart)
    state.pos = currentStart
    return used ? text(input, start, currentStart) : undefined
  }
}

/** For UTF-16 bytes; `lo` is the offset of a unit's low byte (0 for little endian). */
const takeWhileUtf16 = (loop: TextLoop, lo: 0 | 1, enc: Encoding<Uint8Array>): Step => {
  const { accept, fast, max, min, negate, small, test, used } = loop
  const { decode, text, width } = enc
  const hi = 1 - lo
  return (state) => {
    const input: Uint8Array = state.input
    const start = state.pos
    const end = state.end
    let currentStart = start
    let count = 0
    while (count < max && currentStart < end) {
      // A unit cut off by `end` reads as 0xFFFF, so `decode` reports it
      const combined =
        currentStart + 1 < end
          ? (input[currentStart + lo] ?? outOfBounds(currentStart + lo)) |
            ((input[currentStart + hi] ?? outOfBounds(currentStart + hi)) << 8)
          : 0xffff
      if (combined < fast ? (combined < small ? accept[combined] === 0 : test(combined) === negate) : false) break
      if (combined < fast) currentStart += 2
      else {
        const cp = decode(input, currentStart, end)
        if (cp < 0 || test(cp) === negate) break
        currentStart += width(cp)
      }
      count++
    }
    if (count < min) return failAt(state, currentStart)
    state.pos = currentStart
    return used ? text(input, start, currentStart) : undefined
  }
}

/**
 * How a `Text` parser reads its encoding's code units: a unit below `fast`
 * is a whole code point, `width` input units long. UTF-16 bytes get a unit
 * reader, as in the JIT; a unit cut off by `end` reads as 0xFFFF, so it
 * takes the `decode` path, which reports it truncated.
 */
interface UnitReader {
  readonly width: 1 | 2
  readonly fast: number
  readonly unitAt: (input: any, i: number, end: number) => number
}

const unitReader = (kind: 0 | 1 | 2, enc: Encoding<any>): UnitReader => {
  if (kind === 1 && (enc === utf16le || enc === utf16be)) {
    return {
      width: 2,
      fast: 0xd800,
      unitAt:
        enc === utf16le
          ? (input: Uint8Array, index, end) =>
              index + 1 < end
                ? (input[index] ?? outOfBounds(index)) | ((input[index + 1] ?? outOfBounds(index + 1)) << 8)
                : 0xffff
          : (input: Uint8Array, index, end) =>
              index + 1 < end
                ? ((input[index] ?? outOfBounds(index)) << 8) | (input[index + 1] ?? outOfBounds(index + 1))
                : 0xffff
    }
  }
  // `end` is declared though unused: calls with more arguments than
  // parameters measured 1-2% slower on the JSON benchmark
  return {
    width: 1,
    fast: fastLimit(enc),
    unitAt:
      kind === 0
        ? (input: string, index, _end) => input.charCodeAt(index)
        : (input: Uint8Array, index, _end) => input[index] ?? outOfBounds(index)
  }
}

const failAt = (state: State<any>, pos: number): typeof Fail => {
  state.pos = pos
  state.mode = BT
  return Fail
}

/** A literal matched against a string input, returning `value`. */
const stringLiteral = (str: string, value: unknown): Step => {
  const len = str.length
  if (len === 0) return () => value
  if (len === 1) {
    const c0 = str.charCodeAt(0)
    return (state: State<string>) => {
      const pos = state.pos
      if (pos < state.end && state.input.charCodeAt(pos) === c0) {
        state.pos = pos + 1
        return value
      }
      return fail(state)
    }
  }
  return (state: State<string>) => {
    const pos = state.pos
    if (state.end - pos >= len && state.input.startsWith(str, pos)) {
      state.pos = pos + len
      return value
    }
    return fail(state)
  }
}

/**
 * `Token.takeTill` on a string, of one to three stop characters that are
 * whole code points (see `search.ts`): every other unit, surrogates
 * included, is accepted, so the run ends at the first stop character, or
 * at the state's end.
 */
const stopTakeTill = (stops: ReadonlyArray<number>, min: number, used: boolean): Step => {
  const head = stops.length === 1 ? SearchHead : 2 * SearchHead
  const c0 = stops[0] ?? outOfBounds(0)
  const c1 = stops.length > 1 ? (stops[1] ?? outOfBounds(1)) : -1
  const c2 = stops.length > 2 ? (stops[2] ?? outOfBounds(2)) : -1
  const one = String.fromCharCode(c0)
  const site = new StopCache(stops.map((stop) => String.fromCharCode(stop)))
  return (state: State<string>) => {
    const str = state.input
    const start = state.pos
    const end = state.end
    const sum = start + head < end ? start + head : end
    let currentStart = start
    let code = -1
    while (currentStart < sum && (code = str.charCodeAt(currentStart)) !== c0 && code !== c1 && code !== c2)
      currentStart++
    // A run that ends right after the head needs no search
    if (
      currentStart === sum &&
      currentStart < end &&
      (code = str.charCodeAt(currentStart)) !== c0 &&
      code !== c1 &&
      code !== c2
    ) {
      if (stops.length === 1) {
        const at = str.indexOf(one, currentStart)
        currentStart = at < 0 || at > end ? end : at
      } else currentStart = nextStop(site, state, currentStart)
    }
    if (currentStart - start < min) return failAt(state, currentStart)
    state.pos = currentStart
    return used ? str.slice(start, currentStart) : undefined
  }
}

/** A checkpoint of `entriesLoop`: the object so far, the entries parsed and where the next one starts. */
interface EntriesCheckpoint {
  readonly acc: EntriesAcc
  readonly count: number
  readonly pos: number
}

/** Takes the checkpoint `entriesLoop` saved at `at`, restoring the position of a completed one. */
const resumeEntries = (state: State<any>, key: Key, at: number): Resume.Done | EntriesCheckpoint | undefined => {
  // SAFETY: only `entriesLoop` saves checkpoints under its `key`: an `EntriesCheckpoint` when it runs out, a `Done` when it completes
  const cp = Resume.take(state, key, at) as Resume.Done | EntriesCheckpoint | undefined
  if (cp instanceof Resume.Done) state.pos = cp.pos
  else if (cp !== undefined) state.pos = cp.pos
  return cp
}

/** The object `entriesLoop` built, recorded as done when the loop resumed. */
const entriesDone = (state: State<any>, key: Key, at: number, resumed: boolean, acc: EntriesAcc): object =>
  resumed ? Resume.done(state, key, at, true, acc.result()) : acc.result()

/**
 * Where `entriesLoop` stops at an entry (or separator) that failed at
 * `start`: a checkpoint when the input ran out, `Fail` unless the failure
 * backtracks after `min` entries, otherwise the object.
 */
const stopEntries = (
  state: State<any>,
  site: Key,
  at: number,
  resumed: boolean,
  acc: EntriesAcc,
  count: number,
  start: number,
  min: number
): object | typeof Fail => {
  if (state.mode === INC && state.resume !== undefined) Resume.save(state, site, at, { acc, count, pos: start })
  if (state.mode !== BT || count < min) return Fail
  state.pos = start
  return entriesDone(state, site, at, resumed, acc)
}

/** The object of `Object.fromEntries`, built an entry at a time (see `internal/entries.ts`). */
class EntriesAcc {
  readonly o: Record<string, unknown> = {}
  deferred: Array<unknown> | undefined = undefined
  add(key: unknown, value: unknown): void {
    if (this.deferred === undefined && isPlainKey(key)) this.o[key] = value
    else this.deferred = addEntry(this.o, this.deferred, key, value)
  }
  result(): object {
    if (this.deferred !== undefined) flushEntries(this.o, this.deferred)
    return this.o
  }
}

export interface ClosureCompiler {
  readonly compile: (p: ParserLike, used: boolean) => Step
  readonly note: (p: ParserLike, node: Node, reason: string) => void
  readonly firsts: FirstSets
  readonly fallbacks: ReadonlyArray<Fallback>
}

export const createClosureCompiler = (kind: 0 | 1 | 2, resumable = false): ClosureCompiler => {
  const compiler = new Compiler(kind, resumable)
  return {
    compile: (parserLike, used) => compiler.compile(parserLike, used),
    note: (parserLike, node, reason) => compiler.note(parserLike, node, reason),
    firsts: compiler.firsts,
    fallbacks: compiler.fallbacks
  }
}

/** A compiled root parser, with the parts of it that run interpreted. */
export interface CompiledRoot {
  readonly step: Step
  readonly fallbacks: ReadonlyArray<Fallback>
}

/** Compiles a root parser for one input kind. */
const compileClosure = (root: ParserLike, kind: 0 | 1 | 2, resumable = false): CompiledRoot => {
  const compiler = new Compiler(kind, resumable)
  const step = compiler.compile(root, true)
  return { step, fallbacks: compiler.fallbacks }
}

/** The closure compiler as a backend. */
export const backend: Backend = {
  build: (parserLike, kind, resumable) =>
    Result.match(
      Result.try(() => compileClosure(parserLike, kind, resumable)),
      {
        onSuccess: ({ fallbacks, step }) => ({
          backend: "closure" as const,
          step,
          guarded: false,
          fallbacks,
          error: undefined
        }),
        onFailure: (error) => ({
          backend: "interpreted" as const,
          step: undefined,
          guarded: false,
          fallbacks: [],
          error
        })
      }
    )
}

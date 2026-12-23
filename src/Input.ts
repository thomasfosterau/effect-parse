/**
 * Input types and the mutable parse {@link State} cursor.
 *
 * Like winnow, effect-parse parsers advance a mutable cursor rather than
 * returning the remaining input. A {@link State} wraps the original input
 * together with the current offset, the streaming (partial) flag, the
 * services available to the parser, and the details of the most recent
 * failure.
 *
 * Most users never touch `State` directly. It is exposed for writing custom
 * low-level parsers with `Parser.make`, and for drivers that run a parser's
 * `step` many times over one input, reusing a state with {@link State.reset}.
 *
 * @since 0.1.0
 */
import * as Arr from "effect/Array"
import * as P from "effect/Predicate"
import * as Context from "effect/Context"
import type { Encoding } from "./Encoding.js"
import type { ContextFrame, ErrorKind } from "./ParseError.js"
import type { Checkpoints } from "./internal/resume.js"
import type { Frame } from "./internal/recursion.js"
import type { Builder as SyntaxBuilder } from "./internal/syntax.js"
import type { AsciiRun } from "./internal/text.js"

import { at as arrayAt } from "./internal/array.js"
/**
 * The kinds of input a parser can consume.
 *
 * - `string`: tokens are Unicode code points (returned as strings), offsets
 *   are UTF-16 code-unit indices.
 * - `Uint8Array`: tokens are bytes (numbers), slices are `subarray` views.
 * - `ReadonlyArray<T>`: tokens are elements, e.g. the output of a lexer.
 *
 * @since 0.1.0
 * @category models
 */
export type Input = string | Uint8Array | ReadonlyArray<unknown>

/**
 * Binary data that can be passed wherever a `Uint8Array` input is expected:
 * an `ArrayBuffer`, a `SharedArrayBuffer`, a `DataView` or any typed array.
 *
 * It is viewed, not copied, as a `Uint8Array` of its bytes. A typed array
 * with wider elements is viewed in the platform's byte order, which is
 * little endian on all common platforms, so a `Uint16Array` of UTF-16 code
 * units can be parsed with `Text.utf16le`.
 *
 * @since 0.1.0
 * @category models
 */
export type BinaryInput = ArrayBufferLike | ArrayBufferView

/**
 * What the runners accept for a parser over `I`: the input itself, or, for
 * byte parsers, any {@link BinaryInput}.
 *
 * @since 0.1.0
 * @category models
 */
export type Source<I> = I | ([I] extends [Uint8Array] ? BinaryInput : never)

/**
 * The overloads of {@link fromSource}.
 *
 * @since 0.5.0
 * @category constructors
 */
export interface FromSourceFn {
  (source: BinaryInput): Uint8Array
  <I extends Input>(source: Source<I>): I
}

/**
 * Converts a {@link Source} to the input parsers read: binary data becomes a
 * `Uint8Array` view of the same memory, everything else is returned as is.
 *
 * @example
 * ```ts
 * import { Input } from "@thomasfosterau/effect-parse"
 *
 * Input.fromSource(new Uint16Array([0x41]).buffer) // Uint8Array [0x41, 0x00]
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const fromSource: FromSourceFn = (source: Input | BinaryInput): any => {
  if (P.isString(source) || source instanceof Uint8Array || Array.isArray(source)) return source
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
  // An explicit length fixes the view's size even for a resizable buffer
  if (isArrayBufferLike(source)) return new Uint8Array(source, 0, source.byteLength)
  return source
}

const isArrayBufferLike = (u: Input | BinaryInput): u is ArrayBufferLike =>
  u instanceof ArrayBuffer || (globalThis.SharedArrayBuffer !== undefined && u instanceof SharedArrayBuffer)

/**
 * The type of a single token of an input.
 *
 * @since 0.1.0
 * @category models
 */
export type Token<I> = I extends string
  ? string
  : I extends Uint8Array
    ? number
    : I extends ReadonlyArray<infer T>
      ? T
      : never

/**
 * The type of a contiguous slice of an input.
 *
 * @since 0.1.0
 * @category models
 */
export type Slice<I> = I extends string
  ? string
  : I extends Uint8Array
    ? Uint8Array
    : I extends ReadonlyArray<infer T>
      ? ReadonlyArray<T>
      : never

/**
 * Sentinel returned by a parser step to signal failure. The failure details
 * are stored on the {@link State}.
 *
 * @since 0.1.0
 * @category failure
 */
export const Fail: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/Fail")

/**
 * @since 0.1.0
 * @category failure
 */
export type Fail = typeof Fail

/**
 * How a failure propagates (winnow's `ErrMode`, nom's `Err`).
 *
 * - `Backtrack`: recoverable; `alt`, `opt`, `repeat`, ... try something else.
 * - `Cut`: unrecoverable; alternatives are not attempted.
 * - `Incomplete`: a partial (streaming) input ran out; more data is needed.
 *
 * @since 0.1.0
 * @category failure
 */
export type ErrMode = "Backtrack" | "Cut" | "Incomplete"

/**
 * The details of a parse failure.
 *
 * @since 0.1.0
 * @category failure
 */
export class Failure {
  /** Offset into the input where the failure occurred. */
  readonly offset: number
  /** The kind of parser that failed. */
  readonly kind: ErrorKind
  /** Rendered descriptions of what was expected at `offset`. */
  readonly expected: ReadonlyArray<string>
  /**
   * The rest, which few failures have: a backtracking parser makes a failure
   * per attempt, so the common ones stay small.
   *
   * @internal
   */
  readonly details: FailureDetails
  constructor(
    offset: number,
    kind: ErrorKind,
    expected: ReadonlyArray<string>,
    context: ReadonlyArray<string>,
    hasCause: boolean,
    cause: unknown,
    message: string | undefined,
    needed: number,
    contextFrames: ReadonlyArray<ContextFrame> = noFrames
  ) {
    this.offset = offset
    this.kind = kind
    this.expected = expected
    this.details =
      context === empty && !hasCause && message === undefined && needed === 0
        ? noDetails
        : { context, contextFrames, hasCause, cause, message, needed }
  }
  /** Context labels added by `Parser.context`, innermost first. */
  get context(): ReadonlyArray<string> {
    return this.details.context
  }
  /**
   * The labels of {@link context} with the offset where each began. Pass
   * them on when building a failure from another one; without them the
   * labels have no known position.
   */
  get contextFrames(): ReadonlyArray<ContextFrame> {
    return this.details.contextFrames
  }
  /** Whether a user supplied cause is present. */
  get hasCause(): boolean {
    return this.details.hasCause
  }
  /** A user supplied (typed) cause. */
  get cause(): unknown {
    return this.details.cause
  }
  /** An optional free-form message. */
  get message(): string | undefined {
    return this.details.message
  }
  /** For `Incomplete` failures, how many more tokens are needed (0 if unknown). */
  get needed(): number {
    return this.details.needed
  }
}

interface FailureDetails {
  readonly context: ReadonlyArray<string>
  readonly contextFrames: ReadonlyArray<ContextFrame>
  readonly hasCause: boolean
  readonly cause: unknown
  readonly message: string | undefined
  readonly needed: number
}

const empty: ReadonlyArray<string> = []

const noFrames: ReadonlyArray<ContextFrame> = []

const noDetails: FailureDetails = {
  context: empty,
  contextFrames: noFrames,
  hasCause: false,
  cause: undefined,
  message: undefined,
  needed: 0
}

/** The failure a {@link State} starts with, before any step has failed. */
const initialFailure = /*#__PURE__*/ new Failure(0, "Fail", empty, empty, false, undefined, undefined, 0)

/** @internal */
export const emptyStrings = empty

/**
 * A tracing event emitted by `Parser.trace`.
 *
 * @since 0.1.0
 * @category tracing
 */
export type TraceEvent =
  | {
      readonly _tag: "Enter"
      readonly name: string
      readonly depth: number
      readonly offset: number
      readonly state: State
    }
  | {
      readonly _tag: "Exit"
      readonly name: string
      readonly depth: number
      readonly offset: number
      /** The outcome. */
      readonly result: "Ok" | ErrMode
      /** The offset reached. */
      readonly endOffset: number
      readonly state: State
    }

/**
 * The mutable parsing cursor.
 *
 * @since 0.1.0
 * @category models
 */
export class State<I extends Input = Input> {
  /** The full input being parsed. */
  readonly input: I
  /**
   * The current offset. Parsers advance it by assigning it; moving it back
   * (backtracking, or after a lookahead) goes through {@link rewind}.
   */
  pos: number
  /** The end offset (the input's length; in bits inside `Bits.bits`). */
  end: number
  /** 0 = string, 1 = Uint8Array, 2 = array. */
  readonly inputKind: 0 | 1 | 2
  /** Whether the input is partial (streaming): running out yields `Incomplete`. */
  partial: boolean
  /** Services available to `Parser.service`. */
  context: Context.Context<never>
  /** Mode of the latest failure. Only meaningful after a step returned {@link Fail}. */
  mode: ErrMode = "Backtrack"
  /**
   * The latest failure, kept unmerged: the failure is `failureHead` merged
   * (as `mergeFailures` does) with `failureTie1` and then `failureTie2`, all
   * at the same offset. `Parser.alt` records its tied branch failures here
   * with {@link failTies} instead of merging them, so that an enclosing `alt`
   * whose next branch succeeds never pays for the merge. Reading
   * {@link failure} performs the merge, once.
   *
   * @internal
   */
  failureHead: Failure
  /** @internal */
  failureTie1: Failure | undefined = undefined
  /** @internal */
  failureTie2: Failure | undefined = undefined
  /** Backs {@link deepest}. @internal */
  deepestFailure: Failure | undefined = undefined
  /**
   * Whether the furthest failure is the latest failure, still unmerged, so
   * that {@link deepest} is that failure once merged. Only set while
   * `failureTie1` is.
   *
   * @internal
   */
  deepestIsLatest = false
  /**
   * The offset of a recoverable failure that occurred without consuming
   * input (for example the last attempt of a `repeat`). Its
   * expectations are merged into new failures at the same offset, producing
   * messages like `expected digit or ")"`.
   */
  hintOffset = -1
  /** The expectations of the hint at {@link hintOffset}. */
  hintExpected: ReadonlyArray<string> = empty
  /**
   * The furthest recoverable failure seen so far, including failures that
   * were later swallowed by backtracking (for example a trailing separator
   * followed by an invalid element). It is reported instead of the final
   * failure when it lies further into the input. This is the classic PEG
   * "farthest failure" heuristic. `Parser.cut` keeps only the failures
   * recorded inside it when it commits, and `Parser.peek` and `Parser.not`
   * forget the failures of a lookahead that succeeded.
   */
  get deepest(): Failure | undefined {
    if (this.deepestIsLatest) this.settleFailure()
    return this.deepestFailure
  }
  set deepest(failure: Failure | undefined) {
    this.deepestIsLatest = false
    this.deepestFailure = failure
  }
  /**
   * Whether compiled code is running on this state. A compiled run that fails
   * is thrown away (the interpreter runs again to build the error) and one
   * that succeeds records no diagnostics, so interpreted steps called from it
   * (an opaque `Parser.make`, a leaf near the end of a partial input) record
   * a `Backtrack` or `Cut` failure's mode only, without building its
   * {@link Failure}. `Incomplete` failures are still built: a compiled
   * run's `Incomplete` is reported as it stands.
   *
   * @internal
   */
  compiledRun = false
  /** When defined, `Parser.resumeAfter`/`retryAfter` record failures here. */
  recovered: Array<Failure> | undefined = undefined
  /** When defined, `Parser.trace` reports events here. */
  tracer: ((event: TraceEvent) => void) | undefined = undefined
  /** Current tracing depth. */
  depth = 0
  /**
   * The text encoding of a byte input, recorded by `Text` parsers when they
   * fail so that errors can show the input as text.
   */
  encoding: Encoding<any> | undefined = undefined
  /**
   * The checkpoints of a resumable streaming parse (see
   * `ParserStream.parseAll`); `undefined` otherwise.
   *
   * @internal
   */
  resume: Checkpoints | undefined = undefined
  /**
   * The tree builder of a `Syntax` parse; `undefined` otherwise. A builder
   * rather than a subclass of `State`, so that every state has one shape.
   *
   * @internal
   */
  syntax: SyntaxBuilder | undefined = undefined
  /**
   * The left-recursive rules that are running, innermost first (see
   * `internal/recursion.ts`).
   *
   * @internal
   */
  frames: Frame | undefined = undefined
  /**
   * Where the stop characters of compiled `takeTill`s next occur in this
   * state's input, by search site; created on first use. It lives as long
   * as the state. `reset` keeps it for string input (a string never
   * changes, and the positions are absolute, so they hold wherever the next
   * run starts) and drops it for bytes and arrays, which a caller may
   * refill in place between runs.
   *
   * @internal
   */
  searches: Map<object, Array<number>> | undefined = undefined
  /**
   * A run of ASCII bytes of this state's UTF-8 input, decoded once, from
   * which `Text.utf8` slices the long strings it decodes (see
   * `internal/text.ts`); `reset` clears it with the other per-run fields.
   *
   * @internal
   */
  asciiRun: AsciiRun | undefined = undefined
  /**
   * A `DataView` of this state's byte input, for the `Binary` parsers;
   * created on first use. It lives as long as the state, whose input never
   * changes: one per read cost most of a number's time.
   *
   * @internal
   */
  view: DataView | undefined = undefined

  constructor(
    source: I | Source<I>,
    options?: {
      readonly partial?: boolean
      readonly context?: Context.Context<never>
      readonly offset?: number
    }
  ) {
    const input = fromSource<I>(source)
    this.input = input
    this.end = input.length
    this.pos = options?.offset ?? 0
    this.partial = options?.partial ?? false
    this.context = options?.context ?? Context.empty()
    this.inputKind = P.isString(input) ? 0 : input instanceof Uint8Array ? 1 : 2
    this.failureHead = initialFailure
  }

  /** Details of the latest failure. Only meaningful after a step returned {@link Fail}. */
  get failure(): Failure {
    if (this.failureTie1 !== undefined) this.settleFailure()
    return this.failureHead
  }
  set failure(failure: Failure) {
    if (this.deepestIsLatest) this.settleFailure()
    this.failureHead = failure
    this.failureTie1 = undefined
    this.failureTie2 = undefined
  }

  /** Merges the latest failure's ties into it (see {@link failureHead}). */
  private settleFailure(): void {
    let failure = this.failureHead
    const tie1 = this.failureTie1
    if (tie1 !== undefined) {
      failure = mergeTiedFailures(failure, tie1, mergeExpected(failure.expected, tie1.expected))
      const tie2 = this.failureTie2
      if (tie2 !== undefined) failure = mergeTiedFailures(failure, tie2, mergeExpected(failure.expected, tie2.expected))
      this.failureHead = failure
      this.failureTie1 = undefined
      this.failureTie2 = undefined
    }
    if (this.deepestIsLatest) {
      this.deepestFailure = failure
      this.deepestIsLatest = false
    }
  }

  /**
   * Prepares the state for another run over the same input, starting at
   * `offset`: afterwards it behaves exactly like
   * `new State(state.input, { ...options, offset })`, without allocating a
   * new state.
   *
   * Every per-run field is reset: the cursor and end, the latest failure,
   * hints and furthest failure, recorded recoveries, the tracer and tracing
   * depth, the recorded encoding and streaming checkpoints. For string
   * input, what the state has learnt about the string (where the stop
   * characters of `takeTill` and the literals of `takeUntilAny` occur) is
   * kept, as a string cannot change; for bytes and arrays it is dropped, so
   * a buffer refilled in place between runs is searched afresh. Like the
   * constructor, `partial` defaults to `false` and `context` to the empty
   * context, so pass them again on every reset.
   *
   * Use it to run many small parses over one buffer, for example one per
   * token, with `parser.step`. A state can be reused after any run,
   * including one that failed, returned `Incomplete` or threw.
   *
   * @example
   * ```ts
   * import { Ascii, Input } from "@thomasfosterau/effect-parse"
   *
   * const state = new Input.State("12 34")
   * Ascii.decUint.step(state) // 12
   * state.reset(3)
   * Ascii.decUint.step(state) // 34
   * ```
   *
   * @since 0.2.0
   */
  reset(
    offset: number = 0,
    options?: {
      readonly partial?: boolean
      readonly context?: Context.Context<never>
    }
  ): this {
    this.pos = offset
    this.end = this.input.length
    this.partial = options?.partial ?? false
    this.context = options?.context ?? Context.empty()
    this.mode = "Backtrack"
    this.failureHead = initialFailure
    this.failureTie1 = undefined
    this.failureTie2 = undefined
    this.hintOffset = -1
    this.hintExpected = empty
    this.deepestFailure = undefined
    this.deepestIsLatest = false
    this.compiledRun = false
    this.recovered = undefined
    this.tracer = undefined
    this.depth = 0
    this.encoding = undefined
    this.resume = undefined
    this.frames = undefined
    // For a string, `searches` is kept: it remembers where stop characters
    // and literals occur by absolute position, and a string never changes,
    // so it holds at any offset. A lexer that resets before each token
    // otherwise searched to the end of the buffer again for every token.
    // Bytes and arrays can be refilled in place between runs (a
    // `Uint8Array` source is viewed, not copied), so theirs is dropped.
    if (this.inputKind !== 0) this.searches = undefined
    this.asciiRun = undefined
    return this
  }

  /**
   * Moves the cursor back to `offset`, abandoning what was parsed after it:
   * how a parser backtracks, or returns to where a lookahead started. A step
   * that moves the cursor backwards must use this rather than assigning
   * {@link pos}, so that a `Syntax` parse drops the nodes the abandoned
   * attempt built. Moving forward is an assignment.
   *
   * @example
   * ```ts
   * import { Input, Parser } from "@thomasfosterau/effect-parse"
   *
   * // Like `Parser.opt`, for one parser
   * const optional = <A>(p: Parser.Parser<A>) =>
   *   Parser.make<A | undefined>((state) => {
   *     const start = state.pos
   *     const a = p.step(state)
   *     if (a !== Input.Fail) return a
   *     if (state.mode !== "Backtrack") return Input.Fail
   *     state.rewind(start)
   *     return undefined
   *   })
   * ```
   *
   * @since 0.4.0
   */
  rewind(offset: number): void {
    const syntax = this.syntax
    if (syntax !== undefined && offset < this.pos) syntax.rewound(this.pos, offset)
    this.pos = offset
  }

  /**
   * The number of input units (code units, bytes or elements) remaining.
   */
  remaining(): number {
    return this.end - this.pos
  }

  /**
   * Whether the cursor is at the end of the input.
   */
  atEnd(): boolean {
    return this.pos >= this.end
  }

  /**
   * Extracts the slice `[start, end)` of the input.
   */
  slice(start: number, end: number): Slice<I> {
    // SAFETY: `inputKind` 1 is a `Uint8Array`, whose `subarray` returns a
    // `Uint8Array` view (its `Slice`); 0 and 2 are a string and an array, whose
    // `slice` returns a string and an array of the same elements (their
    // `Slice`). `subarray` is only called for kind 1
    const input = this.input as {
      slice(start: number, end: number): Slice<I>
      subarray(start: number, end: number): Slice<I>
    } & I
    switch (this.inputKind) {
      case 0:
        return input.slice(start, end)
      case 1:
        return input.subarray(start, end)
      default:
        return input.slice(start, end)
    }
  }

  /**
   * Records a recoverable failure at the current offset and returns {@link Fail}.
   */
  backtrack(kind: ErrorKind, expected: ReadonlyArray<string> = empty, offset: number = this.pos): Fail {
    if (this.compiledRun) {
      this.mode = "Backtrack"
      return Fail
    }
    return this.failWith("Backtrack", this.makeFailure(offset, kind, expected))
  }

  /**
   * Records an unrecoverable failure at the current offset and returns {@link Fail}.
   */
  cut(kind: ErrorKind, expected: ReadonlyArray<string> = empty, offset: number = this.pos): Fail {
    if (this.compiledRun) {
      this.mode = "Cut"
      return Fail
    }
    return this.failWith("Cut", this.makeFailure(offset, kind, expected))
  }

  /**
   * Records an `Incomplete` failure (only meaningful for partial input) and
   * returns {@link Fail}.
   */
  incomplete(needed: number, expected: ReadonlyArray<string> = empty): Fail {
    return this.failWith(
      "Incomplete",
      new Failure(this.pos, "Incomplete", expected, empty, false, undefined, undefined, needed)
    )
  }

  /**
   * Fails because the input ended: `Incomplete` for partial input, otherwise
   * a `Backtrack` failure of the given kind.
   */
  eoi(kind: ErrorKind, expected: ReadonlyArray<string>, needed: number): Fail {
    return this.partial ? this.incomplete(needed, expected) : this.backtrack(kind, expected)
  }

  /**
   * Records a failure carrying a user supplied cause.
   */
  failCause(mode: ErrMode, kind: ErrorKind, cause: unknown, offset: number = this.pos): Fail {
    return this.failWith(mode, new Failure(offset, kind, empty, empty, true, cause, undefined, 0))
  }

  /**
   * Records a failure carrying a message.
   */
  failMessage(mode: ErrMode, kind: ErrorKind, message: string, offset: number = this.pos): Fail {
    return this.failWith(mode, new Failure(offset, kind, empty, empty, false, undefined, message, 0))
  }

  /**
   * Records the given failure and returns {@link Fail}.
   */
  failWith(mode: ErrMode, failure: Failure): Fail {
    this.mode = mode
    if (this.deepestIsLatest) {
      // The furthest failure is the latest one: it is replaced below, unmerged, if `failure` is as far
      if (mode === "Backtrack" && failure.offset >= this.failureHead.offset) this.deepestIsLatest = false
      else this.settleFailure()
    }
    this.failureHead = failure
    this.failureTie1 = undefined
    this.failureTie2 = undefined
    if (mode === "Backtrack" && (this.deepestFailure === undefined || failure.offset >= this.deepestFailure.offset)) {
      this.deepestFailure = failure
    }
    if (this.syntax !== undefined) this.syntax.reach(failure.offset)
    return Fail
  }

  /**
   * Records a recoverable failure made of tied failures, merged only when
   * read: `failWith("Backtrack", f)` where `f` merges `head` with `tie1`
   * and then `tie2` (all at the same offset), as `mergeFailures` would.
   *
   * @internal
   */
  failTies(head: Failure, tie1: Failure, tie2: Failure | undefined): Fail {
    this.mode = "Backtrack"
    if (this.deepestIsLatest && head.offset < this.failureHead.offset) this.settleFailure()
    this.failureHead = head
    this.failureTie1 = tie1
    this.failureTie2 = tie2
    this.deepestIsLatest = this.deepestFailure === undefined || head.offset >= this.deepestFailure.offset
    if (this.syntax !== undefined) this.syntax.reach(head.offset)
    return Fail
  }

  /**
   * Replaces the details of the current failure (for example to add context),
   * keeping the record of the furthest failure consistent.
   */
  replaceFailure(failure: Failure): void {
    if (this.deepest === this.failure) this.deepest = failure
    this.failure = failure
  }

  /**
   * The failure to report to the user: the current failure, or the furthest
   * failure if it lies beyond the current one and the current failure is a
   * plain syntax error (no user cause or message).
   */
  reportedFailure(): Failure {
    const f = this.failure
    const d = this.deepest
    if (
      d === undefined ||
      d === f ||
      d.offset <= f.offset ||
      this.mode === "Incomplete" ||
      f.hasCause ||
      f.message !== undefined
    ) {
      return f
    }
    const bare = Arr.isReadonlyArrayEmpty(d.context)
    const context = bare ? f.context : [...d.context, ...f.context.filter((l) => !d.context.includes(l))]
    const frames = bare
      ? f.contextFrames
      : [
          ...d.contextFrames,
          ...f.contextFrames.filter((c) => !d.contextFrames.some((e) => e.label === c.label && e.start === c.start))
        ]
    return new Failure(d.offset, d.kind, d.expected, context, d.hasCause, d.cause, d.message, d.needed, frames)
  }

  /**
   * Records that, at `offset`, any of `expected` could also have been
   * accepted. Used by parsers that stop without failing, such as `opt`,
   * `repeat` and `Ascii.digit1`.
   */
  setHint(offset: number, expected: ReadonlyArray<string>): void {
    if (this.syntax !== undefined) this.syntax.reach(offset)
    if (this.hintOffset === offset) {
      this.hintExpected = mergeExpected(this.hintExpected, expected)
    } else {
      this.hintOffset = offset
      this.hintExpected = expected
    }
  }

  /** @internal */
  makeFailure(offset: number, kind: ErrorKind, expected: ReadonlyArray<string>): Failure {
    if (this.hintOffset === offset && Arr.isReadonlyArrayNonEmpty(this.hintExpected)) {
      expected = mergeExpected(this.hintExpected, expected)
    }
    return new Failure(offset, kind, expected, empty, false, undefined, undefined, 0)
  }
}

/**
 * The last merges {@link mergeExpected} made, as `[a, b, merged]` triples. A
 * parse merges the same few pairs of expectation arrays over and over (a
 * whitespace skipper's hint with a repetition's, then with the failure of
 * the token after them), and expectation arrays are never mutated, so a
 * merge seen recently returns its earlier result, which in turn keeps the
 * next merge's input the same array.
 */
const merges: Array<ReadonlyArray<string>> = /*#__PURE__*/ new Array(12).fill(empty)
let mergeSlot = 0

/** @internal */
export const mergeExpected = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (Arr.isReadonlyArrayEmpty(a)) return b
  if (Arr.isReadonlyArrayEmpty(b)) return a
  for (let i = 0; i < 12; i += 3) if (merges[i] === a && merges[i + 1] === b) return arrayAt(merges, i + 2)
  const out = a.slice()
  for (const e of b) {
    if (!out.includes(e)) out.push(e)
  }
  merges[mergeSlot] = a
  merges[mergeSlot + 1] = b
  merges[mergeSlot + 2] = out
  mergeSlot = mergeSlot === 9 ? 0 : mergeSlot + 3
  return out
}

/**
 * Combines the failures of two alternatives: the furthest failure wins, and
 * failures at the same offset have their expectations merged.
 *
 * @internal
 */
export const mergeFailures = (a: Failure, b: Failure): Failure => {
  if (a.offset > b.offset) return a
  if (b.offset > a.offset) return b
  return mergeTiedFailures(a, b, mergeExpected(a.expected, b.expected))
}

/**
 * {@link mergeFailures} for two failures at the same offset, given their
 * merged expectations (`mergeExpected(a.expected, b.expected)`, possibly
 * memoised by the caller).
 *
 * @internal
 */
export const mergeTiedFailures = (a: Failure, b: Failure, expected: ReadonlyArray<string>): Failure => {
  if (expected === b.expected) return b
  const labelled = Arr.isReadonlyArrayNonEmpty(b.context) ? b : a
  return new Failure(
    b.offset,
    b.kind,
    expected,
    labelled.context,
    b.hasCause || a.hasCause,
    b.hasCause ? b.cause : a.cause,
    b.message ?? a.message,
    b.needed,
    labelled.contextFrames
  )
}

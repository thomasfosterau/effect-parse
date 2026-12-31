/**
 * The tree builder behind the `Syntax` module (see
 * `docs/ARCHITECTURE.md`, "Syntax trees").
 *
 * Trees are stored as *green* nodes, as in Roslyn and rust-analyzer: a green
 * node knows its kind, its width and its children's offsets relative to its
 * own start, but not where it is in the input or who its parent is. A subtree
 * that an edit doesn't touch can therefore be shared, unchanged, by the tree
 * before the edit and the tree after it. `Syntax.SyntaxNode` is the *red*
 * view: a green node, its absolute start and its parent, built lazily while
 * navigating.
 *
 * While parsing, completed nodes wait on a stack until the node around them
 * completes and adopts them. Nodes built by an attempt that is later
 * abandoned must not end up in the tree. Every combinator that abandons an
 * attempt moves the cursor back to (or before) where the attempt started,
 * with `State.rewind`, and every node has a positive width, so the nodes of
 * an abandoned attempt are exactly those that end after the position the
 * cursor moves back to: {@link SyntaxBuilder} drops them when told of the rewind. This also
 * covers lookahead (`peek`, `not`) and custom parsers written with
 * `Parser.make`, which rewind the same way.
 *
 * `pos` stays a plain field, not an accessor that would watch every move: a
 * `pos` accessor on this subclass made every parser's cursor accesses
 * polymorphic, slowing ordinary parses by about a fifth in any program that
 * also built a syntax tree, and the syntax parse itself about twofold.
 *
 * For incremental parsing, every node records how far its parse looked: the
 * furthest position the cursor reached and the furthest failure recorded
 * while it was being parsed (its *lookahead*). The cursor only moves forward
 * between rewinds, so the furthest position is where it was at a rewind, or
 * where it is now. A node from the previous tree
 * is reused at a position when it was built by the same `Syntax.node`, and
 * the input it looked at, plus a margin for the tokens that read a little
 * past where they stop, is unchanged. A parser that reads the column (see
 * the `Lexer` module) looks back as well, to the start of the line, so nodes
 * also record how far before their start their parse looked.
 */
import * as Array from "effect/Array"
import * as Predicate from "effect/Predicate"
import type { Encoding } from "../Encoding.js"
import type { ErrMode, Input } from "../Input.js"
import { Fail, Failure, State } from "../Input.js"
import type { Key } from "./key.js"
import { isSeeded } from "./recursion.js"

import { at as arrayAt, numberAt } from "./array.js"
/** What a failure inside an `ERROR` node was. Offsets are relative to the node. */
export interface ErrorInfo {
  readonly failure: Failure
  readonly mode: ErrMode
}

/** A position-independent syntax tree node. */
export class Green {
  constructor(
    readonly kind: string,
    readonly named: boolean,
    /** The `Syntax.node` that built it; `undefined` for roots and errors, which are never reused alone. */
    readonly key: Key | undefined,
    readonly width: number,
    /** How far its parse looked, relative to its start (at least `width`). */
    readonly lookahead: number,
    readonly children: ReadonlyArray<Green>,
    /** The children's starts, relative to this node's start. */
    readonly offsets: ReadonlyArray<number>,
    /** The children's field names, when any child has one. */
    readonly fields: ReadonlyArray<string | undefined> | undefined,
    readonly value: unknown,
    /** Set on `ERROR` nodes. */
    readonly error: ErrorInfo | undefined,
    /** Whether this node or a descendant is an `ERROR` node. */
    readonly hasError: boolean,
    /** What its parse left behind for error reporting, replayed when it is reused. */
    readonly diagnostics: Diagnostics | undefined,
    /** How far before its start its parse looked. */
    readonly lookbehind: number
  ) {}
}

/**
 * The error-reporting state a node's parse leaves behind (see
 * `State.deepest` and `State.setHint`). A reused node replays it, so that
 * a reparse reports the errors a fresh parse does.
 */
export interface Diagnostics {
  /** The furthest failure, at its offset in the parse that built the node... */
  readonly deepest: Failure | undefined
  /** ...which started the node at `base`. */
  readonly base: number
  /** Relative to the node's start. */
  readonly hintOffset: number
  readonly hintExpected: ReadonlyArray<string> | undefined
}

/** A completed node waiting for its parent, at an absolute position. */
class Child {
  constructor(
    readonly green: Green,
    readonly start: number,
    readonly end: number,
    public field: string | undefined
  ) {}
}

export const errorKind = "ERROR"

const rebase = (failure: Failure, start: number): Failure =>
  new Failure(
    failure.offset - start,
    failure.kind,
    failure.expected,
    failure.context,
    failure.hasCause,
    failure.cause,
    failure.message,
    failure.needed,
    failure.contextFrames.map((contextFrame) => ({ label: contextFrame.label, start: contextFrame.start - start }))
  )

/** Moves a failure stored relative to a node back to absolute offsets. */
export const absolute = (failure: Failure, start: number): Failure => rebase(failure, -start)

/** The children, and their offsets, of every leaf: one shared empty array. */
const none: ReadonlyArray<never> = []

/**
 * Builds a green node over `[start, end)` from the children waiting on the
 * stack, `entries` from index `from` on (which the caller then removes):
 * slicing them off first would allocate an array per node.
 */
const build = (
  kind: string,
  named: boolean,
  key: Key | undefined,
  start: number,
  end: number,
  lookahead: number,
  entries: ReadonlyArray<Child>,
  from: number,
  value: unknown,
  error: ErrorInfo | undefined,
  diagnostics?: Diagnostics,
  lookbehind: number = 0
): Green => {
  const difference = entries.length - from
  const width = end - start
  const looked = Math.max(lookahead, end) - start
  if (difference === 0)
    return new Green(
      kind,
      named,
      key,
      width,
      looked,
      none,
      none,
      undefined,
      value,
      error,
      error !== undefined,
      diagnostics,
      lookbehind
    )
  const children = new globalThis.Array<Green>(difference)
  const offsets = new globalThis.Array<number>(difference)
  let fields: Array<string | undefined> | undefined
  let hasError = error !== undefined
  for (let index = 0; index < difference; index++) {
    const child = arrayAt(entries, from + index)
    children[index] = child.green
    offsets[index] = child.start - start
    if (child.green.hasError) hasError = true
    if (child.field !== undefined) (fields ??= new globalThis.Array(difference).fill(undefined))[index] = child.field
  }
  return new Green(
    kind,
    named,
    key,
    width,
    looked,
    children,
    offsets,
    fields,
    value,
    error,
    hasError,
    diagnostics,
    lookbehind
  )
}

/**
 * A stretch of the new input copied unchanged from the previous one:
 * `[newStart, newStart + length)` is `[oldStart, oldStart + length)`.
 */
export interface Segment {
  readonly newStart: number
  readonly oldStart: number
  readonly length: number
}

/** What a reparse may reuse. */
export interface Previous {
  readonly root: Green
  readonly oldLength: number
  readonly newLength: number
  readonly segments: ReadonlyArray<Segment>
  readonly input: Input
  /** How far past its lookahead a parser may have read, besides a token at the lookahead. */
  readonly extra: number
  readonly encoding: Encoding<any> | undefined
}

/** The nodes a left-recursive rule's match built, and how far its parse looked. */
export interface Held {
  readonly nodes: ReadonlyArray<Child>
  readonly looked: number
}

/** The hooks that `Syntax` combinators and `Parser.resumeAfter`/`retryAfter` call. */
export interface Builder {
  node<A>(state: State<any>, step: (state: State<any>) => A, key: Key, kind: string, named: boolean): A
  field<A>(state: State<any>, step: (state: State<any>) => A, name: string): A
  /** After error recovery: `[start, pos)` was skipped after `failure`. */
  skipped(start: number, failure: Failure, mode: ErrMode): void
  /**
   * Called by token parsers that read input up to `end` (exclusive) beyond
   * where they leave the cursor or record a failure.
   */
  read(end: number): void
  /** Called by parsers that read input from `offset` (negative for the start of the input) before the cursor. */
  readBack(offset: number): void
  /** Called by parsers whose result depends on a parser around them that started at `offset`, not on the input alone. */
  dependsOn(offset: number): void
  /** A failure or hint was recorded at `offset`. */
  reach(offset: number): void
  /** The cursor moved back from `from` to `to` (see `State.rewind`). */
  rewound(from: number, to: number): void
  /** The nodes waiting so far, for {@link hold}. */
  mark(): number
  /** The nodes completed since `mark`, for {@link restore}. */
  hold(mark: number): Held
  /** Adds nodes that a rewind dropped back, with the cursor where they end. */
  restore(held: Held): void
}

/**
 * The tree builder of a `Syntax` parse, reached through `state.syntax`. It
 * is not a `State` subclass: one class of state keeps every parser's cursor
 * and failure accesses monomorphic, whether or not the program also builds
 * syntax trees. `State` calls {@link reach} and {@link rewound} itself.
 */
export class SyntaxBuilder implements Builder {
  /**
   * The furthest position the cursor reached before a rewind, or failure
   * recorded, since the innermost open node started; {@link looked} adds
   * where the cursor is now.
   */
  highWater: number
  /** The earliest offset read (see {@link readBack}) since the innermost open node started. */
  lowWater = Infinity
  /** The earliest offset depended on (see {@link dependsOn}) since the innermost open node started. */
  context = Infinity
  /** Completed nodes waiting for their parent, in input order. */
  readonly stack: Array<Child> = []
  /** How many nodes were reused from the previous tree. */
  reused = 0
  /** Where {@link find} found the last node it found. */
  lastParent: Green | undefined = undefined
  lastParentStart = 0
  /** Its index in that parent. */
  lastIndex = 0

  constructor(
    readonly state: State<any>,
    readonly previous: Previous | undefined
  ) {
    this.highWater = state.pos
    state.syntax = this
    // Error recovery is always on: like Tree-sitter, a syntax parse always produces a tree
    state.recovered = []
  }

  reach(offset: number): void {
    if (offset > this.highWater) this.highWater = offset
  }

  rewound(from: number, to: number): void {
    if (from > this.highWater) this.highWater = from
    // An attempt was abandoned (or a lookahead finished): drop its nodes
    const stack = this.stack
    while (Array.isArrayNonEmpty(stack) && Array.lastNonEmpty(stack).end > to) stack.pop()
  }

  mark(): number {
    return this.stack.length
  }

  hold(mark: number): Held {
    return { nodes: this.stack.slice(mark), looked: this.looked() }
  }

  restore(held: Held): void {
    this.reach(held.looked)
    // Copies, since the node's place in this attempt may give it a field
    for (const node of held.nodes) this.stack.push(new Child(node.green, node.start, node.end, node.field))
  }

  /** How far the parse looked: {@link highWater}, or the cursor if it is further. */
  private looked(): number {
    return this.state.pos > this.highWater ? this.state.pos : this.highWater
  }

  node<A>(state: State<any>, step: (state: State<any>) => A, key: Key, kind: string, named: boolean): A {
    const start = this.state.pos
    const stack = this.stack
    // Where a left-recursive rule is growing, the node depends on how far it has grown, not only on the input
    if (this.previous !== undefined && !isSeeded(state, start)) {
      const green = this.reusable(this.previous, key, start)
      if (green !== undefined) {
        this.reuse(green, start)
        // SAFETY: `reusable` returns only a node built under this `key`, by this parser's `step`, whose value it holds
        return green.value as A
      }
    }
    const mark = stack.length
    const outer = this.highWater
    const outerDeepest = this.state.deepest
    const hintOffset = this.state.hintOffset
    const hintExpected = this.state.hintExpected
    const outerLow = this.lowWater
    const outerContext = this.context
    this.highWater = start
    this.lowWater = Infinity
    this.context = Infinity
    // Collect the furthest failure of this node alone, then merge it as `failWith` would have
    this.state.deepest = undefined
    const stepResult = step(state)
    const looked = this.looked()
    this.highWater = Math.max(outer, looked)
    const low = this.lowWater
    const context = this.context
    this.lowWater = Math.min(outerLow, low)
    this.context = Math.min(outerContext, context)
    const deepest = this.state.deepest
    this.state.deepest = outerDeepest
    if (deepest !== undefined) this.deepen(deepest)
    if (stepResult === Fail) {
      if (stack.length > mark) stack.length = mark
      return stepResult
    }
    const end = this.state.pos
    // Like Tree-sitter's rules, nodes are never empty: an empty match adds nothing to the tree
    if (end === start) return stepResult
    const diagnostics = this.diagnose(start, deepest, hintOffset, hintExpected)
    // A node that depends on a parser around it is never reused alone
    const reusable = context < start ? undefined : key
    const lookbehind = Math.max(0, start - low)
    const green = build(
      kind,
      named,
      reusable,
      start,
      end,
      looked,
      stack,
      mark,
      stepResult,
      undefined,
      diagnostics,
      lookbehind
    )
    stack.length = mark
    stack.push(new Child(green, start, end, undefined))
    return stepResult
  }

  /** Adds a node of the previous tree at `start`, leaving everything as its parse would. */
  private reuse(green: Green, start: number): void {
    this.reused++
    const end = start + green.width
    this.state.pos = end
    this.reach(start + green.lookahead)
    if (green.lookbehind > 0) this.readBack(start - green.lookbehind)
    if (green.diagnostics !== undefined) this.replay(green.diagnostics, start)
    this.stack.push(new Child(green, start, end, undefined))
  }

  /** What a node that started at `start` leaves behind, given its furthest failure and the hint before it. */
  private diagnose(
    start: number,
    deepest: Failure | undefined,
    hintOffset: number,
    hintExpected: ReadonlyArray<string>
  ): Diagnostics | undefined {
    const hinted = this.state.hintOffset !== hintOffset || this.state.hintExpected !== hintExpected
    if (deepest === undefined && !hinted) return undefined
    return {
      deepest,
      base: start,
      hintOffset: this.state.hintOffset - start,
      hintExpected: hinted ? this.state.hintExpected : undefined
    }
  }

  /** Records what the parse of a node reused at `start` left behind. */
  private replay({ base, deepest, hintExpected, hintOffset }: Diagnostics, start: number): void {
    if (deepest !== undefined) {
      const moved = start - base
      const furthest = this.state.deepest
      // Moving a failure allocates, so only if it is kept
      if (furthest === undefined || deepest.offset + moved >= furthest.offset) {
        this.state.deepest = moved === 0 ? deepest : absolute(deepest, moved)
      }
    }
    if (hintExpected !== undefined) this.state.setHint(start + hintOffset, hintExpected)
  }

  read(end: number): void {
    // `highWater` is the last position looked at, `end` is exclusive
    if (end - 1 > this.highWater) this.highWater = end - 1
  }

  readBack(offset: number): void {
    if (offset < this.lowWater) this.lowWater = offset
  }

  dependsOn(offset: number): void {
    if (offset < this.context) this.context = offset
  }

  /** Records `failure` as the furthest failure if it is, as `failWith` does. */
  private deepen(failure: Failure): void {
    if (this.state.deepest === undefined || failure.offset >= this.state.deepest.offset) this.state.deepest = failure
  }

  field<A>(state: State<any>, step: (state: State<any>) => A, name: string): A {
    const stack = this.stack
    const mark = stack.length
    const stepResult = step(state)
    if (stepResult !== Fail) for (let index = mark; index < stack.length; index++) arrayAt(stack, index).field = name
    return stepResult
  }

  skipped(start: number, failure: Failure, mode: ErrMode): void {
    const stack = this.stack
    let length = stack.length
    while (length > 0 && arrayAt(stack, length - 1).start >= start && arrayAt(stack, length - 1).end > start) length--
    const end = this.state.pos
    const green = build(errorKind, true, undefined, start, end, this.looked(), stack, length, undefined, {
      failure: rebase(failure, start),
      mode
    })
    stack.length = length
    stack.push(new Child(green, start, end, undefined))
  }

  /**
   * Builds the root over the whole input from the nodes left on the stack.
   * When the parse failed, or stopped before the end, the rest of the input
   * becomes an `ERROR` node.
   */
  finish(kind: string, value: unknown, fatal: ErrorInfo | undefined, errorStart: number): Green {
    const entries = this.stack.splice(0)
    const end = this.state.end
    if (fatal !== undefined) {
      const last = Array.isArrayNonEmpty(entries) ? Array.lastNonEmpty(entries).end : 0
      const start = Math.max(Math.min(errorStart, end), last)
      const error = build(errorKind, true, undefined, start, end, end, none, 0, undefined, {
        failure: rebase(fatal.failure, start),
        mode: fatal.mode
      })
      entries.push(new Child(error, start, end, undefined))
    }
    return build(kind, true, undefined, 0, end, Math.max(end, this.looked()), entries, 0, value, undefined)
  }

  /**
   * The outermost node of the previous tree built by `key` that starts at
   * `offset`. Reused nodes are mostly siblings, found one after the other,
   * so the search starts from the parent of the last one found when
   * `offset` lies inside it: no ancestor of that parent can start there. It
   * tries the next few siblings first, which are nearly always the answer,
   * before a binary search that misses the cache in a long list.
   */
  private find(root: Green, offset: number, key: Key): Green | undefined {
    let node = root
    let start = 0
    let hint = -1
    const last = this.lastParent
    if (last !== undefined && offset > this.lastParentStart && offset < this.lastParentStart + last.width) {
      node = last
      start = this.lastParentStart
      hint = this.lastIndex
    }
    while (true) {
      const offsets = node.offsets
      // The last child starting at or before `offset`
      let lo = 0
      let hi = offsets.length - 1
      let found = -1
      if (hint >= 0 && start + numberAt(offsets, hint) <= offset) {
        lo = hint + 1
        found = hint
        for (const near = Math.min(hi, hint + 4); lo <= near; lo++) {
          if (start + numberAt(offsets, lo) > offset) {
            hi = lo - 1
            break
          }
          found = lo
        }
      }
      hint = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (start + numberAt(offsets, mid) <= offset) {
          found = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      if (found < 0) return undefined
      const child = arrayAt(node.children, found)
      const childStart = start + numberAt(offsets, found)
      if (offset >= childStart + child.width) return undefined
      if (childStart === offset && child.key === key) {
        this.lastParent = node
        this.lastParentStart = start
        this.lastIndex = found
        return child
      }
      node = child
      start = childStart
    }
  }

  /** The node of the previous tree built by `key` at `pos` (in the new input), if it can be reused. */
  private reusable(previous: Previous, key: Key, pos: number): Green | undefined {
    const segments = previous.segments
    // The segment containing `pos`
    let lo = 0
    let hi = segments.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const seg = arrayAt(segments, mid)
      if (pos < seg.newStart) hi = mid - 1
      else if (pos >= seg.newStart + seg.length) lo = mid + 1
      else {
        const old = seg.oldStart + (pos - seg.newStart)
        const green = this.find(previous.root, old, key)
        if (green === undefined) return undefined
        // So must what it looked at before its start; the start of both inputs counts as unchanged
        if (old - green.lookbehind < seg.oldStart && (seg.oldStart > 0 || seg.newStart > 0)) return undefined
        const segEnd = seg.oldStart + seg.length
        // The input it looked at must be unchanged; past the end of both inputs counts as unchanged
        if (old + green.lookahead + tokenWidth(previous.input, old + green.lookahead) + previous.extra <= segEnd) {
          return green
        }
        if (segEnd === previous.oldLength && seg.newStart + seg.length === previous.newLength) return green
        return undefined
      }
    }
    return undefined
  }
}

/**
 * How many units a token parser may read at `offset`, where a parse
 * stopped looking: one code point. Of a string, that is two units at a high
 * surrogate. Of bytes in an unknown encoding, up to four.
 */
const tokenWidth = (input: Input, offset: number): number => {
  if (Predicate.isString(input)) {
    const code = input.charCodeAt(offset)
    return code >= 0xd800 && code <= 0xdbff ? 2 : 1
  }
  return input instanceof Uint8Array ? 4 : 1
}

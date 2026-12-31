/**
 * Left recursion: how `Parser.rule` parses it, and how a loop through plain
 * `Parser.suspend`s is told apart from input that is nested too deeply.
 *
 * `grow` is bounded left recursion (Medeiros, Mascarenhas and Ierusalimschy,
 * "Left Recursion in Parsing Expression Grammars"). While a rule runs, a
 * {@link Frame} holds its best result so far at that offset, the *seed*: at
 * first none, so a re-entry at the same offset fails and the rule matches
 * through another alternative. The rule then runs again from its start with
 * that match as the seed, for as long as the match gets longer.
 *
 * Frames are a linked list on `State.frames`, innermost first, so abandoning
 * a run (a call-stack overflow) restores them with one assignment. A parser
 * never moves before where it started, so offsets only decrease outwards,
 * and the frames of an offset are the ones at the front.
 */
import type { State } from "../Input.js"
import { Fail, Failure, mergeFailures } from "../Input.js"
import type { Node, ParserLike } from "./node.js"
import type { Held } from "./syntax.js"

/** What a frame is for: a rule's node, or the parser a `suspend` stands for. */
type Owner = Node | ParserLike

/** A rule that is running, or, while {@link probe}ing, a `suspend`. */
export class Frame {
  /** Whether the rule was re-entered where it started: if not, there is nothing to grow. */
  used = false
  /** Where the seed ends, or -1 while there is none. */
  end = -1
  value: unknown = undefined
  /** The hint the seed left at its end. */
  hint: ReadonlyArray<string> | undefined = undefined
  /** The syntax nodes the seed built. */
  nodes: Held | undefined = undefined
  constructor(
    readonly owner: Owner,
    readonly name: string,
    readonly offset: number,
    /** A growing rule bounds every loop through it; a probed `suspend` does not. */
    readonly grows: boolean,
    readonly outer: Frame | undefined
  ) {}
}

/** Whether what a parser returns at `offset` depends on a seed, so that it must not be kept for another run. */
export const isSeeded = (state: State<any>, offset: number): boolean =>
  state.frames !== undefined && state.frames.offset === offset

/**
 * The failure of re-entering a rule that has no seed. Its offset is before
 * any other failure's, so the other alternatives' failures are the ones reported.
 */
const unseeded = /*#__PURE__*/ new Failure(-1, "LeftRecursion", [], [], false, undefined, undefined, 0)

/** Makes `state` as the parse of the seed left it. */
const restore = (state: State<any>, frame: Frame): void => {
  state.pos = frame.end
  if (frame.hint !== undefined) state.setHint(frame.end, frame.hint)
  if (frame.nodes !== undefined) state.syntax?.restore(frame.nodes)
}

/** Remembers what this pass expected at the seed's end, for the error of whatever comes next. */
const hintAtEnd = (state: State<any>, frame: Frame, furthest: Failure | undefined): void => {
  if (furthest !== undefined && furthest.offset === frame.end) state.setHint(frame.end, furthest.expected)
}

const reenter = (state: State<any>, frame: Frame): unknown => {
  frame.used = true
  if (frame.end < 0) {
    if (!state.compiledRun) return state.failWith("Backtrack", unseeded)
    state.mode = "Backtrack"
    return Fail
  }
  const furthest = state.deepest
  restore(state, frame)
  hintAtEnd(state, frame, furthest)
  return frame.value
}

/** The frame of `owner` if it is running from where the cursor is. */
const running = (state: State<any>, owner: Owner): Frame | undefined => {
  let frames = state.frames
  while (frames !== undefined && frames.offset === state.pos && frames.owner !== owner) frames = frames.outer
  return frames !== undefined && frames.offset === state.pos ? frames : undefined
}

/**
 * Fails a rule that did not match. When every alternative re-entered a rule
 * without a seed, there is no other failure to report, unless a rule around
 * this one is still to match here.
 */
const unmatched = (state: State<any>, { name, offset, outer }: Frame): Fail => {
  if (state.compiledRun || state.mode !== "Backtrack" || state.failure.offset >= 0) return Fail
  if (outer !== undefined && outer.offset === offset) return Fail
  const message = `rule "${name}" has no alternative that doesn't start with itself`
  return state.failMessage("Backtrack", "LeftRecursion", message, offset)
}

/** Makes the match `value`, which ends at the cursor, the seed; `mark` is the syntax nodes' mark at its start. */
const plant = (state: State<any>, frame: Frame, value: unknown, mark: number): void => {
  frame.value = value
  frame.end = state.pos
  frame.hint = state.hintOffset === state.pos ? state.hintExpected : undefined
  frame.nodes = state.syntax?.hold(mark)
}

/**
 * Runs the rule again over its seed. Unless the match is longer, or the
 * failure is not recoverable, the state is as the seed left it afterwards,
 * and the result is `Seed`.
 */
const again = (state: State<any>, frame: Frame, step: (state: State<any>) => unknown): unknown => {
  const recovered = state.recovered?.length ?? 0
  const deepest = state.deepest
  // This pass's furthest failure alone, merged with the earlier ones below
  state.deepest = undefined
  state.rewind(frame.offset)
  const stepResult = step(state)
  // SAFETY: undoes the narrowing to `undefined` from the assignment above, which misses that `step` may have
  // recorded a failure
  const furthest = state.deepest as Failure | undefined
  if (deepest !== undefined) state.deepest = furthest === undefined ? deepest : mergeFailures(deepest, furthest)
  if (stepResult === Fail ? state.mode !== "Backtrack" : state.pos > frame.end) return stepResult
  if (state.recovered !== undefined) state.recovered.length = recovered
  state.rewind(frame.offset)
  restore(state, frame)
  hintAtEnd(state, frame, furthest)
  return Seed
}

/** What {@link again} returns when the seed is the longest match. */
const Seed: unique symbol = /*#__PURE__*/ Symbol.for("effect-parse/Seed")

/**
 * The step of the left-recursive rule `owner`, whose body is `step`. The
 * interpreted and compiled steps of a rule share its `owner`, so either can
 * re-enter the other.
 */
export const grow =
  (owner: Node, name: string, step: (state: State<any>) => unknown) =>
  (state: State<any>): unknown => {
    const active = running(state, owner)
    if (active !== undefined) return reenter(state, active)
    const frame = new Frame(owner, name, state.pos, true, state.frames)
    const mark = state.syntax?.mark() ?? 0
    state.frames = frame
    let stepResult = step(state)
    while (stepResult !== Fail && stepResult !== Seed && frame.used) {
      plant(state, frame, stepResult, mark)
      stepResult = again(state, frame, step)
    }
    state.frames = frame.outer
    if (stepResult === Seed) return frame.value
    return stepResult === Fail && frame.end < 0 ? unmatched(state, frame) : stepResult
  }

/** The names of a loop, from a parser back to itself. */
type Loop = ReadonlyArray<string>

/** A run of {@link probe}, and the first loop it found. */
class Probe {
  loop: Loop | undefined = undefined
}

/** The probe that is running, if one is. */
let probing: Probe | undefined

/** Whether `suspend`s must run through {@link probeStep}. */
export const isProbing = (): boolean => probing !== undefined

/**
 * Runs `step`, whose earlier run overflowed the call stack, looking for a
 * `suspend` that re-enters itself without consuming input. Without a growing
 * rule in between, nothing has changed since it was entered, so it would do
 * so forever.
 */
export const probe = (step: (state: State<any>) => unknown, state: State<any>): Loop | undefined => {
  const outer = probing
  const found = new Probe()
  probing = found
  try {
    step(state)
  } finally {
    probing = outer
  }
  return found.loop
}

/** What a loop's failure says. */
export const loopMessage = (loop: Loop): string =>
  `"${loop[0]}" is left-recursive (${loop.join(" > ")}): define it with Parser.rule`

/** A `suspend`'s step while {@link probe}ing. */
export const probeStep = <A>(
  state: State<any>,
  owner: ParserLike,
  name: string,
  step: (state: State<any>) => A | Fail
): A | Fail => {
  const start = state.pos
  const outer = state.frames
  const names = [name]
  for (
    let currentOuter = outer;
    currentOuter !== undefined && currentOuter.offset === start && !currentOuter.grows;
    currentOuter = currentOuter.outer
  ) {
    names.push(currentOuter.name)
    if (currentOuter.owner === owner && probing !== undefined) probing.loop ??= names.reverse()
  }
  if (probing?.loop !== undefined) return state.failMessage("Cut", "LeftRecursion", loopMessage(probing.loop))
  state.frames = new Frame(owner, name, start, false, outer)
  const stepResult = step(state)
  state.frames = outer
  return stepResult
}

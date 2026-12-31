/**
 * Call-stack overflows.
 *
 * The interpreter and the compiled backends recurse once (or more) per
 * nesting level of a recursive grammar, so deeply nested input, such as
 * thousands of `{`, can exhaust the call stack. The runners catch the
 * engine's overflow error and report a `TooDeep` failure instead, keeping
 * their `Result` contract on untrusted input. A left-recursive `suspend`
 * overflows the same way whatever the input, and is reported as such.
 */
import * as Predicate from "effect/Predicate"
import type { Fail } from "../Input.js"
import { State } from "../Input.js"
import * as Leftmost from "./leftmost.js"
import type { ParserLike } from "./node.js"
import * as Recursion from "./recursion.js"

/** The message of a `TooDeep` failure. */
const tooDeepMessage = "input is nested too deeply: parsing exhausted the call stack"

/**
 * Whether `e` is the engine's call-stack overflow: a `RangeError` in V8
 * and JavaScriptCore, an `InternalError` ("too much recursion") in
 * SpiderMonkey.
 */
export const isStackOverflow = (entry: unknown): boolean =>
  (entry instanceof RangeError && /call stack/i.test(entry.message)) ||
  (Predicate.hasProperty(entry, "name") &&
    Predicate.hasProperty(entry, "message") &&
    entry.name === "InternalError" &&
    Predicate.isString(entry.message) &&
    /recursion/i.test(entry.message))

/**
 * Runs `step`, turning a call-stack overflow into an unrecoverable
 * `TooDeep` failure at the offset parsing had reached, or a `LeftRecursion`
 * one when `root`, the parser whose own step `step` is, looped there
 * without consuming input. Other exceptions propagate.
 */
export const run = <S extends State<any>, A>(step: (state: S) => A, state: S, root?: ParserLike): A | Fail => {
  const start = state.pos
  const frames = state.frames
  try {
    return step(state)
  } catch (error) {
    state.frames = frames
    if (!isStackOverflow(error)) throw error
    const loop = root === undefined ? undefined : findLoop(root, state, start)
    return loop === undefined ? tooDeep(state) : state.failMessage("Cut", "LeftRecursion", Recursion.loopMessage(loop))
  }
}

/** The loop `root` ran into from `start`, if that is what overflowed the stack: runs it again, on a state of its own. */
const findLoop = (root: ParserLike, state: State<any>, start: number): ReadonlyArray<string> | undefined => {
  if (!Leftmost.mayLoop(root)) return undefined
  const probed = new State<any>(state.input, { partial: state.partial, context: state.context, offset: start })
  probed.end = state.end
  if (state.recovered !== undefined) probed.recovered = []
  try {
    return Recursion.probe(root.step, probed)
  } catch (error) {
    if (!isStackOverflow(error)) throw error
    return undefined
  }
}

/**
 * Runs a compiled step with `state.compiledRun` set, so that the
 * interpreted steps it calls skip building the failures it throws away:
 * directly when the step guards against call-stack overflows itself
 * (the JIT's), else under {@link run}. The flag is restored however the
 * step ends, a throw included, since the state may be the caller's.
 */
export const runCompiled = <S extends State<any>, A>(step: (state: S) => A, guarded: boolean, state: S): A | Fail => {
  const outer = state.compiledRun
  const frames = state.frames
  state.compiledRun = true
  try {
    return guarded ? step(state) : run(step, state)
  } finally {
    state.compiledRun = outer
    state.frames = frames
  }
}

/**
 * Records the `TooDeep` failure of a call-stack overflow. The JIT's
 * generated entry catches overflows itself, with this, so that the runners
 * can call it without {@link run}.
 */
export const tooDeep = (state: State<any>): Fail => state.failMessage("Cut", "TooDeep", tooDeepMessage)

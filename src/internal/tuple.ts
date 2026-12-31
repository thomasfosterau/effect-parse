/**
 * Tuple steps: run steps in sequence and collect their outputs in an array.
 *
 * V8 pretenures by allocation site, and only array and object literals have
 * one: an array from `new Array(n)` starts young, so tuples that a parse keeps
 * (a `repeat(seq(...))`, a tree) are copied by a scavenge or two before they
 * are promoted. A literal's site learns that its arrays survive, and V8 then
 * allocates them straight into the old generation. So arities up to
 * {@link maxLiteral} build their tuple with a literal of that arity, each its
 * own site; longer tuples fall back to `new Array(n)`.
 */
import { Fail } from "../Input.js"
import type { State } from "../Input.js"

import { at as arrayAt } from "./array.js"
type Step = (state: State<any>) => unknown

const missingStep = (): never => {
  throw new RangeError("Missing tuple step")
}

/** The longest tuple built with a literal. */
const maxLiteral = 8

/** A step that runs `steps` in order and returns their outputs as an array, or {@link Fail}. */
export const tupleStep = (steps: ReadonlyArray<Step>): ((state: State<any>) => Array<unknown> | Fail) => {
  const count = steps.length
  if (count <= maxLiteral) return arrayAt(literals, count)(steps)
  return (state) => {
    const out = new Array<unknown>(count)
    for (let index = 0; index < count; index++) {
      const arrayAtResult = arrayAt(steps, index)(state)
      if (arrayAtResult === Fail) return Fail
      out[index] = arrayAtResult
    }
    return out
  }
}

const literals: ReadonlyArray<(steps: ReadonlyArray<Step>) => (state: State<any>) => Array<unknown> | Fail> = [
  () => () => [],
  ([s0 = missingStep()]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      return [a0]
    },
  ([s0 = missingStep(), s1 = missingStep()]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      return [a0, a1]
    },
  ([s0 = missingStep(), s1 = missingStep(), s2 = missingStep()]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      return [a0, a1, a2]
    },
  ([s0 = missingStep(), s1 = missingStep(), s2 = missingStep(), s3 = missingStep()]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      const a3 = s3(state)
      if (a3 === Fail) return Fail
      return [a0, a1, a2, a3]
    },
  ([s0 = missingStep(), s1 = missingStep(), s2 = missingStep(), s3 = missingStep(), s4 = missingStep()]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      const a3 = s3(state)
      if (a3 === Fail) return Fail
      const a4 = s4(state)
      if (a4 === Fail) return Fail
      return [a0, a1, a2, a3, a4]
    },
  ([
    s0 = missingStep(),
    s1 = missingStep(),
    s2 = missingStep(),
    s3 = missingStep(),
    s4 = missingStep(),
    s5 = missingStep()
  ]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      const a3 = s3(state)
      if (a3 === Fail) return Fail
      const a4 = s4(state)
      if (a4 === Fail) return Fail
      const a5 = s5(state)
      if (a5 === Fail) return Fail
      return [a0, a1, a2, a3, a4, a5]
    },
  ([
    s0 = missingStep(),
    s1 = missingStep(),
    s2 = missingStep(),
    s3 = missingStep(),
    s4 = missingStep(),
    s5 = missingStep(),
    s6 = missingStep()
  ]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      const a3 = s3(state)
      if (a3 === Fail) return Fail
      const a4 = s4(state)
      if (a4 === Fail) return Fail
      const a5 = s5(state)
      if (a5 === Fail) return Fail
      const a6 = s6(state)
      if (a6 === Fail) return Fail
      return [a0, a1, a2, a3, a4, a5, a6]
    },
  ([
    s0 = missingStep(),
    s1 = missingStep(),
    s2 = missingStep(),
    s3 = missingStep(),
    s4 = missingStep(),
    s5 = missingStep(),
    s6 = missingStep(),
    s7 = missingStep()
  ]) =>
    (state) => {
      const a0 = s0(state)
      if (a0 === Fail) return Fail
      const a1 = s1(state)
      if (a1 === Fail) return Fail
      const a2 = s2(state)
      if (a2 === Fail) return Fail
      const a3 = s3(state)
      if (a3 === Fail) return Fail
      const a4 = s4(state)
      if (a4 === Fail) return Fail
      const a5 = s5(state)
      if (a5 === Fail) return Fail
      const a6 = s6(state)
      if (a6 === Fail) return Fail
      const a7 = s7(state)
      if (a7 === Fail) return Fail
      return [a0, a1, a2, a3, a4, a5, a6, a7]
    }
]

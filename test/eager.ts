/**
 * Reference implementations of combinators that merge tied failures lazily:
 * the eager algorithms they replaced, merging every failure as it
 * happens. A lazy combinator must report exactly what its eager reference
 * does: the same failure, furthest failure and hint.
 */
import * as P from "effect/Predicate"
import type { Expression } from "../src/index.js"
import { Input, Parser } from "../src/index.js"

import { at as arrayAt } from "../src/internal/array.js"
type Any = Parser.Parser<unknown, unknown>

/** `Parser.permutation`, merging failures eagerly. */
export const eagerPermutation = (...ps: ReadonlyArray<Any>): Any =>
  Parser.make((state) => {
    const out: Array<unknown> = ps.map(() => undefined)
    const done = ps.map(() => false)
    const round = (remaining: number): Array<unknown> | Input.Fail => {
      if (remaining === 0) return out
      const attempt = (i: number, failure: Input.Failure | undefined): Array<unknown> | Input.Fail => {
        if (i === ps.length) return state.failWith("Backtrack", failure ?? state.failure)
        if (done[i]) return attempt(i + 1, failure)
        const start = state.pos
        const a = arrayAt(ps, i).step(state)
        if (a !== Input.Fail) {
          out[i] = a
          done[i] = true
          return round(remaining - 1)
        }
        if (state.mode !== "Backtrack") return Input.Fail
        const merged = failure === undefined ? state.failure : Input.mergeFailures(failure, state.failure)
        state.rewind(start)
        return attempt(i + 1, merged)
      }
      return attempt(0, undefined)
    }
    return round(ps.length)
  })

/** `Expression.make` merging failures eagerly, its loops written as recursion. */
export const eagerExpression = <A>(options: {
  readonly operand: Parser.Parser<A, unknown>
  readonly operators: ReadonlyArray<Expression.Operator<A, unknown>>
}): Parser.Parser<A, unknown> => {
  type Op = Expression.Operator<A, unknown>
  const operand = options.operand.step
  const prefixes = options.operators.filter((o): o is Expression.Prefix<A, unknown> => P.isTagged(o, "Prefix"))
  const postfixes = options.operators.filter((o): o is Expression.Postfix<A, unknown> => P.isTagged(o, "Postfix"))
  const infixes = options.operators.filter((o): o is Expression.Infix<A, unknown> => P.isTagged(o, "Infix"))

  // Shared by every nested call, as in the original
  let matched: unknown
  let failure: Input.Failure | undefined
  const tryOps = (state: Input.State<string>, ops: ReadonlyArray<Op>, mustConsume: boolean): number => {
    const start = state.pos
    const go = (i: number): number => {
      if (i === ops.length) return -1
      const out = arrayAt(ops, i).parser.step(state)
      if (out !== Input.Fail) {
        if (mustConsume && state.pos === start) {
          state.failMessage("Cut", "Assert", "prefix and postfix operators must always consume")
          return -2
        }
        matched = out
        return i
      }
      if (state.mode !== "Backtrack") return -2
      failure = failure === undefined ? state.failure : Input.mergeFailures(failure, state.failure)
      state.rewind(start)
      return go(i + 1)
    }
    return go(0)
  }

  const expr = (state: Input.State<string>, minPower: number): A | Input.Fail => {
    failure = undefined
    const p = tryOps(state, prefixes, true)
    if (p === -2) return Input.Fail
    let first: A
    if (p >= 0) {
      const op = arrayAt(prefixes, p)
      const opOut = matched
      const operandValue = expr(state, op.precedence * 2)
      if (operandValue === Input.Fail) return Input.Fail
      first = op.fold(opOut, operandValue)
    } else {
      const prefixFailure = failure
      const value = operand(state)
      if (value === Input.Fail) {
        if (prefixFailure !== undefined && state.mode === "Backtrack") {
          state.failWith("Backtrack", Input.mergeFailures(prefixFailure, state.failure))
        }
        return Input.Fail
      }
      first = value
    }

    // Stops before an operator that binds looser than `minPower`
    const stop = (lhs: A, start: number): A => {
      state.rewind(start)
      return lhs
    }
    const hint = (postfixFailure: Input.Failure | undefined): void => {
      const f =
        postfixFailure === undefined
          ? failure
          : failure === undefined
            ? postfixFailure
            : Input.mergeFailures(postfixFailure, failure)
      if (f !== undefined && f.offset === state.pos) state.setHint(f.offset, f.expected)
    }
    const infix = (lhs: A, start: number): A | Input.Fail => {
      const postfixFailure = failure
      const i = tryOps(state, infixes, false)
      if (i === -2) return Input.Fail
      if (i < 0) {
        hint(postfixFailure)
        return lhs
      }
      const op = arrayAt(infixes, i)
      const leftPower = op.precedence * 2
      if (leftPower < minPower) return stop(lhs, start)
      const opOut = matched
      const rhs = expr(state, op.associativity === "left" ? leftPower + 1 : leftPower)
      if (rhs === Input.Fail) return Input.Fail
      return loop(op.fold(lhs, opOut, rhs))
    }
    const loop = (lhs: A): A | Input.Fail => {
      const start = state.pos
      failure = undefined
      const q = tryOps(state, postfixes, true)
      if (q === -2) return Input.Fail
      if (q < 0) return infix(lhs, start)
      const op = arrayAt(postfixes, q)
      return op.precedence * 2 < minPower ? stop(lhs, start) : loop(op.fold(lhs, matched))
    }
    return loop(first)
  }

  return Parser.make((state) => expr(state, 0))
}

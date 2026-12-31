import * as Formatter from "effect/Formatter"
import * as Option from "effect/Option"
import * as Result from "effect/Result"

import { assert, expect } from "@effect/vitest"
import type { Input, Parser, ParseError } from "../src/index.js"
import { Parser as P } from "../src/index.js"

/** Asserts that `parser` consumes all of `input` and produces `expected`. */
export const expectSuccess = <A, E, I extends Input.Input>(
  parser: Parser.Parser<A, E, never, I>,
  input: NoInfer<I>,
  expected: A
): void => {
  const result = P.parse(parser, input)
  if (Result.isFailure(result)) {
    return assert.fail(`expected success, got:\n${result.failure.message}`)
  }
  expect(result.success).toEqual(expected)
}

/** Asserts that parsing fails, returning the error. */
export const expectFailure = <A, E, I extends Input.Input>(
  parser: Parser.Parser<A, E, never, I>,
  input: NoInfer<I>
): ParseError.ParseError<E> => {
  const result = P.parse(parser, input)
  if (Result.isSuccess(result)) {
    return assert.fail(`expected failure, got: ${Formatter.format(result.success)}`)
  }
  return result.failure
}

/** `value`, failing the test when it is `undefined`. */
export const defined = <A>(value: A | undefined): A => {
  if (value === undefined) return assert.fail("expected a value, got undefined")
  return value
}

/** The value of `result`, failing the test when it is a failure. */
export const succeeded = <A, E>(result: Result.Result<A, E>): A =>
  Result.match(result, {
    onFailure: (entry) => assert.fail(`expected success, got: ${String(entry)}`),
    onSuccess: (value) => value
  })

/** The value of `option`, failing the test when it is `None`. */
export const some = <A>(option: Option.Option<A>): A =>
  Option.match(option, { onNone: () => assert.fail("expected Some, got None"), onSome: (value) => value })

/** nom-style: returns `[remaining, output]`. */
export const peek = <A, E, I extends Input.Input>(parser: Parser.Parser<A, E, never, I>, input: NoInfer<I>) =>
  Result.mapError(P.parsePeek(parser, input), (error) => error.message)

const notA = /[^a]/g

/**
 * A fast path (see `Parser.withFastPath`) for `terminated(takeWhile("a", { min: 1 }), literal("b"))`:
 * a run of "a"s followed by a "b". It defers an empty run, a run not followed by "b", and a run that
 * reaches the end (where a partial input may continue it).
 */
export const runOfAs = (state: Input.State<string>): string | typeof P.Defer => {
  notA.lastIndex = state.pos
  const difference = notA.test(state.input) ? notA.lastIndex - 1 : state.input.length
  if (difference === state.pos || difference >= state.end || state.input.charCodeAt(difference) !== 98) return P.Defer
  const value = state.input.slice(state.pos, difference)
  state.pos = difference + 1
  return value
}

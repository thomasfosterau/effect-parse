/**
 * Operator-precedence expression parsing with a Pratt parser (from
 * `nom-language`'s `precedence`, and winnow's expression parser).
 *
 * Describe the operand parser and a table of prefix, postfix and infix
 * operators with their precedence (higher binds tighter) and associativity.
 * Each operator carries a function that folds its operands into a result.
 *
 * @example
 * ```ts
 * import { Ascii, Expression, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const op = (s: string) => Parser.delimited(Ascii.space0, Token.literal(s), Ascii.space0)
 *
 * const arithmetic: Parser.Parser<number, string> = Expression.make({
 *   operand: Parser.alt(
 *     Ascii.decInt,
 *     Parser.delimited(op("("), Parser.suspend(() => arithmetic), op(")"))
 *   ),
 *   operators: [
 *     Expression.prefix(op("-"), 4, (_, x) => -x),
 *     Expression.postfix(op("!"), 5, (x) => factorial(x)),
 *     Expression.infixRight(op("^"), 3, (l, _, r) => l ** r),
 *     Expression.infixLeft(op("*"), 2, (l, _, r) => l * r),
 *     Expression.infixLeft(op("/"), 2, (l, _, r) => l / r),
 *     Expression.infixLeft(op("+"), 1, (l, _, r) => l + r),
 *     Expression.infixLeft(op("-"), 1, (l, _, r) => l - r)
 *   ]
 * })
 *
 * declare const factorial: (n: number) => number
 * Parser.parse(arithmetic, "1 + 2 * 3 ^ 2") // Result.succeed(19)
 * ```
 *
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import type { Input, State } from "./Input.js"
import { Fail } from "./Input.js"
import type { Parser } from "./Parser.js"
import { described } from "./Parser.js"

/** A parser's step, interpreted or compiled. */
type Step = (state: State<any>) => unknown
import { TiedFailures } from "./internal/ties.js"

import { at as arrayAt } from "./internal/array.js"
/**
 * An operator in an expression grammar.
 *
 * @since 0.1.0
 * @category models
 */
export type Operator<A, E = never, R = never, I extends Input = string> =
  | Prefix<A, E, R, I>
  | Postfix<A, E, R, I>
  | Infix<A, E, R, I>

interface OperatorBase<E, R, I extends Input> {
  readonly parser: Parser<unknown, E, R, I>
  readonly precedence: number
}

/**
 * @since 0.1.0
 * @category models
 */
export interface Prefix<A, E = never, R = never, I extends Input = string> extends OperatorBase<E, R, I> {
  readonly _tag: "Prefix"
  readonly fold: (op: any, operand: A) => A
}

/**
 * @since 0.1.0
 * @category models
 */
export interface Postfix<A, E = never, R = never, I extends Input = string> extends OperatorBase<E, R, I> {
  readonly _tag: "Postfix"
  readonly fold: (operand: A, op: any) => A
}

/**
 * @since 0.1.0
 * @category models
 */
export interface Infix<A, E = never, R = never, I extends Input = string> extends OperatorBase<E, R, I> {
  readonly _tag: "Infix"
  readonly associativity: "left" | "right"
  readonly fold: (left: A, op: any, right: A) => A
}

/**
 * A prefix operator, e.g. unary minus.
 *
 * @since 0.1.0
 * @category operators
 */
export const prefix = <O, E, R, I extends Input, A>(
  parser: Parser<O, E, R, I>,
  precedence: number,
  fold: (op: O, operand: A) => A
): Prefix<A, E, R, I> => ({ _tag: "Prefix", parser, precedence, fold })

/**
 * A postfix operator, e.g. factorial or a function call suffix.
 *
 * @since 0.1.0
 * @category operators
 */
export const postfix = <O, E, R, I extends Input, A>(
  parser: Parser<O, E, R, I>,
  precedence: number,
  fold: (operand: A, op: O) => A
): Postfix<A, E, R, I> => ({ _tag: "Postfix", parser, precedence, fold })

/**
 * A left-associative infix operator: `a - b - c` is `(a - b) - c`.
 *
 * @since 0.1.0
 * @category operators
 */
export const infixLeft = <O, E, R, I extends Input, A>(
  parser: Parser<O, E, R, I>,
  precedence: number,
  fold: (left: A, op: O, right: A) => A
): Infix<A, E, R, I> => ({ _tag: "Infix", associativity: "left", parser, precedence, fold })

/**
 * A right-associative infix operator: `a ^ b ^ c` is `a ^ (b ^ c)`.
 *
 * @since 0.1.0
 * @category operators
 */
export const infixRight = <O, E, R, I extends Input, A>(
  parser: Parser<O, E, R, I>,
  precedence: number,
  fold: (left: A, op: O, right: A) => A
): Infix<A, E, R, I> => ({ _tag: "Infix", associativity: "right", parser, precedence, fold })

type OpError<Op> = Op extends OperatorBase<infer E, infer _R, infer _I> ? E : never
type OpServices<Op> = Op extends OperatorBase<infer _E, infer R, infer _I> ? R : never
type OpInput<Op> = [Op] extends [never] ? Input : [Op] extends [OperatorBase<infer _E, infer _R, infer I>] ? I : never

/**
 * Builds an expression parser from an operand parser and an operator table.
 *
 * Precedences are compared numerically: higher binds tighter. A prefix
 * operator applies to everything that binds tighter than it, so with `-`
 * at precedence 4 and `^` at 3, `-2 ^ 2` parses as `(-2) ^ 2`.
 *
 * When several operators of the same kind match, the first one in the
 * table wins, so list longer operators (`<=`) before their prefixes (`<`).
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = <A, E, R, I extends Input, const Ops extends ReadonlyArray<Operator<A, any, any, any>>>(options: {
  readonly operand: Parser<A, E, R, I>
  readonly operators: Ops
}): Parser<A, E | OpError<Ops[number]>, R | OpServices<Ops[number]>, I & OpInput<Ops[number]>> => {
  const prefixes = options.operators.filter((operator): operator is Prefix<A, any, any, any> =>
    Predicate.isTagged(operator, "Prefix")
  )
  const postfixes = options.operators.filter((operator): operator is Postfix<A, any, any, any> =>
    Predicate.isTagged(operator, "Postfix")
  )
  const infixes = options.operators.filter((operator): operator is Infix<A, any, any, any> =>
    Predicate.isTagged(operator, "Infix")
  )
  const operators = [...prefixes, ...postfixes, ...infixes]
  const parsers = [options.operand, ...operators.map((operator) => operator.parser)]
  // Builds the step from the operand's and the operators' steps, in that
  // order: their own steps when interpreted, compiled ones when compiled
  const build = (steps: ReadonlyArray<Step>) => {
    const operand = arrayAt(steps, 0)
    const prefixSteps = steps.slice(1, 1 + prefixes.length)
    const postfixSteps = steps.slice(1 + prefixes.length, 1 + prefixes.length + postfixes.length)
    const infixSteps = steps.slice(1 + prefixes.length + postfixes.length)

    // Attempts each operator in turn. Returns the index of the first match
    // (with its output in `matched`), -1 if none matched, or -2 on a fatal
    // failure. Failed attempts are folded into `failures`, merged only when
    // read: a round in which an operator matches discards them unmerged.
    // Like `matched`, it is shared by nested expressions, which clear it.
    let matched: unknown
    const failures = new TiedFailures()
    const tryOps = (state: State<any>, ops: ReadonlyArray<Step>, mustConsume: boolean): number => {
      const start = state.pos
      for (let index = 0; index < ops.length; index++) {
        const out = arrayAt(ops, index)(state)
        if (out !== Fail) {
          // A prefix or postfix operator matching nothing would apply forever
          if (mustConsume && state.pos === start) {
            state.failMessage("Cut", "Assert", "prefix and postfix operators must always consume")
            return -2
          }
          matched = out
          return index
        }
        if (state.mode !== "Backtrack") return -2
        state.rewind(start)
        failures.add(state)
      }
      return -1
    }

    const expr = (state: State<any>, minPower: number): A | Fail => {
      let lhs: A | Fail
      failures.clear()
      const tryOpsValue = tryOps(state, prefixSteps, true)
      if (tryOpsValue === -2) return Fail
      if (tryOpsValue >= 0) {
        const op = arrayAt(prefixes, tryOpsValue)
        const opOut = matched
        const operandValue = expr(state, op.precedence * 2)
        if (operandValue === Fail) return Fail
        lhs = op.fold(opOut, operandValue)
      } else {
        const prefixFailure = failures.failure
        const prefixTie1 = failures.tie1
        const prefixTie2 = failures.tie2
        // SAFETY: the operand's step, interpreted or compiled, returns its output (an `A`) or `Fail`
        lhs = operand(state) as A | Fail
        if (lhs === Fail) {
          if (prefixFailure !== undefined && state.mode === "Backtrack") {
            // The operand may have parsed nested expressions, which reuse `failures`
            failures.failure = prefixFailure
            failures.tie1 = prefixTie1
            failures.tie2 = prefixTie2
            failures.add(state)
            failures.fail(state)
          }
          return Fail
        }
      }

      while (true) {
        const start = state.pos
        failures.clear()
        const quotient = tryOps(state, postfixSteps, true)
        if (quotient === -2) return Fail
        if (quotient >= 0) {
          const op = arrayAt(postfixes, quotient)
          if (op.precedence * 2 < minPower) {
            state.rewind(start)
            break
          }
          lhs = op.fold(lhs, matched)
          continue
        }
        // The infix attempts are folded on top of the postfix ones
        const index = tryOps(state, infixSteps, false)
        if (index === -2) return Fail
        if (index < 0) {
          failures.hint(state)
          break
        }
        const op = arrayAt(infixes, index)
        const leftPower = op.precedence * 2
        if (leftPower < minPower) {
          state.rewind(start)
          break
        }
        const opOut = matched
        const rhs = expr(state, op.associativity === "left" ? leftPower + 1 : leftPower)
        if (rhs === Fail) return Fail
        lhs = op.fold(lhs, opOut, rhs)
      }
      return lhs
    }
    return (state: State<any>) => expr(state, 0)
  }
  return described(build(parsers.map((parser) => parser.step)), "expression", {
    _tag: "Combinator",
    parsers,
    build,
    operators: { prefix: prefixes.length, postfix: postfixes.length }
  })
}

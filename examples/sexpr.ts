/**
 * S-expressions with a small evaluator, after winnow's
 * `examples/s_expression`.
 *
 * Shows typed user errors: evaluation failures are raised with
 * `Parser.fail` / `Parser.tryMap` and surface as the `cause` of the
 * `ParseError`, typed in the parser's `E` channel.
 */
import * as Array from "effect/Array"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Result from "effect/Result"
import { Ascii, Parser, Token } from "@thomasfosterau/effect-parse"

export type Atom =
  | { readonly _tag: "Num"; readonly value: number }
  | { readonly _tag: "Bool"; readonly value: boolean }
  | { readonly _tag: "Keyword"; readonly name: string }
  | { readonly _tag: "BuiltIn"; readonly op: "+" | "-" | "*" | "/" | "=" | "not" }

type BuiltIn = Extract<Atom, { readonly _tag: "BuiltIn" }>["op"]

export type Expr =
  | { readonly _tag: "Constant"; readonly atom: Atom }
  | { readonly _tag: "Application"; readonly head: Expr; readonly args: ReadonlyArray<Expr> }
  | { readonly _tag: "If"; readonly cond: Expr; readonly consequent: Expr; readonly alternative: Option.Option<Expr> }
  | { readonly _tag: "Quote"; readonly exprs: ReadonlyArray<Expr> }

export class EvalError extends Schema.TaggedError<EvalError, { readonly brand: unique symbol }>()("EvalError", {
  message: Schema.String
}) {}

const ws = Ascii.multispace0

const builtin = Parser.alt(Token.literal("not"), Token.oneOf("+-*/=")).pipe(
  // SAFETY: the parser matched either `not` or one character of `+-*/=`, and
  // those are exactly the `BuiltIn` operators.
  Parser.map((op): Atom => ({ _tag: "BuiltIn", op: op as BuiltIn }))
)

const bool = Parser.alt(Token.literal("#t").pipe(Parser.as(true)), Token.literal("#f").pipe(Parser.as(false))).pipe(
  Parser.map((value): Atom => ({ _tag: "Bool", value }))
)

const keyword = Parser.preceded(Token.literal(":"), Parser.cut(Ascii.alpha1)).pipe(
  Parser.map((name): Atom => ({ _tag: "Keyword", name }))
)

const num = Ascii.decInt.pipe(Parser.map((value): Atom => ({ _tag: "Num", value })))

const atom = Parser.alt(num, bool, builtin, keyword).pipe(Parser.map((atom): Expr => ({ _tag: "Constant", atom })))

const sExp = <A, E>(inner: Parser.Parser<A, E>) =>
  Parser.delimited(
    Token.literal("("),
    Parser.preceded(ws, inner),
    Parser.cut(Parser.preceded(ws, Token.literal(")")))
  ).pipe(Parser.context("s-expression"))

const exprRef: Parser.Parser<Expr, string> = Parser.suspend(() => expr)

const application = sExp(Parser.seq(exprRef, Parser.repeat(Parser.preceded(ws, exprRef)))).pipe(
  Parser.map(([head, args]): Expr => ({ _tag: "Application", head, args }))
)

const ifExpr = sExp(
  Parser.gen(function* () {
    yield* Token.literal("if")
    yield* Ascii.multispace1
    const cond = yield* exprRef
    yield* ws
    const consequent = yield* exprRef
    yield* ws
    const alternative = yield* Parser.opt(exprRef)

    const entry: Expr = { _tag: "If", cond, consequent, alternative }
    return entry
  })
)

const quote = Parser.preceded(Token.literal("'"), Parser.cut(sExp(Parser.repeat(Parser.terminated(exprRef, ws))))).pipe(
  Parser.map((exprs): Expr => ({ _tag: "Quote", exprs }))
)

export const expr: Parser.Parser<Expr, string> = Parser.preceded(ws, Parser.alt(atom, ifExpr, application, quote)).pipe(
  Parser.named("expr")
)

const fail = (message: string) => Result.fail(new EvalError({ message }))

const ok = (atom: Atom): Result.Result<Atom, EvalError> => Result.succeed(atom)

/** Applies a built-in function to its evaluated arguments. */
const apply = (op: BuiltIn, args: ReadonlyArray<number | boolean>): Result.Result<Atom, EvalError> => {
  const nums = () => (args.every(Predicate.isNumber) ? args : undefined)
  return Match.value(op).pipe(
    Match.when(Match.is("+", "*"), (op) => {
      const ns = nums()
      if (ns === undefined) return fail("arithmetic on non-numbers")
      const value =
        op === "+" ? ns.reduce((total, second) => total + second, 0) : ns.reduce((total, second) => total * second, 1)
      return ok({ _tag: "Num", value })
    }),
    Match.when(Match.is("-", "/"), (op) => {
      const ns = nums()
      if (ns === undefined || !Array.isReadonlyArrayNonEmpty(ns)) return fail("arithmetic on non-numbers")
      const [first, ...rest] = ns
      if (op === "/" && rest.includes(0)) return fail("division by zero")
      const value = Array.isArrayEmpty(rest)
        ? op === "-"
          ? -first
          : 1 / first
        : rest.reduce((total, second) => (op === "-" ? total - second : Math.trunc(total / second)), first)
      return ok({ _tag: "Num", value })
    }),
    Match.when("=", () => ok({ _tag: "Bool", value: args.every((arg) => arg === args[0]) })),
    Match.when("not", () =>
      args.length === 1 && Predicate.isBoolean(args[0])
        ? ok({ _tag: "Bool", value: !args[0] })
        : fail("`not` expects one boolean")
    ),
    Match.exhaustive
  )
}

/** Evaluates an expression to an atom. */
export const evaluate = (entry: Expr): Result.Result<Atom, EvalError> =>
  Match.valueTags(entry, {
    Constant: (constant) => ok(constant.atom),
    Quote: () => fail("cannot evaluate a quoted list"),
    If: (item) => {
      const cond = evaluate(item.cond)
      if (Result.isFailure(cond)) return cond
      if (cond.success._tag !== "Bool") return fail("`if` expects a boolean condition")
      if (cond.success.value) return evaluate(item.consequent)
      return Option.match(item.alternative, { onNone: () => fail("`if` without else"), onSome: evaluate })
    },
    Application: (value) => {
      const head = evaluate(value.head)
      if (Result.isFailure(head)) return head
      if (head.success._tag !== "BuiltIn") return fail("only built-in functions can be applied")
      // Left to right, stopping at the first argument that fails or is not a value
      const evaluated = value.args.reduce<Result.Result<Array<number | boolean>, EvalError>>((acc, arg) => {
        if (Result.isFailure(acc)) return acc
        const result = evaluate(arg)
        if (Result.isFailure(result)) return Result.fail(result.failure)
        if (result.success._tag !== "Num" && result.success._tag !== "Bool") return fail("invalid argument")
        acc.success.push(result.success.value)
        return acc
      }, Result.succeed([]))
      if (Result.isFailure(evaluated)) return Result.fail(evaluated.failure)
      return apply(head.success.op, evaluated.success)
    }
  })

/** Parses and evaluates; evaluation errors are typed failures of the parser. */
export const program: Parser.Parser<Atom, string | EvalError> = Parser.terminated(expr, ws).pipe(
  Parser.tryMap(evaluate)
)

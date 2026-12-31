/**
 * Arithmetic expressions, after winnow's `examples/arithmetic`:
 *
 * - `evaluate`: computes values directly with `separatedFoldl1`
 *   (`parser.rs`)
 * - `ast`: builds a syntax tree with the Pratt `Expression` parser
 *   (`parser_ast.rs`)
 * - `lex` + `tokens`: a separate lexer producing tokens, and a parser over
 *   the token array (`parser_lexer.rs`, winnow's `TokenSlice`)
 */
import * as Match from "effect/Match"
import { Ascii, Expression, Parser, Token } from "@thomasfosterau/effect-parse"

const ws = <A, E>(parser: Parser.Parser<A, E>) => Parser.delimited(Ascii.space0, parser, Ascii.space0)

// -----------------------------------------------------------------------------
// Direct evaluation
// -----------------------------------------------------------------------------

const parens: Parser.Parser<number, string> = Parser.delimited(
  ws(Token.literal("(")),
  Parser.suspend(() => evaluate),
  ws(Token.literal(")"))
)

const factor: Parser.Parser<number, string> = ws(Parser.alt(Ascii.decInt, parens))

const term = Parser.separatedFoldl1(factor, Token.oneOf("*/"), (left, op, right) =>
  op === "*" ? left * right : left / right
)

export const evaluate: Parser.Parser<number, string> = Parser.separatedFoldl1(
  term,
  Token.oneOf("+-"),
  (left, op, right) => (op === "+" ? left + right : left - right)
)

// -----------------------------------------------------------------------------
// Syntax tree with the Pratt parser
// -----------------------------------------------------------------------------

export type Expr =
  | { readonly _tag: "Value"; readonly value: number }
  | { readonly _tag: "Neg"; readonly expr: Expr }
  | { readonly _tag: "Binary"; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly _tag: "Paren"; readonly expr: Expr }

const binary = (left: Expr, op: string, right: Expr): Expr => ({ _tag: "Binary", op, left, right })

export const ast: Parser.Parser<Expr, string> = Expression.make({
  operand: ws(
    Parser.alt(
      Ascii.decUint.pipe(Parser.map((value): Expr => ({ _tag: "Value", value }))),
      Parser.delimited(
        Token.literal("("),
        Parser.suspend(() => ast),
        Token.literal(")")
      ).pipe(Parser.map((expr): Expr => ({ _tag: "Paren", expr })))
    )
  ),
  operators: [
    Expression.prefix(ws(Token.literal("-")), 3, (_, expr: Expr): Expr => ({ _tag: "Neg", expr })),
    Expression.infixLeft(ws(Token.oneOf("*/")), 2, binary),
    Expression.infixLeft(ws(Token.oneOf("+-")), 1, binary)
  ]
})

/** Renders an expression with explicit parentheses, as winnow's example does. */
export const show = (expr: Expr): string =>
  Match.valueTags(expr, {
    Value: (value) => String(value.value),
    Neg: (neg) => `-${show(neg.expr)}`,
    Paren: (paren) => `(${show(paren.expr)})`,
    Binary: (other) => `${other.op} ${show(other.left)} ${show(other.right)}`
  })

// -----------------------------------------------------------------------------
// Lexer + token parser
// -----------------------------------------------------------------------------

export type Tok =
  | { readonly kind: "Value"; readonly value: number }
  | { readonly kind: "Oper"; readonly op: "+" | "-" | "*" | "/" }
  | { readonly kind: "OpenParen" }
  | { readonly kind: "CloseParen" }

const tok = Parser.alt(
  Ascii.decUint.pipe(Parser.map((value): Tok => ({ kind: "Value", value }))),
  // SAFETY: `oneOf("+-*/")` matches one of exactly these four characters.
  Token.oneOf("+-*/").pipe(Parser.map((op): Tok => ({ kind: "Oper", op: op as "+" | "-" | "*" | "/" }))),
  Token.literal("(").pipe(Parser.as<Tok>({ kind: "OpenParen" })),
  Token.literal(")").pipe(Parser.as<Tok>({ kind: "CloseParen" }))
)

/** The lexer: a string to an array of tokens. */
export const lex: Parser.Parser<Array<Tok>, string> = Parser.preceded(
  Ascii.multispace0,
  Parser.repeat(Parser.terminated(tok, Ascii.multispace0))
)

type Tokens = ReadonlyArray<Tok>

const kind = <K extends Tok["kind"]>(value: K) =>
  Token.oneOf<Tokens>((target) => target.kind === value).pipe(
    // SAFETY: `oneOf` matched only a token whose `kind` is `k`.
    Parser.map((target) => target as Extract<Tok, { kind: K }>),
    Parser.expected(value)
  )

const oper = (ops: string) =>
  kind("Oper").pipe(
    Parser.filter((target) => ops.includes(target.op)),
    Parser.map((target) => target.op)
  )

const tokFactor: Parser.Parser<number, never, never, Tokens> = Parser.alt(
  kind("Value").pipe(Parser.map((value) => value.value)),
  Parser.delimited(
    kind("OpenParen"),
    Parser.suspend(() => tokens),
    kind("CloseParen")
  )
)

const tokTerm = Parser.separatedFoldl1(tokFactor, oper("*/"), (left, op, right) =>
  op === "*" ? left * right : left / right
)

/** The parser over tokens. */
export const tokens: Parser.Parser<number, never, never, Tokens> = Parser.separatedFoldl1(
  tokTerm,
  oper("+-"),
  (left, op, right) => (op === "+" ? left + right : left - right)
)

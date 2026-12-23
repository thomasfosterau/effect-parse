/**
 * What a parser matches, read from the parser itself: a description of its
 * grammar as data, EBNF text, railroad diagrams, and lints for the mistakes
 * a grammar's shape gives away. Nothing here runs the parser.
 *
 * @example
 * ```ts
 * import { Ascii, Grammar, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * type List = ReadonlyArray<number | List>
 * const list: Parser.Parser<List, string> = Parser.rule("list", () =>
 *   Parser.delimited(Token.literal("["), Parser.separated(item, Token.literal(",")), Token.literal("]"))
 * )
 * const item = Parser.alt(list, Ascii.decUint).pipe(Parser.named("item"))
 *
 * Grammar.toEbnf(list)
 * // list    ::= "[" (item ("," item)*)? "]"
 * // item    ::= list | decUint
 * // decUint ::= [0-9]+
 * ```
 *
 * @since 0.9.0
 */
import type * as Option from "effect/Option"
import type { Input } from "./Input.js"
import * as Describe from "./internal/grammar/describe.js"
import * as Ebnf from "./internal/grammar/ebnf.js"
import * as Lints from "./internal/grammar/lint.js"
import * as Railroad from "./internal/grammar/railroad.js"
import type { Parser } from "./Parser.js"

// -----------------------------------------------------------------------------
// Descriptions
// -----------------------------------------------------------------------------

/**
 * A grammar: its rules, and the one it starts from. See {@link describe}.
 *
 * @since 0.9.0
 * @category models
 */
export interface Description {
  /** The name of the rule of the described parser itself. */
  readonly start: string
  /** The start rule, then the others in the order they are referred to. Their names are unique. */
  readonly rules: ReadonlyArray<Rule>
}

/**
 * A rule of a {@link Description}.
 *
 * @since 0.9.0
 * @category models
 */
export interface Rule {
  readonly name: string
  readonly term: Term
}

/**
 * What part of a rule matches.
 *
 * @since 0.9.0
 * @category models
 */
export type Term = Seq | Alt | Repeat | Optional | Restricted | Lookahead | Terminal | NonTerminal | Opaque

/**
 * Terms one after the other. With none, it matches the empty input.
 *
 * @since 0.9.0
 * @category models
 */
export interface Seq {
  readonly _tag: "Seq"
  readonly terms: ReadonlyArray<Term>
}

/**
 * The first of its terms that matches. With none, it never matches.
 *
 * @since 0.9.0
 * @category models
 */
export interface Alt {
  readonly _tag: "Alt"
  readonly terms: ReadonlyArray<Term>
}

/**
 * A term repeated from `min` to `max` times (`Infinity` for no limit), as
 * many as match, with `separator` between them.
 *
 * @since 0.9.0
 * @category models
 */
export interface Repeat {
  readonly _tag: "Repeat"
  readonly term: Term
  readonly min: number
  readonly max: number
  readonly separator: Option.Option<Term>
}

/**
 * A term that may be absent.
 *
 * @since 0.9.0
 * @category models
 */
export interface Optional {
  readonly _tag: "Optional"
  readonly term: Term
}

/**
 * A term whose match a function then accepts or rejects (`Parser.filter`,
 * `Parser.filterMap`). `description` is what an `expected` label, or else
 * the function's name, says it accepts.
 *
 * @since 0.9.0
 * @category models
 */
export interface Restricted {
  readonly _tag: "Restricted"
  readonly term: Term
  readonly description: Option.Option<string>
}

/**
 * Matches the empty input where `term` matches, or doesn't when `negated`
 * (`Parser.peek`, `Parser.not`).
 *
 * @since 0.9.0
 * @category models
 */
export interface Lookahead {
  readonly _tag: "Lookahead"
  readonly term: Term
  readonly negated: boolean
}

/**
 * Input matched without going through another rule.
 *
 * @since 0.9.0
 * @category models
 */
export interface Terminal {
  readonly _tag: "Terminal"
  readonly token: Token
}

/**
 * A reference to the rule of that name.
 *
 * @since 0.9.0
 * @category models
 */
export interface NonTerminal {
  readonly _tag: "NonTerminal"
  readonly name: string
}

/**
 * A parser whose grammar is hidden in a function: `Parser.make`, `gen`, what
 * `flatMap` or a `dispatch` on a function continues with, and the
 * algorithm of a `Parser.combinator`. `terms` are the parsers it is known to
 * run, in some way.
 *
 * @since 0.9.0
 * @category models
 */
export interface Opaque {
  readonly _tag: "Opaque"
  /** What an `expected` or `context` label, or else its name, says it is. */
  readonly description: Option.Option<string>
  readonly terms: ReadonlyArray<Term>
}

/**
 * What a {@link Terminal} matches:
 *
 * - `Literal`: exactly `value`, whatever its case (ASCII) when `caseless`.
 * - `Any`: one token of any kind.
 * - `Set`: one token of a set, as the sorted, inclusive ranges of the code
 *   points (or bytes) in it, or `None` when they aren't known.
 * - `Until`: everything up to the first of `stops`, which is not included.
 * - `Special`: anything else, in words.
 *
 * @since 0.9.0
 * @category models
 */
export type Token =
  | { readonly _tag: "Literal"; readonly value: Input; readonly caseless: boolean }
  | { readonly _tag: "Any" }
  | {
      readonly _tag: "Set"
      readonly ranges: Option.Option<ReadonlyArray<readonly [from: number, to: number]>>
      readonly description: string
    }
  | { readonly _tag: "Until"; readonly stops: ReadonlyArray<Input> }
  | { readonly _tag: "Special"; readonly description: string }

/**
 * Describes the grammar of a parser.
 *
 * Its rules are the parsers named with `Parser.named`, `Parser.rule` or
 * `Syntax.node`, and those that a `Parser.suspend` stands for: these are
 * called what their `expected` or `context` label says, or `rule`, unless
 * they are named. Everything else is described inside the rule it is in.
 *
 * The description is of what a parser matches, not of what it does with it:
 * `map`, `cut`, `taken` and the like leave no trace. Neither do `tryMap` and
 * `mapOrFail`, whose functions convert what was matched, but may reject it.
 * A `dispatch` on a `peek` is described as a choice of its cases, without the
 * keys. Where a parser hides what it does, the description says so with
 * {@link Opaque}.
 *
 * Predicates in token sets are called to find the characters they accept, so
 * they should be pure, as the compilers also expect. A grammar of over a
 * thousand rules is described only in part.
 *
 * @example
 * ```ts
 * import { Grammar, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const greeting = Parser.alt(Token.literal("hi"), Token.literal("hello")).pipe(Parser.named("greeting"))
 *
 * Grammar.describe(greeting).rules.map((rule) => rule.name) // ["greeting"]
 * ```
 *
 * @since 0.9.0
 * @category introspection
 */
export const describe = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): Description => Describe.describe(self)

// -----------------------------------------------------------------------------
// EBNF
// -----------------------------------------------------------------------------

/**
 * Options of {@link toEbnf}.
 *
 * @since 0.9.0
 * @category models
 */
export interface EbnfOptions {
  /**
   * The notation: `"w3c"` (the default), that of the
   * [XML specification](https://www.w3.org/TR/xml/#sec-notation), or
   * `"iso"`, that of ISO/IEC 14977.
   */
  readonly dialect?: "w3c" | "iso"
}

/**
 * Writes the grammar of a parser as EBNF, one rule to a line.
 *
 * What EBNF can't say (lookahead, predicates, opaque parsers) is a comment
 * in the W3C notation, and a special sequence (`? … ?`) in the ISO one.
 * Characters that a rule's name can't have in the notation are replaced.
 * EBNF's `|` has no order, where the first alternative of a parser that
 * matches wins.
 *
 * @example
 * ```ts
 * import { Ascii, Grammar, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const pair = Parser.separatedPair(Ascii.alpha1, Token.literal("="), Parser.opt(Ascii.digit1)).pipe(
 *   Parser.named("pair")
 * )
 *
 * Grammar.toEbnf(pair) // pair ::= [A-Za-z]+ "=" [0-9]*
 * ```
 *
 * @since 0.9.0
 * @category introspection
 */
export const toEbnf = <A, E, R, I extends Input>(self: Parser<A, E, R, I>, options?: EbnfOptions): string =>
  Ebnf.render(Describe.describe(self), options?.dialect ?? "w3c")

// -----------------------------------------------------------------------------
// Railroad diagrams
// -----------------------------------------------------------------------------

/**
 * The railroad diagrams of a grammar, as plain JSON. See {@link toRailroad}.
 *
 * @since 0.9.0
 * @category models
 */
export interface RailroadJson {
  readonly start: string
  readonly rules: ReadonlyArray<{ readonly name: string; readonly diagram: RailroadNode }>
}

/**
 * Part of a railroad diagram. The types are the constructors of
 * [railroad-diagrams](https://github.com/tabatkins/railroad-diagrams), and
 * most other renderers have the same ones.
 *
 * `separator` is what the line back to the start of a repetition passes
 * through: `Skip` when that is nothing.
 *
 * @since 0.9.0
 * @category models
 */
export type RailroadNode =
  | { readonly type: "Sequence"; readonly items: ReadonlyArray<RailroadNode> }
  | { readonly type: "Choice"; readonly items: ReadonlyArray<RailroadNode> }
  | { readonly type: "Optional"; readonly item: RailroadNode }
  | { readonly type: "OneOrMore"; readonly item: RailroadNode; readonly separator: RailroadNode }
  | { readonly type: "ZeroOrMore"; readonly item: RailroadNode; readonly separator: RailroadNode }
  | { readonly type: "Terminal"; readonly text: string }
  | { readonly type: "NonTerminal"; readonly text: string }
  | { readonly type: "Comment"; readonly text: string }
  | { readonly type: "Skip" }

/**
 * Lays out the grammar of a parser as railroad diagrams, one for each rule,
 * for a renderer to draw. The result is plain JSON, so a build step can
 * write it for a web page to read.
 *
 * @example
 * ```ts
 * import { Grammar, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const sign = Parser.opt(Token.literal("-")).pipe(Parser.named("sign"))
 *
 * Grammar.toRailroad(sign).rules
 * // [{ name: "sign", diagram: { type: "Optional", item: { type: "Terminal", text: "-" } } }]
 * ```
 *
 * @since 0.9.0
 * @category introspection
 */
export const toRailroad = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): RailroadJson =>
  Railroad.render(Describe.describe(self))

// -----------------------------------------------------------------------------
// Lints
// -----------------------------------------------------------------------------

/**
 * A likely mistake in a grammar, found by {@link lint}. Rules have the names
 * that {@link describe} gives them.
 *
 * @since 0.9.0
 * @category models
 */
export type Lint = ShadowedAlternative | NullableRepeat | LeftRecursion | UnnamedRule

/**
 * An alternative of an `alt` that can never match, because an earlier one
 * matches wherever it would: `"="` before `"=="`. Put the longer one first.
 * `index` and `by` are the positions of the two in the `alt`.
 *
 * @since 0.9.0
 * @category models
 */
export interface ShadowedAlternative {
  readonly _tag: "ShadowedAlternative"
  readonly rule: string
  readonly index: number
  readonly by: number
}

/**
 * A repetition of something that can match without consuming input, or with
 * a separator that can, which fails when that happens.
 *
 * @since 0.9.0
 * @category models
 */
export interface NullableRepeat {
  readonly _tag: "NullableRepeat"
  readonly rule: string
}

/**
 * A rule that reaches itself before consuming any input, and so recurses
 * forever. `path` is the rules it goes through, from itself to itself.
 * Loops that go through a `Parser.rule` parse as written, and aren't listed:
 * `Parser.leftRecursion` lists those too.
 *
 * @since 0.9.0
 * @category models
 */
export interface LeftRecursion {
  readonly _tag: "LeftRecursion"
  readonly rule: string
  readonly path: ReadonlyArray<string>
}

/**
 * A recursive parser with neither a name nor an `expected` or `context`
 * label, so that errors and descriptions have nothing to call it. `path` is
 * the rules that lead to it from the start, ending with the name made up for
 * it.
 *
 * @since 0.9.0
 * @category models
 */
export interface UnnamedRule {
  readonly _tag: "UnnamedRule"
  readonly path: ReadonlyArray<string>
}

/**
 * Finds likely mistakes in a grammar without running it, for a test to check
 * that there are none.
 *
 * It reports only what is certain from the grammar's shape, so it misses
 * mistakes that depend on what a function does: the parsers hidden by
 * `make`, `gen` and `flatMap`, and what a `filter` rejects.
 *
 * @example
 * ```ts
 * import { Grammar, Parser, Token } from "@thomasfosterau/effect-parse"
 *
 * const operator = Parser.alt(Token.literal("="), Token.literal("==")).pipe(Parser.named("operator"))
 *
 * Grammar.lint(operator) // [{ _tag: "ShadowedAlternative", rule: "operator", index: 1, by: 0 }]
 * ```
 *
 * @since 0.9.0
 * @category introspection
 */
export const lint = <A, E, R, I extends Input>(self: Parser<A, E, R, I>): ReadonlyArray<Lint> => Lints.lint(self)
